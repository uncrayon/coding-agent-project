//! The gateway's plan route, shaping (M5.2 §1.8, unit B2a): `plan::shape`, the plan routes and
//! the models endpoint, and the header allowlists, against the in-process fake OpenAI.
#![cfg(feature = "test-fake-upstream")]

mod common;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use alethio_node::gateway::plan::{PlanConfig, PlanRefusal, PlanRules, Shaped, UnlistedFields, WebSearch, shape};
use alethio_node::gateway::{Gateway, GatewayProfile, HelperRule, KeyHeader, ModelRoute, PlanDeps, ProviderAuth, ProviderRoute, TurnSink, pricing::PriceTable};
use alethio_node::logins::{Consent, SignInStep};
use alethio_node::outbox::Store;
use alethio_node::tokens::{Grant, TokenRoute, Tokens};
use alethio_node::{local_http, secrets};
use alethio_protocol::*;
use common::fake_oauth::Seen;
use common::logins::{Host, LoginsRig};
use common::seams::RecordingAdmission;
use futures::StreamExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn rules() -> PlanRules {
    PlanConfig::bundled().rules
}

fn shaped(body: Value) -> Shaped {
    shape(body, &rules()).expect("the body shapes")
}

fn base() -> Value {
    json!({"model": "gpt-5.5", "stream": true, "input": [{"type": "message", "role": "user", "content": "hi"}]})
}

fn with(extra: Value) -> Value {
    let mut b = base();
    for (k, v) in extra.as_object().unwrap() {
        b[k] = v.clone();
    }
    b
}

mod shape {
    use super::*;

    #[test]
    fn shape_forces_store_false() {
        for store in [json!(true), json!(false), Value::Null] {
            let mut b = base();
            if !store.is_null() {
                b["store"] = store;
            }
            assert_eq!(shaped(b).body["store"], json!(false));
        }
    }

    #[test]
    fn shape_refuses_a_non_streaming_body() {
        let mut absent = base();
        absent.as_object_mut().unwrap().remove("stream");
        for b in [with(json!({"stream": false})), absent, json!("not an object")] {
            assert_eq!(shape(b, &rules()), Err(PlanRefusal::NotStreaming));
        }
        assert_eq!(shape(with(json!({"previous_response_id": "resp_1"})), &rules()), Err(PlanRefusal::PreviousResponseId));
        assert_eq!(PlanRefusal::NotStreaming.param(), "stream");
    }

    #[test]
    fn shape_refuses_background_true_and_deletes_background_false() {
        assert_eq!(shape(with(json!({"background": true})), &rules()), Err(PlanRefusal::Background));
        let s = shaped(with(json!({"background": false})));
        assert_eq!(s.body.get("background"), None);
        assert_eq!(s.dropped_fields, Vec::<String>::new(), "background false is deleted, not logged as unlisted");
    }

    #[test]
    fn shape_strips_every_listed_field_and_client_metadata() {
        let strip = rules().strip;
        let mut b = base();
        for f in &strip {
            b[f] = json!("x");
        }
        b["client_metadata"] = json!({"x-codex-installation-id": "abc", "session_id": "s"});
        let s = shaped(b);
        for f in strip.iter().chain(["client_metadata".to_string()].iter()) {
            assert_eq!(s.body.get(f), None, "{f} is stripped");
        }
        assert_eq!(s.dropped_fields, Vec::<String>::new(), "a stripped field is not logged");
        assert_eq!(s.body, json!({"model": "gpt-5.5", "stream": true, "store": false, "include": ["reasoning.encrypted_content"], "input": [{"type": "message", "role": "user", "content": "hi"}]}));
    }

    #[test]
    fn service_tier_is_stripped() {
        let s = shaped(with(json!({"service_tier": "priority"})));
        assert_eq!(s.body.get("service_tier"), None);
        assert_eq!(s.dropped_fields, Vec::<String>::new());
    }

    #[test]
    fn an_unlisted_top_level_field_is_dropped_and_logged() {
        let s = shaped(with(json!({"instructions_v9": "x", "reasoning": {"effort": "low", "nested_new": 1}})));
        assert_eq!(s.body.get("instructions_v9"), None);
        assert_eq!(s.body["reasoning"], json!({"effort": "low", "nested_new": 1}), "nested keys pass");
        assert_eq!(s.dropped_fields, vec!["instructions_v9"]);
        assert_eq!(s.log_lines(), vec!["plan_field_dropped instructions_v9"]);
        let mut pass = rules();
        pass.unlisted_fields = UnlistedFields::Pass;
        let s = shape(with(json!({"instructions_v9": "x"})), &pass).unwrap();
        assert_eq!(s.body["instructions_v9"], json!("x"));
        assert_eq!(s.log_lines(), vec!["plan_field_unverified instructions_v9"]);
    }

    #[test]
    fn shape_drops_configuration_update_items() {
        let s = shaped(with(json!({"input": [
            {"type": "configuration_update", "reasoning": {"effort": "high"}},
            {"type": "message", "role": "user", "content": "hi"},
        ]})));
        assert_eq!(s.body["input"], json!([{"type": "message", "role": "user", "content": "hi"}]));
        assert_eq!(s.log_lines(), vec!["plan_item_dropped configuration_update"]);
    }

    #[test]
    fn shape_drops_each_listed_hosted_tool_not_web_search_by_default_and_rewrites_tool_choice() {
        let hosted = rules().drop_tool_types;
        assert_eq!(hosted, ["image_generation", "tool_search", "file_search", "code_interpreter", "computer_use_preview", "mcp", "programmatic_tool_calling"]);
        let mut tools: Vec<Value> = hosted.iter().map(|t| json!({"type": t})).collect();
        tools.push(json!({"type": "web_search"}));
        tools.push(json!({"type": "web_search_preview"}));
        tools.push(json!({"type": "function", "name": "shell", "parameters": {}}));
        let s = shaped(with(json!({"tools": tools, "tool_choice": {"type": "file_search"}})));
        assert_eq!(s.body["tools"], json!([{"type": "web_search"}, {"type": "web_search_preview"}, {"type": "function", "name": "shell", "parameters": {}}]));
        assert_eq!(s.dropped_tools, hosted);
        assert_eq!(s.body["tool_choice"], json!("auto"));

        let kept = shaped(with(json!({"tools": [{"type": "function", "name": "shell"}], "tool_choice": {"type": "function", "name": "shell"}})));
        assert_eq!(kept.body["tool_choice"], json!({"type": "function", "name": "shell"}));

        let mut drop_search = rules();
        drop_search.web_search = WebSearch::Drop;
        let s = shape(with(json!({"tools": [{"type": "web_search"}, {"type": "function", "name": "f"}], "tool_choice": {"type": "web_search"}})), &drop_search).unwrap();
        assert_eq!((s.body["tools"].clone(), s.body["tool_choice"].clone()), (json!([{"type": "function", "name": "f"}]), json!("auto")));

        let only_hosted = with(json!({"tools": [{"type": "mcp", "server_label": "x"}, {"type": "file_search"}], "tool_choice": "required"}));
        assert_eq!(shape(only_hosted, &rules()), Err(PlanRefusal::ToolRefused { tool_type: "mcp".into() }));
        let auto = shaped(with(json!({"tools": [{"type": "mcp", "server_label": "x"}], "tool_choice": "auto"})));
        assert_eq!((auto.body["tools"].clone(), auto.body["tool_choice"].clone()), (json!([]), json!("auto")));
    }

    /// Row 19's shapes: Codex's bare `function` and `custom` tools, Pi's `additional_tools` items
    /// (its `tool_shape_flags` slugs), and a namespace, all under `tool_shape: as_sent`.
    #[test]
    fn namespace_function_and_custom_tools_and_additional_tools_items_pass_untouched() {
        let tools = json!([
            {"type": "function", "name": "shell", "description": "run", "parameters": {"type": "object", "properties": {"cmd": {"type": "string"}}}, "strict": false},
            {"type": "custom", "name": "apply_patch", "description": "patch", "format": {"type": "grammar", "syntax": "lark", "definition": "start: x"}},
            {"type": "namespace", "name": "mcp__alethio", "tools": [{"type": "function", "name": "tickets__ticket", "parameters": {}}]},
            {"type": "web_search"},
        ]);
        let input = json!([
            {"type": "additional_tools", "tools": [{"type": "function", "name": "read", "parameters": {}}]},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
            {"type": "function_call", "call_id": "c1", "name": "shell", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "c1", "output": "ok"},
            {"type": "custom_tool_call", "call_id": "c2", "name": "apply_patch", "input": "x"},
        ]);
        for slug in ["gpt-5.5", "gpt-5.6-luna", "gpt-6-sol"] {
            let s = shaped(json!({"model": slug, "stream": true, "tools": tools, "tool_choice": "auto", "parallel_tool_calls": true, "input": input}));
            assert_eq!((s.body["tools"].clone(), s.body["input"].clone()), (tools.clone(), input.clone()), "{slug}");
            assert_eq!((s.dropped_tools.len(), s.dropped_items.len()), (0, 0));
        }
    }

    #[test]
    fn shape_turns_system_messages_into_developer_messages() {
        let s = shaped(with(json!({"input": [
            {"type": "message", "role": "system", "content": "be brief"},
            {"role": "system", "content": "no type"},
            {"type": "message", "role": "user", "content": "system"},
            {"type": "function_call_output", "role": "system", "call_id": "c", "output": "x"},
        ]})));
        assert_eq!(s.body["input"], json!([
            {"type": "message", "role": "developer", "content": "be brief"},
            {"role": "developer", "content": "no type"},
            {"type": "message", "role": "user", "content": "system"},
            {"type": "function_call_output", "role": "system", "call_id": "c", "output": "x"},
        ]));
    }

    #[test]
    fn shape_adds_reasoning_encrypted_content_to_include_when_absent() {
        assert_eq!(shaped(base()).body["include"], json!(["reasoning.encrypted_content"]));
        assert_eq!(shaped(with(json!({"include": []}))).body["include"], json!(["reasoning.encrypted_content"]));
    }

    #[test]
    fn shape_keeps_allowlisted_include_entries_drops_others_adds_none_twice() {
        let mut more = rules();
        more.include_allow.push("message.output_text.logprobs".into());
        let s = shape(with(json!({"include": ["message.output_text.logprobs", "file_search_call.results", "reasoning.encrypted_content", "reasoning.encrypted_content", 7]})), &more).unwrap();
        assert_eq!(s.body["include"], json!(["message.output_text.logprobs", "reasoning.encrypted_content"]));
        assert_eq!(s.log_lines(), vec!["plan_field_dropped include.file_search_call.results", "plan_field_dropped include.<not a string>"]);
    }

    #[test]
    fn shape_adds_nothing_when_include_is_on_strip() {
        let mut stripped = rules();
        stripped.strip.push("include".into());
        let s = shape(with(json!({"include": ["reasoning.encrypted_content"]})), &stripped).unwrap();
        assert_eq!(s.body.get("include"), None);
        assert_eq!(shape(base(), &stripped).unwrap().body.get("include"), None);
    }

    #[test]
    fn shape_drops_a_reasoning_item_without_encrypted_content() {
        let s = shaped(with(json!({"input": [
            {"type": "reasoning", "id": "rs_1", "summary": [{"type": "summary_text", "text": "thought"}]},
            {"type": "reasoning", "id": "rs_2", "summary": [], "encrypted_content": ""},
            {"type": "reasoning", "id": "rs_3", "summary": [], "encrypted_content": "gAAAA-opaque"},
            {"type": "message", "role": "user", "content": "go on"},
        ]})));
        assert_eq!(s.body["input"], json!([
            {"type": "reasoning", "id": "rs_3", "summary": [], "encrypted_content": "gAAAA-opaque"},
            {"type": "message", "role": "user", "content": "go on"},
        ]));
        assert_eq!(s.log_lines(), vec!["plan_item_dropped reasoning_without_content"]);
    }
}

const CODEX: &str = "codex";

struct NoTurns;

impl TurnSink for NoTurns {
    fn fail_turn(&self, _session: &SessionId, _why: LoginFailure) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

/// A keyed provider's upstream: each request is counted and answered `status` with `headers`.
async fn keyed_upstream(status: u16, headers: Vec<(&'static str, String)>) -> (String, Arc<AtomicUsize>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let hits = Arc::new(AtomicUsize::new(0));
    let h = hits.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = l.accept().await else { continue };
            let (hits, headers) = (h.clone(), headers.clone());
            tokio::spawn(async move {
                let mut buf = [0u8; 65536];
                let _ = sock.read(&mut buf).await;
                hits.fetch_add(1, Ordering::SeqCst);
                let body = r#"{"id":"r","object":"response","status":"completed"}"#;
                let mut head = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n", body.len());
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = sock.write_all(body.as_bytes()).await;
            });
        }
    });
    (url, hits)
}

struct Rig {
    login: LoginsRig,
    url: String,
    store: Arc<Store>,
    tokens: Arc<Tokens>,
    gateway: Arc<Gateway>,
    keyed_hits: Arc<AtomicUsize>,
    _turns: Arc<dyn TurnSink>,
}

/// A node signed in to the fake OpenAI whose account lists `listed`, with a keyed provider
/// that serves `deepseek-flash` and, under the same name as a plan slug, `gpt-5.5`. Codex's
/// helper rule is `gpt-5.6-*`. `plan` says whether `set_plan` runs.
async fn rig(name: &str, listed: &[&str], plan: bool) -> Rig {
    rig_keyed(name, listed, plan, 200, vec![]).await
}

async fn rig_keyed(name: &str, listed: &[&str], plan: bool, keyed_status: u16, keyed_headers: Vec<(&'static str, String)>) -> Rig {
    let login = LoginsRig::new(name, Host::NoSandbox).await;
    let models = listed.iter().map(|slug| json!({"slug": slug, "display_name": slug, "visibility": "list", "context_window": 272000, "max_output_tokens": 128000})).collect();
    login.fake.script(|s| s.models = Value::Array(models));
    let mut steps = Box::pin(login.broker.sign_in(Consent { background_use: true }, RecordingAdmission::new()).await.expect("the sign-in starts"));
    let Some(SignInStep::OpenBrowser { url }) = steps.next().await else { panic!("the sign-in opens a browser") };
    login.fake.approve(&url).await;
    assert!(matches!(steps.next().await, Some(SignInStep::Done)), "the rig signs in");
    drop(steps);
    assert_eq!(login.broker.models().iter().map(|m| m.slug.as_str()).collect::<Vec<_>>(), listed, "the broker's cache lists the account's models");
    let (keyed, keyed_hits) = keyed_upstream(keyed_status, keyed_headers).await;
    let db = login.node_db();
    let store = Arc::new(Store::open(&db, NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap()).unwrap());
    secrets::set(&db, "provider/deepseek", "sk-test-key").unwrap();
    let (providers, mcp) = secrets::open(&db).unwrap();
    let deepseek = ProviderId::parse("deepseek").unwrap();
    let keyed_route = |id: &str| ModelRoute { id: id.into(), provider: deepseek.clone(), upstream_model: "deepseek-flash".into(), price_id: None, context_window: None, max_output_tokens: None };
    let profile = GatewayProfile {
        providers: vec![
            ProviderRoute { id: deepseek.clone(), base: BTreeMap::from([(Wire::OpenaiResponses, keyed)]), auth: ProviderAuth::Key(KeyHeader::Bearer) },
            ProviderRoute { id: ProviderId::parse("openai-chatgpt").unwrap(), base: BTreeMap::from([(Wire::OpenaiResponses, "https://api.openai.com/v1".into())]), auth: ProviderAuth::Brokered },
        ],
        models: vec![keyed_route("deepseek-flash"), keyed_route("gpt-5.5")],
        helper_models: vec![HelperRule { harness: HarnessId::parse(CODEX).unwrap(), pattern: "gpt-5.6-*".into() }],
    };
    let tokens = Arc::new(Tokens::default());
    let gateway = Gateway::new(store.clone(), profile, PriceTable::bundled(), providers, None, tokens.clone());
    let turns: Arc<dyn TurnSink> = Arc::new(NoTurns);
    if plan {
        gateway.set_plan(PlanDeps { broker: login.broker.clone(), plan: login.cfg, turns: turns.clone() });
    }
    let hub = alethio_node::hub::Hub::new(store.clone(), mcp, alethio_node::hub::trust::TrustTable::new(&db));
    let server = local_http::bind(0, tokens.clone(), gateway.clone(), hub, None).await.unwrap();
    Rig { login, url: format!("http://{}", server.addr), store, tokens, gateway, keyed_hits, _turns: turns }
}

fn new_session() -> SessionId {
    SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap()
}

fn plan_req(model: &str) -> Value {
    json!({"model": model, "stream": true, "input": [{"type": "message", "role": "user", "content": "hi"}]})
}

impl Rig {
    /// A Codex plan session's token, in a running turn.
    fn plan_token(&self, models: &[&str]) -> (SessionId, String) {
        self.plan_grant(Grant { session: new_session(), harness: HarnessId::parse(CODEX).unwrap(), route: TokenRoute::Plan, models: models.iter().map(|m| m.to_string()).collect() })
    }

    fn plan_grant(&self, grant: Grant) -> (SessionId, String) {
        let session = grant.session.clone();
        let token = self.tokens.mint(grant).expose().to_string();
        self.tokens.set_turn_active(&session, 1, true);
        (session, token)
    }

    fn gateway_token(&self, model: &str) -> (SessionId, String) {
        let session = new_session();
        let token = self.tokens.mint(Grant::gateway(session.clone(), HarnessId::parse(CODEX).unwrap(), model.into())).expose().to_string();
        (session, token)
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap()
    }

    async fn post(&self, token: &str, body: &Value) -> reqwest::Response {
        Self::client().post(format!("{}/openai/v1/responses", self.url)).bearer_auth(token).json(body).send().await.unwrap()
    }

    async fn get(&self, token: Option<&str>, path: &str) -> reqwest::Response {
        let mut req = Self::client().get(format!("{}{path}", self.url));
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        req.send().await.unwrap()
    }

    fn responses(&self) -> Vec<Seen> {
        self.login.fake.seen("/v1/responses")
    }

    /// The JSON body of each `/v1/responses` the fake received.
    fn sent(&self) -> Vec<Value> {
        self.responses().iter().map(|s| serde_json::from_str(&s.body).unwrap()).collect()
    }

    async fn calls(&self, session: &SessionId, n: usize) -> Vec<ModelCall> {
        for _ in 0..250 {
            let calls: Vec<ModelCall> = self.store.events(session).unwrap().into_iter().filter_map(|e| if let EventBody::ModelCall(c) = e.body { Some(c) } else { None }).collect();
            if calls.len() >= n {
                return calls;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("fewer than {n} model_call events");
    }
}

/// No test sends the fake a header the plan route may not send, unless it clears the record.
impl Drop for Rig {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            assert_eq!(self.login.fake.refused_headers(), Vec::<String>::new(), "the fake refused a header the gateway sent");
        }
    }
}

async fn status_and_body(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    (status, resp.json().await.unwrap_or(Value::Null))
}

mod routes {
    use super::*;

    #[tokio::test]
    async fn a_plan_token_resolves_a_slug_to_the_plan_route_and_a_gateway_token_to_the_keyed_route() {
        let r = rig("plan-routes", &["gpt-5.5"], true).await;
        let (plan_session, plan) = r.plan_token(&["gpt-5.5"]);
        assert_eq!(status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await, (200, json!({"id": "resp_fake", "object": "response", "status": "completed"})));
        assert_eq!((r.sent().len(), r.sent()[0]["model"].clone(), r.keyed_hits.load(Ordering::SeqCst)), (1, json!("gpt-5.5"), 0));
        let c = &r.calls(&plan_session, 1).await[0];
        assert_eq!((c.provider.as_str(), c.upstream_model.as_str(), c.outcome, c.cost.clone()), ("openai-chatgpt", "gpt-5.5", ModelCallOutcome::Ok, None));

        let (keyed_session, keyed) = r.gateway_token("gpt-5.5");
        assert_eq!(r.post(&keyed, &plan_req("gpt-5.5")).await.status(), 200);
        assert_eq!((r.responses().len(), r.keyed_hits.load(Ordering::SeqCst)), (1, 1), "the same slug on a Gateway token is the keyed route");
        assert_eq!(r.calls(&keyed_session, 1).await[0].provider.as_str(), "deepseek");
    }

    #[tokio::test]
    async fn a_gateway_token_cannot_call_a_plan_model() {
        let r = rig("plan-gw-cannot", &["gpt-5.5", "gpt-6-sol"], true).await;
        let (session, keyed) = r.gateway_token("deepseek-flash");
        let (status, body) = status_and_body(r.post(&keyed, &plan_req("gpt-6-sol")).await).await;
        assert_eq!((status, body["error"]["type"].clone()), (404, json!("model_not_found")), "a Gateway token resolves against keyed routes only");
        assert_eq!((r.responses().len(), r.keyed_hits.load(Ordering::SeqCst)), (0, 0));
        assert_eq!(r.calls(&session, 1).await[0].outcome, ModelCallOutcome::GatewayError);
    }

    #[tokio::test]
    async fn a_plan_token_cannot_call_a_keyed_model() {
        let r = rig("plan-cannot-keyed", &["gpt-5.5", "gpt-6-sol"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5", "deepseek-flash"]);
        let (status, body) = status_and_body(r.post(&plan, &plan_req("deepseek-flash")).await).await;
        assert_eq!((status, body["error"]["type"].clone()), (404, json!("model_not_found")), "a Plan token resolves against plan routes only, even for a keyed id its grant names");
        let (status, body) = status_and_body(r.post(&plan, &plan_req("gpt-6-sol")).await).await;
        assert_eq!((status, body["error"]["type"].clone()), (403, json!("model_out_of_scope")), "a listed slug the grant does not name");
        assert_eq!((r.responses().len(), r.keyed_hits.load(Ordering::SeqCst)), (0, 0));
        assert_eq!(r.calls(&session, 2).await.iter().map(|c| c.outcome).collect::<Vec<_>>(), [ModelCallOutcome::GatewayError, ModelCallOutcome::RejectedScope]);
    }

    #[tokio::test]
    async fn a_gateway_without_set_plan_resolves_no_plan_model() {
        let r = rig("plan-unset", &["gpt-5.5"], false).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        for model in ["gpt-5.5", "gpt-6-sol"] {
            let (status, body) = status_and_body(r.post(&plan, &plan_req(model)).await).await;
            assert_eq!((status, body["error"]["type"].clone()), (404, json!("model_not_found")), "{model}");
        }
        let (_, listed) = status_and_body(r.get(Some(&plan), "/openai/v1/models").await).await;
        assert_eq!(listed["data"], json!([]));
        assert_eq!((r.responses().len(), r.keyed_hits.load(Ordering::SeqCst)), (0, 0));
        assert_eq!(r.calls(&session, 2).await.len(), 2);
    }

    #[tokio::test]
    async fn a_configured_helper_the_account_does_not_list_is_replaced_by_the_sessions_model_and_logged() {
        let r = rig("plan-helper-unlisted", &["gpt-5.5"], true).await;
        assert_eq!(r.login.cfg.helper_models[CODEX], ["gpt-5.6-luna"]);
        let grant = alethio_node::auth::grant(new_session(), HarnessId::parse(CODEX).unwrap(), alethio_node::auth::Resolved::Login(LoginProvider::Openai), "gpt-5.5", &r.login.broker.models());
        assert_eq!(grant.models, ["gpt-5.5"], "the grant leaves the unlisted helper out");
        let (session, plan) = r.plan_grant(grant);
        assert_eq!(r.post(&plan, &plan_req("gpt-5.6-luna")).await.status(), 200);
        assert_eq!(r.sent()[0]["model"], json!("gpt-5.5"));
        let c = &r.calls(&session, 1).await[0];
        assert_eq!((c.requested_model.as_str(), c.upstream_model.as_str()), ("gpt-5.6-luna", "gpt-5.5"));
    }

    #[tokio::test]
    async fn an_exact_granted_slug_wins_over_a_helper_rule() {
        let r = rig("plan-exact-wins", &["gpt-5.5", "gpt-5.6-luna", "gpt-5.6-terra"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5", "gpt-5.6-luna"]);
        for asked in ["gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-unlisted"] {
            assert_eq!(r.post(&plan, &plan_req(asked)).await.status(), 200, "{asked}");
        }
        let models: Vec<Value> = r.sent().iter().map(|b| b["model"].clone()).collect();
        assert_eq!(models, [json!("gpt-5.6-luna"), json!("gpt-5.5"), json!("gpt-5.5")], "a listed but ungranted slug and an unlisted one both match the helper glob");
        assert_eq!(r.calls(&session, 3).await.len(), 3);
    }

    #[tokio::test]
    async fn a_capped_plan_session_gets_no_max_output_tokens() {
        let r = rig("plan-capped", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.gateway.set_limits(&session, SessionLimits { tokens: Some(1_000_000), nanousd: Some(1_000_000_000) });
        let mut asked = plan_req("gpt-5.5");
        assert_eq!(r.post(&plan, &asked).await.status(), 200);
        asked["max_output_tokens"] = json!(64);
        assert_eq!(r.post(&plan, &asked).await.status(), 200);
        for body in r.sent() {
            assert_eq!(body.get("max_output_tokens"), None, "{body}");
        }
        assert_eq!(r.calls(&session, 2).await.iter().map(|c| c.outcome).collect::<Vec<_>>(), [ModelCallOutcome::Ok, ModelCallOutcome::Ok]);
        assert_eq!(r.gateway.room(&session).map(|(t, _)| t), Some(Some(1_000_000)), "the calls reserved output 0 and spent no usage the fake did not report");
    }

    #[tokio::test]
    async fn a_keyed_upstream_redirect_is_not_followed() {
        let (elsewhere, elsewhere_hits) = keyed_upstream(200, vec![]).await;
        let r = rig_keyed("keyed-redirect", &["gpt-5.5"], true, 307, vec![("location", format!("{elsewhere}/responses"))]).await;
        let (session, keyed) = r.gateway_token("deepseek-flash");
        let resp = r.post(&keyed, &plan_req("deepseek-flash")).await;
        assert_eq!(resp.status(), 307);
        assert_eq!((r.keyed_hits.load(Ordering::SeqCst), elsewhere_hits.load(Ordering::SeqCst)), (1, 0));
        assert_eq!(r.calls(&session, 1).await[0].outcome, ModelCallOutcome::UpstreamError);
    }

    #[tokio::test]
    async fn model_call_logs_no_reasoning_item_body() {
        let r = rig("plan-reasoning", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let body = json!({"model": "gpt-5.5", "stream": true, "reasoning": {"effort": "low", "summary": "auto"}, "input": [
            {"type": "reasoning", "id": "rs_1", "summary": [{"type": "summary_text", "text": "MARK-SUMMARY-KEPT"}], "encrypted_content": "MARK-ENCRYPTED-BLOB"},
            {"type": "reasoning", "id": "rs_2", "summary": [{"type": "summary_text", "text": "MARK-SUMMARY-DROPPED"}]},
            {"type": "message", "role": "user", "content": "hi"},
        ]});
        assert_eq!(r.post(&plan, &body).await.status(), 200);
        let sent = r.responses()[0].body.clone();
        assert!(sent.contains("MARK-ENCRYPTED-BLOB") && !sent.contains("MARK-SUMMARY-DROPPED"), "the kept item went upstream and the dropped one did not");
        let c = &r.calls(&session, 1).await[0];
        assert_eq!((c.outcome, c.request_effort.as_deref()), (ModelCallOutcome::Ok, Some("low")));
        let logged = serde_json::to_string(&r.store.events(&session).unwrap().into_iter().map(|e| e.body).collect::<Vec<_>>()).unwrap();
        for mark in ["MARK-ENCRYPTED-BLOB", "MARK-SUMMARY-KEPT", "MARK-SUMMARY-DROPPED", "rs_1"] {
            assert!(!logged.contains(mark), "{mark} reached the session's events");
        }
    }
}

mod models {
    use super::*;

    #[tokio::test]
    async fn models_without_a_token_is_401_and_makes_no_broker_call() {
        let r = rig("plan-models-401", &["gpt-5.5"], true).await;
        let before = r.login.fake.seen("/v1/models").len();
        assert_eq!(r.get(None, "/openai/v1/models").await.status(), 401);
        assert_eq!(r.get(Some("not-a-token"), "/openai/v1/models").await.status(), 401);
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.tokens.revoke(&session);
        assert_eq!(r.get(Some(&plan), "/openai/v1/models").await.status(), 401);
        assert_eq!(r.login.fake.seen("/v1/models").len(), before);
    }

    #[tokio::test]
    async fn a_plan_token_lists_only_its_plan_models_from_the_cache_outside_a_turn_too_with_no_upstream_call() {
        let r = rig("plan-models-list", &["gpt-5.5", "gpt-5.6-luna", "gpt-6-sol"], true).await;
        let before = r.login.fake.seen("/v1/models").len();
        let (session, plan) = r.plan_token(&["gpt-5.5", "gpt-5.6-luna", "gpt-retired"]);
        r.tokens.set_turn_active(&session, 1, false);
        let (status, listed) = status_and_body(r.get(Some(&plan), "/openai/v1/models").await).await;
        assert_eq!(status, 200);
        assert_eq!(listed["data"], json!([
            {"id": "gpt-5.5", "object": "model", "created": 0, "owned_by": "openai-chatgpt"},
            {"id": "gpt-5.6-luna", "object": "model", "created": 0, "owned_by": "openai-chatgpt"},
        ]));
        let (_, anthropic) = status_and_body(r.get(Some(&plan), "/anthropic/v1/models").await).await;
        assert_eq!(anthropic["data"], json!([]), "plan models are served on the Responses wire only");
        let (_, keyed) = r.gateway_token("deepseek-flash");
        let (_, listed) = status_and_body(r.get(Some(&keyed), "/openai/v1/models").await).await;
        assert_eq!(listed["data"].as_array().unwrap().iter().map(|m| m["id"].clone()).collect::<Vec<_>>(), [json!("deepseek-flash"), json!("gpt-5.5")]);
        assert_eq!(listed["data"][1]["owned_by"], json!("deepseek"));
        assert_eq!(r.login.fake.seen("/v1/models").len(), before);
    }
}

mod headers {
    use super::*;

    /// What Codex and Pi send beside the body (P0-A row 9), and the identity headers §1.8 names.
    const HARNESS_HEADERS: [(&str, &str); 16] = [
        ("content-type", "application/json"),
        ("accept", "text/event-stream"),
        ("user-agent", "codex_cli_rs/0.165.0"),
        ("originator", "codex_cli_rs"),
        ("openai-beta", "responses=experimental"),
        ("idempotency-key", "k1"),
        ("session_id", "s1"),
        ("session-id", "s1"),
        ("version", "0.165.0"),
        ("chatgpt-account-id", "acct-1"),
        ("openai-organization", "org-1"),
        ("openai-project", "proj-1"),
        ("x-codex-beta-features", "f"),
        ("x-codex-turn-metadata", "{}"),
        ("x-client-request-id", "c1"),
        ("x-stainless-os", "MacOS"),
    ];

    async fn send_as_harness(r: &Rig, token: &str) -> reqwest::Response {
        let mut req = Rig::client().post(format!("{}/openai/v1/responses", r.url)).bearer_auth(token).body(plan_req("gpt-5.5").to_string());
        for (k, v) in HARNESS_HEADERS {
            req = req.header(k, v);
        }
        req.send().await.unwrap()
    }

    #[tokio::test]
    async fn only_content_type_accept_and_the_alethio_user_agent_go_upstream_among_application_headers() {
        let r = rig("plan-headers-app", &["gpt-5.5"], true).await;
        let (_, plan) = r.plan_token(&["gpt-5.5"]);
        assert_eq!(send_as_harness(&r, &plan).await.status(), 200);
        let seen = &r.responses()[0];
        let transport = ["host", "content-length", "accept-encoding", "authorization"];
        let mut application: Vec<(String, String)> = seen.headers.iter().filter(|(k, _)| !transport.contains(&k.as_str())).cloned().collect();
        application.sort();
        let ua = format!("Alethio/{}", env!("CARGO_PKG_VERSION"));
        assert_eq!(application, [("accept".to_string(), "text/event-stream".to_string()), ("content-type".into(), "application/json".into()), ("user-agent".into(), ua)]);
    }

    #[tokio::test]
    async fn the_transport_headers_host_content_length_accept_encoding_identity_and_the_brokers_authorization_are_the_only_others() {
        let r = rig("plan-headers-transport", &["gpt-5.5"], true).await;
        let (_, plan) = r.plan_token(&["gpt-5.5"]);
        assert_eq!(send_as_harness(&r, &plan).await.status(), 200);
        let seen = &r.responses()[0];
        let mut names: Vec<&str> = seen.headers.iter().map(|(k, _)| k.as_str()).collect();
        names.sort();
        assert_eq!(names, ["accept", "accept-encoding", "authorization", "content-length", "content-type", "host", "user-agent"]);
        let value = |name: &str| seen.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()).unwrap();
        assert_eq!(value("accept-encoding"), "identity");
        assert_eq!(value("content-length"), seen.body.len().to_string());
        assert_eq!(Some(value("authorization")), r.login.fake.access_tokens().last().map(|t| format!("Bearer {t}")), "the broker's bearer");
        assert!(!value("authorization").contains(&plan), "never the session token");
    }

    #[tokio::test]
    async fn the_fake_refuses_any_other_header_and_no_test_sends_one() {
        let r = rig("plan-headers-fake", &["gpt-5.5"], true).await;
        let bearer = r.login.fake.access_tokens().last().unwrap().clone();
        let direct = |extra: Option<(&'static str, &'static str)>| {
            let mut req = Rig::client().post(format!("{}/v1/responses", r.login.fake.url)).bearer_auth(&bearer).header("content-type", "application/json").body(plan_req("gpt-5.5").to_string());
            if let Some((k, v)) = extra {
                req = req.header(k, v);
            }
            req.send()
        };
        assert_eq!(direct(None).await.unwrap().status(), 200);
        for (k, v) in [("originator", "codex_cli_rs"), ("accept-encoding", "gzip"), ("x-stainless-os", "MacOS")] {
            let (status, body) = status_and_body(direct(Some((k, v))).await.unwrap()).await;
            assert_eq!((status, body["error"]["code"].clone(), body["error"]["param"].clone()), (400, json!("unlisted_header"), json!(k)));
        }
        assert_eq!(r.login.fake.refused_headers(), ["originator", "accept-encoding", "x-stainless-os"]);
        r.login.fake.state.lock().unwrap().refused_headers.clear();
        let (_, plan) = r.plan_token(&["gpt-5.5"]);
        assert_eq!(send_as_harness(&r, &plan).await.status(), 200);
        assert_eq!(r.login.fake.refused_headers(), Vec::<String>::new(), "the gateway sent the fake nothing it refuses; every rig checks this when it drops");
    }

    #[tokio::test]
    async fn an_upstream_openai_organization_request_id_or_usage_header_never_reaches_the_harness() {
        let r = rig("plan-headers-response", &["gpt-5.5"], true).await;
        let upstream = [
            ("openai-organization", "org-secret"),
            ("openai-project", "proj-secret"),
            ("x-request-id", "req_123"),
            ("openai-processing-ms", "12"),
            ("x-ratelimit-remaining-tokens", "99"),
            ("x-codex-primary-used-percent", "40"),
            ("set-cookie", "a=b"),
            ("cache-control", "no-store"),
        ];
        r.login.fake.script(|s| s.api_headers = upstream.iter().map(|(k, v)| (*k, v.to_string())).collect());
        let (_, plan) = r.plan_token(&["gpt-5.5"]);
        let resp = r.post(&plan, &plan_req("gpt-5.5")).await;
        assert_eq!(resp.status(), 200);
        let got = resp.headers().clone();
        for (k, _) in &upstream[..7] {
            assert!(!got.contains_key(*k), "{k} reached the harness");
        }
        assert_eq!((got["content-type"].to_str().unwrap(), got["cache-control"].to_str().unwrap()), ("application/json", "no-store"));
        assert!(got.keys().all(|k| ["content-type", "cache-control", "transfer-encoding", "date"].contains(&k.as_str())), "{got:?}");
    }

    #[tokio::test]
    async fn a_body_over_the_limit_fails_body_too_large() {
        let r = rig("plan-headers-body", &["gpt-5.5"], true).await;
        assert_eq!(r.login.cfg.body_rule, alethio_node::gateway::plan::BodyRule::Plain);
        r.login.fake.script(|s| s.body_limit = Some(1 << 20));
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let mut big = plan_req("gpt-5.5");
        big["input"][0]["content"] = json!("x".repeat(3 << 19));
        let (status, body) = status_and_body(r.post(&plan, &big).await).await;
        assert_eq!((status, body), (400, json!({"error": {"type": "alethio_plan", "code": "unsupported:body_too_large", "message": "Your ChatGPT plan does not support this request."}})));
        let seen = &r.responses()[0];
        assert!(seen.body.len() > 1 << 20 && seen.headers.iter().all(|(k, _)| k != "content-encoding"), "the body went upstream plain");
        let c = &r.calls(&session, 1).await[0];
        assert_eq!((c.status, c.outcome, c.error.as_deref()), (413, ModelCallOutcome::UpstreamError, Some("unsupported:body_too_large")));
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 200, "a body under the limit goes through");
    }

    #[tokio::test]
    async fn an_encoded_inbound_body_is_refused_415() {
        let r = rig("plan-headers-415", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let send = |encoding: &'static str| Rig::client().post(format!("{}/openai/v1/responses", r.url)).bearer_auth(&plan).header("content-type", "application/json").header("content-encoding", encoding).body(plan_req("gpt-5.5").to_string()).send();
        for encoding in ["gzip", "zstd", "br"] {
            let (status, body) = status_and_body(send(encoding).await.unwrap()).await;
            assert_eq!((status, body["error"]["code"].clone()), (415, json!("encoded_body_unsupported")), "{encoding}");
        }
        assert_eq!(r.responses().len(), 0);
        assert_eq!(send("identity").await.unwrap().status(), 200);
        assert_eq!(r.calls(&session, 4).await.iter().map(|c| c.outcome).collect::<Vec<_>>(), [ModelCallOutcome::GatewayError, ModelCallOutcome::GatewayError, ModelCallOutcome::GatewayError, ModelCallOutcome::Ok]);
    }
}
