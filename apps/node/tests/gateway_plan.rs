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
use alethio_node::logins::{Consent, SignInStep, SignOutOpts};
use alethio_node::outbox::Store;
use alethio_node::tokens::{Grant, TokenRoute, TokenState, Tokens};
use alethio_node::{local_http, secrets};
use alethio_protocol::*;
use common::fake_oauth::{ApiAnswer, RefreshAnswer, Seen};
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

/// The supervisor as the plan route sees it: every `fail_turn`, recorded.
#[derive(Default)]
struct Turns(std::sync::Mutex<Vec<(SessionId, LoginFailure)>>);

impl TurnSink for Turns {
    fn fail_turn(&self, session: &SessionId, why: LoginFailure) -> BoxFuture<'_, ()> {
        self.0.lock().unwrap().push((session.clone(), why));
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
    turns: Arc<Turns>,
}

/// A node signed in to the fake OpenAI whose account lists `listed`, with a keyed provider
/// that serves `deepseek-flash` and, under the same name as a plan slug, `gpt-5.5`. Codex's
/// helper rule is `gpt-5.6-*`. `plan` says whether `set_plan` runs.
async fn rig(name: &str, listed: &[&str], plan: bool) -> Rig {
    rig_keyed(name, listed, plan, 200, vec![], common::logins::config(|_| {})).await
}

/// A rig on the bundled plan data as `f` changes it, listing `gpt-5.5`.
async fn rig_with(name: &str, f: impl FnOnce(&mut PlanConfig)) -> Rig {
    rig_keyed(name, &["gpt-5.5"], true, 200, vec![], common::logins::config(f)).await
}

/// Signs the rig's broker in to the fake, as the rig does at its start.
async fn sign_in(login: &LoginsRig) {
    let mut steps = Box::pin(login.broker.sign_in(Consent { background_use: true }, RecordingAdmission::new()).await.expect("the sign-in starts"));
    let Some(SignInStep::OpenBrowser { url }) = steps.next().await else { panic!("the sign-in opens a browser") };
    login.fake.approve(&url).await;
    assert!(matches!(steps.next().await, Some(SignInStep::Done)), "the rig signs in");
}

async fn rig_keyed(name: &str, listed: &[&str], plan: bool, keyed_status: u16, keyed_headers: Vec<(&'static str, String)>, cfg: &'static PlanConfig) -> Rig {
    let login = LoginsRig::with(name, Host::NoSandbox, cfg).await;
    let models = listed.iter().map(|slug| json!({"slug": slug, "display_name": slug, "visibility": "list", "context_window": 272000, "max_output_tokens": 128000})).collect();
    login.fake.script(|s| s.models = Value::Array(models));
    sign_in(&login).await;
    assert_eq!(login.broker.models().iter().map(|m| m.slug.as_str()).collect::<Vec<_>>(), listed, "the broker's cache lists the account's models");
    let (keyed, keyed_hits) = keyed_upstream(keyed_status, keyed_headers).await;
    let db = login.node_db();
    let store = Arc::new(Store::open(&db, NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap()).unwrap());
    secrets::set(&db, "provider/deepseek", "sk-test-key").unwrap();
    let (providers, mcp) = secrets::open(&db).unwrap();
    let deepseek = ProviderId::parse("deepseek").unwrap();
    let keyed_route = |id: &str| ModelRoute { id: id.into(), provider: deepseek.clone(), upstream_model: "deepseek-flash".into(), display_name: None, price_id: None, context_window: None, max_output_tokens: None };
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
    let turns = Arc::<Turns>::default();
    if plan {
        gateway.set_plan(PlanDeps { broker: login.broker.clone(), plan: login.cfg, turns: turns.clone() });
    }
    let hub = alethio_node::hub::Hub::new(store.clone(), mcp, alethio_node::hub::trust::TrustTable::new(&db));
    let server = local_http::bind(0, tokens.clone(), gateway.clone(), hub, None).await.unwrap();
    Rig { login, url: format!("http://{}", server.addr), store, tokens, gateway, keyed_hits, turns }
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

    /// The upstream answers the fake gives next, in order.
    fn script(&self, answers: impl IntoIterator<Item = ApiAnswer>) {
        self.login.fake.script(|s| s.api.extend(answers));
    }

    /// Every `fail_turn` for `session` once `n` have come, and a settle after for any extra.
    async fn failed(&self, session: &SessionId, n: usize) -> Vec<LoginFailure> {
        let of = || self.turns.0.lock().unwrap().iter().filter(|(s, _)| s == session).map(|(_, w)| w.clone()).collect::<Vec<_>>();
        for _ in 0..250 {
            if of().len() >= n {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        of()
    }
}

fn plan_body(code: &str, message: &str) -> Value {
    json!({"error": {"type": "alethio_plan", "code": code, "message": message}})
}

fn upstream_error(code: &str) -> Value {
    json!({"error": {"message": "upstream words", "type": "invalid_request_error", "code": code}})
}

const USAGE_LIMIT: &str = "subscription_sharing_usage_limit_exceeded";

fn created() -> Value {
    json!({"type": "response.created", "response": {"id": "resp_1", "object": "response", "status": "in_progress"}})
}

fn delta(text: &str) -> Value {
    json!({"type": "response.output_text.delta", "item_id": "msg_1", "delta": text})
}

fn completed() -> Value {
    json!({"type": "response.completed", "response": {"id": "resp_1", "object": "response", "status": "completed", "usage": {"input_tokens": 9, "output_tokens": 2}}})
}

fn failed_upstream(code: &str, message: &str) -> Value {
    json!({"type": "response.failed", "response": {"id": "resp_1", "object": "response", "status": "failed", "error": {"code": code, "message": message}}})
}

/// The bytes the fake sends for a `Stream` of these events.
fn sse_text(events: &[Value]) -> String {
    events.iter().map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap())).collect()
}

/// The fixed event the harness gets in place of upstream's `response.failed`.
fn fixed_failed(code: &str, message: &str) -> String {
    let data = json!({"type": "response.failed", "response": {"object": "response", "status": "failed", "error": plan_body(code, message)["error"]}});
    format!("event: response.failed\ndata: {data}\n\n")
}

/// In the parent, runs `test` again in a child of this binary whose stderr, the node log, is a
/// file, and returns `None` once the child passed. In the child, returns that file.
fn node_log_in_child(test: &str) -> Option<std::path::PathBuf> {
    const NODE_LOG: &str = "GATEWAY_PLAN_NODE_LOG";
    if let Some(log) = std::env::var_os(NODE_LOG) {
        return Some(log.into());
    }
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("stderr");
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture", "--test-threads", "1"])
        .env(NODE_LOG, &log)
        .stderr(std::fs::File::create(&log).unwrap())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success() && stdout.contains("1 passed"), "child: {stdout}");
    None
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
        assert_eq!((status, body["error"]["type"].clone()), (403, json!("model_out_of_scope")), "a Gateway token resolves against keyed routes only, and a plan slug is out of its scope (§1.5)");
        let (status, body) = status_and_body(r.post(&keyed, &plan_req("no-such-model")).await).await;
        assert_eq!((status, body["error"]["type"].clone()), (404, json!("model_not_found")), "an id on neither route");
        assert_eq!((r.responses().len(), r.keyed_hits.load(Ordering::SeqCst)), (0, 0));
        assert_eq!(r.calls(&session, 2).await.iter().map(|c| c.outcome).collect::<Vec<_>>(), [ModelCallOutcome::RejectedScope, ModelCallOutcome::GatewayError]);
    }

    #[tokio::test]
    async fn a_plan_token_cannot_call_a_keyed_model() {
        let r = rig("plan-cannot-keyed", &["gpt-5.5", "gpt-6-sol"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5", "deepseek-flash"]);
        let (status, body) = status_and_body(r.post(&plan, &plan_req("deepseek-flash")).await).await;
        assert_eq!((status, body["error"]["type"].clone()), (403, json!("model_out_of_scope")), "a Plan token resolves against plan routes only, even for a keyed id its grant names (§1.5)");
        let (status, body) = status_and_body(r.post(&plan, &plan_req("gpt-6-sol")).await).await;
        assert_eq!((status, body["error"]["type"].clone()), (403, json!("model_out_of_scope")), "a listed slug the grant does not name");
        assert_eq!((r.responses().len(), r.keyed_hits.load(Ordering::SeqCst)), (0, 0));
        assert_eq!(r.calls(&session, 2).await.iter().map(|c| c.outcome).collect::<Vec<_>>(), [ModelCallOutcome::RejectedScope, ModelCallOutcome::RejectedScope]);
    }

    /// docs/CLAUDE-PLAN-LOGIN.md §7.4 and §7.6: a Claude-plan session's token reaches the hub only.
    #[tokio::test]
    async fn a_claude_plan_token_buys_no_model_call_on_any_route() {
        let r = rig("claude-hub-only", &["gpt-5.5", "gpt-6-sol"], true).await;
        let session = new_session();
        let grant = Grant { session: session.clone(), harness: HarnessId::parse("claude-code").unwrap(), route: TokenRoute::HubOnly, models: vec![] };
        let token = r.tokens.mint(grant).expose().to_string();
        r.tokens.set_turn_active(&session, 1, true);
        for model in ["gpt-5.5", "deepseek-flash", "sonnet", "no-such-model"] {
            let (status, body) = status_and_body(r.post(&token, &plan_req(model)).await).await;
            assert_eq!((status, body["error"]["type"].clone()), (403, json!("model_out_of_scope")), "{model} on the Responses wire");
        }
        let messages = json!({"model": "sonnet", "max_tokens": 16, "messages": [{"role": "user", "content": "hi"}]});
        let resp = Rig::client().post(format!("{}/anthropic/v1/messages", r.url)).bearer_auth(&token).json(&messages).send().await.unwrap();
        let (status, body) = status_and_body(resp).await;
        assert_eq!((status, body["error"]["type"].clone()), (403, json!("model_out_of_scope")), "the Anthropic wire");
        for path in ["/openai/v1/models", "/anthropic/v1/models"] {
            let (status, listed) = status_and_body(r.get(Some(&token), path).await).await;
            assert_eq!((status, listed["data"].clone()), (200, json!([])), "{path} lists nothing");
        }
        assert_eq!((r.responses().len(), r.keyed_hits.load(Ordering::SeqCst)), (0, 0), "no upstream saw a call");
        assert!(r.calls(&session, 5).await.iter().all(|c| c.outcome == ModelCallOutcome::RejectedScope));
    }

    #[tokio::test]
    async fn a_gateway_without_set_plan_resolves_no_plan_model() {
        let r = rig("plan-unset", &["gpt-5.5"], false).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        for (model, want) in [("gpt-5.5", (403, json!("model_out_of_scope"))), ("gpt-6-sol", (404, json!("model_not_found")))] {
            let (status, body) = status_and_body(r.post(&plan, &plan_req(model)).await).await;
            assert_eq!((status, body["error"]["type"].clone()), want, "{model}: the keyed route names gpt-5.5, nothing names gpt-6-sol");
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
        let r = rig_keyed("keyed-redirect", &["gpt-5.5"], true, 307, vec![("location", format!("{elsewhere}/responses"))], common::logins::config(|_| {})).await;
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

/// Signs the broker out as `Logins` does: the flip under the launch gate, then the revocation.
async fn sign_out(login: &LoginsRig) {
    let ticket = login.broker.begin_sign_out(SignOutOpts::default(), &login.logins.launch_gate().await).await.expect("the sign-out starts");
    assert!(login.broker.finish_sign_out(ticket).await.is_ok(), "the sign-out revokes");
}

fn until_in(until: &str, secs: i64) -> bool {
    let at = time::OffsetDateTime::parse(until, &time::format_description::well_known::Rfc3339).unwrap();
    (at - time::OffsetDateTime::now_utc() - time::Duration::seconds(secs)).abs() < time::Duration::seconds(5)
}

mod outcomes {
    use super::*;

    #[tokio::test]
    async fn the_upstream_request_carries_the_brokers_bearer_and_not_the_session_token() {
        let r = rig("plan-bearer", &["gpt-5.5"], true).await;
        let (_, plan) = r.plan_token(&["gpt-5.5"]);
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 200);
        let seen = &r.responses()[0];
        assert_eq!(seen.authorization, r.login.fake.access_tokens().last().map(|t| format!("Bearer {t}")));
        assert!(seen.headers.iter().all(|(_, v)| !v.contains(&plan)) && !seen.body.contains(&plan), "the session token never goes upstream");
    }

    #[tokio::test]
    async fn a_401_refreshes_once_and_retries_once() {
        let r = rig("plan-401-refresh", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.script([ApiAnswer::Status(401, upstream_error("token_expired"))]);
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 200);
        assert_eq!(r.login.fake.refreshes().len(), 1);
        let bearers: Vec<_> = r.responses().iter().map(|s| s.authorization.clone().unwrap()).collect();
        let tokens = r.login.fake.access_tokens();
        assert_eq!(bearers, [format!("Bearer {}", tokens[tokens.len() - 2]), format!("Bearer {}", tokens[tokens.len() - 1])], "the old token, then the refreshed one");
        assert_eq!(r.calls(&session, 1).await[0].outcome, ModelCallOutcome::Ok);
        assert_eq!(r.failed(&session, 0).await, []);
    }

    #[tokio::test]
    async fn a_429_with_the_workplace_code_or_an_unlisted_code_is_a_usage_limit() {
        let bodies = [
            upstream_error(USAGE_LIMIT),
            upstream_error("subscription_sharing_workplace_individual_usage_limit_exceeded"),
            upstream_error("subscription_sharing_user_unavailable"),
            upstream_error("a_code_nobody_listed"),
            json!({"detail": "slow down"}),
        ];
        for (i, body) in bodies.into_iter().enumerate() {
            let r = rig(&format!("plan-429-{i}"), &["gpt-5.5"], true).await;
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            r.script([ApiAnswer::Status(429, body.clone())]);
            let (status, got) = status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await;
            assert_eq!((status, got), (429, plan_body("chatgpt_usage_limit", "Your ChatGPT plan's usage limit is reached.")), "{body}");
            let c = &r.calls(&session, 1).await[0];
            assert_eq!((c.status, c.outcome, c.error.as_deref()), (429, ModelCallOutcome::UpstreamError, Some("chatgpt_usage_limit")));
            assert_eq!(r.failed(&session, 1).await, [LoginFailure::RateLimited { until: None }]);
        }
    }

    #[test]
    fn unauthorized_maps_to_chatgpt_unavailable() {
        use alethio_node::gateway::plan::{Ending, PlanOutcome, failure};
        assert_eq!(failure(&PlanOutcome::Unauthorized), Some(LoginFailure::Unavailable));
        let row = Ending::Upstream(PlanOutcome::Unauthorized).row();
        assert_eq!((row.status, row.code.as_str(), row.outcome, row.transient), (503, "chatgpt_unavailable", ModelCallOutcome::UpstreamError, true));
        assert_eq!(row, Ending::Upstream(PlanOutcome::Unavailable).row());
    }

    #[tokio::test]
    async fn a_failed_calls_model_call_carries_the_upstream_request_id_and_the_harness_never_gets_it() {
        let r = rig("plan-request-id", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let id = |v: &str| vec![("x-request-id", v.to_string())];
        r.script([
            ApiAnswer::With(503, upstream_error("server_is_overloaded"), id("req_7f3a91")),
            ApiAnswer::With(200, json!({"id": "resp_fake", "object": "response", "status": "completed"}), id("req_ok")),
            ApiAnswer::With(400, upstream_error("subscription_sharing_unsupported_capability"), id("req with spaces")),
        ]);
        for _ in 0..3 {
            let resp = r.post(&plan, &plan_req("gpt-5.5")).await;
            assert!(!resp.headers().contains_key("x-request-id"));
            assert!(!resp.text().await.unwrap().contains("req_"), "the harness never gets the id");
        }
        r.login.fake.script(|s| s.api_headers = id("req_in_stream"));
        r.script([ApiAnswer::Stream(vec![created(), failed_upstream("server_error", "boom")])]);
        assert!(!r.post(&plan, &plan_req("gpt-5.5")).await.text().await.unwrap().contains("req_"));
        let ids: Vec<_> = r.calls(&session, 4).await.iter().map(|c| (c.outcome, c.upstream_request_id.clone())).collect();
        assert_eq!(ids, [
            (ModelCallOutcome::UpstreamError, Some("req_7f3a91".to_string())),
            (ModelCallOutcome::Ok, None),
            (ModelCallOutcome::UpstreamError, None),
            (ModelCallOutcome::UpstreamError, Some("req_in_stream".to_string())),
        ]);
    }

    #[tokio::test]
    async fn each_outcome_gives_the_code_and_login_failure_of_the_1_8_table_and_calls_fail_turn_once() {
        let r = rig_with("plan-table", |c| c.unavailable_fail_after = 1).await;
        let refused = |status: u16| (403, "chatgpt_refused".to_string(), ModelCallOutcome::UpstreamError, LoginFailure::UnsupportedRequest { param: format!("upstream_{status}") });
        let unavailable = (503, "chatgpt_unavailable".to_string(), ModelCallOutcome::UpstreamError, LoginFailure::Unavailable);
        let unsupported = |param: &str| (400, format!("unsupported:{param}"), ModelCallOutcome::UpstreamError, LoginFailure::UnsupportedRequest { param: param.into() });
        let cases = [
            (400, json!({"error": {"code": "subscription_sharing_unsupported_capability", "param": "reasoning.summary"}}), unsupported("reasoning.summary")),
            (403, upstream_error("subscription_sharing_route_not_supported"), unsupported("subscription_sharing_route_not_supported")),
            (413, upstream_error("request_too_large"), unsupported("body_too_large")),
            (503, upstream_error("server_is_overloaded"), unavailable.clone()),
            (503, upstream_error("subscription_sharing_usage_unavailable"), unavailable.clone()),
            (503, upstream_error("subscription_sharing_user_unavailable"), unavailable.clone()),
            (401, upstream_error("subscription_sharing_invalid_user"), unavailable.clone()),
            (500, json!({"detail": "boom"}), unavailable.clone()),
            (418, upstream_error("teapot"), refused(418)),
            (401, upstream_error("account_deactivated"), refused(401)),
            (403, upstream_error("chatpass_v2_blocked"), refused(403)),
            (429, upstream_error(USAGE_LIMIT), (429, "chatgpt_usage_limit".into(), ModelCallOutcome::UpstreamError, LoginFailure::RateLimited { until: None })),
        ];
        for (upstream, body, (status, code, outcome, why)) in cases {
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            r.script([ApiAnswer::Status(upstream, body.clone()), ApiAnswer::Status(upstream, body.clone())]);
            for _ in 0..2 {
                let (got, answer) = status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await;
                assert_eq!((got, answer["error"]["type"].clone(), answer["error"]["code"].clone()), (status, json!("alethio_plan"), json!(code)), "{upstream} {body}");
            }
            let calls = r.calls(&session, 2).await;
            assert_eq!((calls[0].status, calls[0].outcome), (upstream as u64, outcome), "{body}");
            assert_eq!(calls.iter().map(|c| c.error.clone()).collect::<Vec<_>>(), [Some(code.clone()), Some(code.clone())]);
            assert_eq!(r.failed(&session, 1).await, [why], "once, for {upstream} {body}");
        }
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let (got, answer) = status_and_body(r.post(&plan, &with(json!({"stream": false}))).await).await;
        assert_eq!((got, answer), (400, plan_body("unsupported:stream", "Your ChatGPT plan does not support this request.")));
        assert_eq!(r.calls(&session, 1).await[0].outcome, ModelCallOutcome::GatewayError);
        assert_eq!(r.failed(&session, 1).await, [LoginFailure::UnsupportedRequest { param: "stream".into() }]);
    }

    #[tokio::test]
    async fn an_unmapped_418_or_422_or_a_detail_body_gets_the_fixed_chatgpt_refused_body_and_no_byte_of_a_token_shaped_upstream_body_reaches_the_harness_or_the_log() {
        let Some(log) = node_log_in_child("outcomes::an_unmapped_418_or_422_or_a_detail_body_gets_the_fixed_chatgpt_refused_body_and_no_byte_of_a_token_shaped_upstream_body_reaches_the_harness_or_the_log") else { return };
        let r = rig("plan-unmapped", &["gpt-5.5"], true).await;
        let token = r.login.fake.access_tokens().last().unwrap().clone();
        let refresh = r.login.fake.refresh_tokens().last().unwrap().clone();
        let answers = [
            (418, json!({"error": {"code": token, "message": format!("your token {token}"), "param": refresh}})),
            (422, json!({"error": {"code": "unprocessable", "message": token, "param": token}, "token": refresh})),
            (403, json!({"detail": format!("Bearer {token}")})),
        ];
        let mut seen = vec![];
        for (status, body) in answers {
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            r.script([ApiAnswer::Status(status, body)]);
            let resp = r.post(&plan, &plan_req("gpt-5.5")).await;
            seen.push(format!("{:?}", resp.headers()));
            let (got, answer) = status_and_body(resp).await;
            assert_eq!((got, answer.clone()), (403, plan_body("chatgpt_refused", "Your ChatGPT plan refused this request.")), "{status}");
            seen.push(answer.to_string());
            assert_eq!(r.failed(&session, 1).await, [LoginFailure::UnsupportedRequest { param: format!("upstream_{status}") }]);
            seen.push(serde_json::to_string(&r.store.events(&session).unwrap().into_iter().map(|e| e.body).collect::<Vec<_>>()).unwrap());
        }
        let printed = std::fs::read_to_string(log).unwrap();
        assert!(printed.contains("plan_upstream status=418 code=- request_id=-") && printed.contains("plan_upstream status=422 code=unprocessable"), "the log was captured: {printed}");
        for t in r.login.fake.tokens() {
            assert!(!printed.contains(t.as_str()), "the node log holds a token");
            assert!(seen.iter().all(|s| !s.contains(t.as_str())), "the harness or an event holds a token");
        }
    }

    #[tokio::test]
    async fn a_401_that_persists_after_the_refresh_answers_chatgpt_unavailable_with_the_grant_kept_and_leaks_no_byte_of_its_body() {
        let r = rig("plan-401-persists", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let body = json!({"error": {"code": "token_expired", "message": "MARK-401-BODY"}});
        r.script([ApiAnswer::Status(401, body.clone()), ApiAnswer::Status(401, body)]);
        let resp = r.post(&plan, &plan_req("gpt-5.5")).await;
        let headers = format!("{:?}", resp.headers());
        let (status, answer) = status_and_body(resp).await;
        assert_eq!((status, answer), (503, plan_body("chatgpt_unavailable", "Your ChatGPT plan is unavailable right now.")));
        assert_eq!((r.login.fake.refreshes().len(), r.responses().len(), r.login.broker.login_state()), (1, 2, LoginState::SignedIn), "one refresh, one retry, the grant kept");
        let events = serde_json::to_string(&r.store.events(&session).unwrap().into_iter().map(|e| e.body).collect::<Vec<_>>()).unwrap();
        assert!(!events.contains("MARK-401-BODY") && !headers.contains("MARK-401-BODY"));
        let c = &r.calls(&session, 1).await[0];
        assert_eq!((c.outcome, c.error.as_deref()), (ModelCallOutcome::GatewayError, Some("chatgpt_unavailable")));
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 200, "the grant still serves");
    }

    #[tokio::test]
    async fn usage_unavailable_inside_the_stream_is_unavailable_and_keeps_the_grant() {
        let r = rig("plan-stream-unavailable", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.script([ApiAnswer::Stream(vec![created(), delta("hel"), failed_upstream("subscription_sharing_usage_unavailable", "MARK-UPSTREAM-TEXT"), completed()])]);
        let resp = r.post(&plan, &plan_req("gpt-5.5")).await;
        assert_eq!(resp.status(), 200);
        let text = resp.text().await.unwrap();
        assert_eq!(text, sse_text(&[created(), delta("hel")]) + &fixed_failed("chatgpt_unavailable", "Your ChatGPT plan is unavailable right now."));
        let c = &r.calls(&session, 1).await[0];
        assert_eq!((c.status, c.outcome, c.error.as_deref()), (200, ModelCallOutcome::UpstreamError, Some("chatgpt_unavailable")));
        assert_eq!(r.failed(&session, 1).await, [LoginFailure::Unavailable], "an in-stream failure fails the turn at once");
        assert_eq!((r.login.broker.login_state(), r.login.fake.refreshes().len()), (LoginState::SignedIn, 0));
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 200);
    }

    #[tokio::test]
    async fn invalid_user_answers_chatgpt_unavailable_without_a_refresh_and_keeps_the_grant() {
        let r = rig("plan-invalid-user", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.script([ApiAnswer::Status(401, upstream_error("subscription_sharing_invalid_user"))]);
        let (status, answer) = status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await;
        assert_eq!((status, answer), (503, plan_body("chatgpt_unavailable", "Your ChatGPT plan is unavailable right now.")));
        assert_eq!((r.login.fake.refreshes().len(), r.responses().len(), r.login.broker.login_state()), (0, 1, LoginState::SignedIn));
        let c = &r.calls(&session, 1).await[0];
        assert_eq!((c.status, c.outcome, c.error.as_deref()), (401, ModelCallOutcome::UpstreamError, Some("chatgpt_unavailable")));
        assert_eq!(r.failed(&session, 0).await, [], "one transient answer does not fail the turn");
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 200);
    }

    #[tokio::test]
    async fn a_mid_stream_response_failed_is_recorded_as_a_usage_limit_and_replaced_by_the_fixed_event() {
        let r = rig("plan-stream-limit", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.script([ApiAnswer::Stream(vec![created(), delta("x"), failed_upstream(USAGE_LIMIT, "MARK-LIMIT-WORDS resets in 3 days"), delta("after")])]);
        let text = r.post(&plan, &plan_req("gpt-5.5")).await.text().await.unwrap();
        assert_eq!(text, sse_text(&[created(), delta("x")]) + &fixed_failed("chatgpt_usage_limit", "Your ChatGPT plan's usage limit is reached."));
        let c = &r.calls(&session, 1).await[0];
        assert_eq!((c.status, c.outcome, c.partial, c.error.as_deref()), (200, ModelCallOutcome::UpstreamError, true, Some("chatgpt_usage_limit")));
        assert_eq!(r.failed(&session, 1).await, [LoginFailure::RateLimited { until: None }]);
    }

    #[tokio::test]
    async fn unavailable_fails_the_turn_only_at_the_unavailable_fail_after_th_answer() {
        let r = rig("plan-fail-after", &["gpt-5.5"], true).await;
        assert_eq!(r.login.cfg.unavailable_fail_after, 4, "P0-A row 12");
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.script((0..5).map(|_| ApiAnswer::Status(503, upstream_error("server_is_overloaded"))));
        for n in 1..=5 {
            assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 503);
            let failed = r.failed(&session, if n >= 4 { 1 } else { 0 }).await;
            assert_eq!(failed, if n >= 4 { vec![LoginFailure::Unavailable] } else { vec![] }, "after answer {n}");
        }
        r.tokens.set_turn_active(&session, 2, true);
        r.script((0..3).map(|_| ApiAnswer::Status(503, upstream_error("server_is_overloaded"))));
        for _ in 0..3 {
            assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 503);
        }
        assert_eq!(r.failed(&session, 1).await, [LoginFailure::Unavailable], "a new turn counts from zero");
    }

    #[tokio::test]
    async fn rate_limited_carries_until_only_when_openai_sent_retry_after() {
        let r = rig("plan-until-sent", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.script([ApiAnswer::With(429, upstream_error(USAGE_LIMIT), vec![("retry-after", "120".into())])]);
        let resp = r.post(&plan, &plan_req("gpt-5.5")).await;
        assert_eq!((resp.status().as_u16(), resp.headers()["retry-after"].to_str().unwrap()), (429, "120"));
        let failed = r.failed(&session, 1).await;
        let [LoginFailure::RateLimited { until: Some(until) }] = &failed[..] else { panic!("{failed:?}") };
        assert!(until_in(until, 120), "{until}");

        let r = rig("plan-until-unsent", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.script([ApiAnswer::Status(429, upstream_error(USAGE_LIMIT))]);
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 429);
        assert_eq!(r.failed(&session, 1).await, [LoginFailure::RateLimited { until: None }], "never inferred");
    }

    #[tokio::test]
    async fn a_stream_without_a_terminal_event_is_truncated_and_fails_unavailable() {
        let r = rig("plan-truncated", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let whole = vec![created(), delta("all"), completed()];
        r.script([ApiAnswer::Stream(whole.clone())]);
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.text().await.unwrap(), sse_text(&whole), "a whole stream passes as sent");
        let cut = vec![created(), delta("half")];
        r.script([ApiAnswer::Stream(cut.clone())]);
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.text().await.unwrap(), sse_text(&cut), "the harness's stream ends as upstream's did");
        let calls = r.calls(&session, 2).await;
        assert_eq!((calls[0].outcome, calls[0].error.clone(), calls[0].tokens.as_ref().map(|t| t.output)), (ModelCallOutcome::Ok, None, Some(2)));
        assert_eq!((calls[1].status, calls[1].outcome, calls[1].partial, calls[1].error.as_deref()), (200, ModelCallOutcome::UpstreamError, true, Some("truncated")));
        assert_eq!(r.failed(&session, 1).await, [LoginFailure::Unavailable], "at once");
    }

    #[tokio::test]
    async fn unsupported_capability_records_error_param() {
        let r = rig("plan-unsupported-param", &["gpt-5.5"], true).await;
        let capability = |param: Value| ApiAnswer::Status(400, json!({"error": {"code": "subscription_sharing_unsupported_capability", "param": param, "message": "no"}}));
        for (param, recorded) in [(json!("reasoning.summary"), "reasoning.summary"), (json!("Not A Name!"), "subscription_sharing_unsupported_capability"), (Value::Null, "subscription_sharing_unsupported_capability")] {
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            r.script([capability(param)]);
            let (status, answer) = status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await;
            assert_eq!((status, answer["error"]["code"].clone()), (400, json!(format!("unsupported:{recorded}"))));
            assert_eq!(r.calls(&session, 1).await[0].error, Some(format!("unsupported:{recorded}")));
            assert_eq!(r.failed(&session, 1).await, [LoginFailure::UnsupportedRequest { param: recorded.into() }]);
        }
    }

    #[tokio::test]
    async fn each_broker_state_answers_its_status_and_code_with_no_token_or_upstream_body() {
        let r = rig("plan-broker-states", &["gpt-5.5"], true).await;
        let mut seen = vec![];
        async fn ask(r: &Rig, seen: &mut Vec<String>, want: (u16, &str, &str)) -> usize {
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            let before = r.responses().len();
            let resp = r.post(&plan, &plan_req("gpt-5.5")).await;
            seen.push(format!("{:?}", resp.headers()));
            let (status, answer) = status_and_body(resp).await;
            seen.push(answer.to_string());
            assert_eq!((status, answer), (want.0, plan_body(want.1, want.2)));
            let c = &r.calls(&session, 1).await[0];
            assert_eq!((c.outcome, c.error.as_deref()), (ModelCallOutcome::GatewayError, Some(want.1)));
            r.responses().len() - before
        }
        r.login.fake.pause();
        ask(&r, &mut seen, (503, "chatgpt_unavailable", "Your ChatGPT plan is unavailable right now.")).await;
        r.login.fake.resume().await;

        r.script([ApiAnswer::Status(401, upstream_error("token_expired"))]);
        r.login.fake.script(|s| s.refresh.push_back(RefreshAnswer::Status(400, json!({"error": "invalid_grant", "error_description": "MARK-REFRESH-BODY"}))));
        assert_eq!(ask(&r, &mut seen, (403, "chatgpt_expired", "Your ChatGPT sign-in has expired. Sign in again.")).await, 1, "the 401 that started the refresh");
        assert_eq!(r.login.broker.login_state(), LoginState::Expired);

        sign_in(&r.login).await;
        r.script([ApiAnswer::Status(403, upstream_error("subscription_sharing_user_not_eligible"))]);
        assert_eq!(r.post(&r.plan_token(&["gpt-5.5"]).1, &plan_req("gpt-5.5")).await.status(), 403);
        assert_eq!(ask(&r, &mut seen, (403, "chatgpt_not_eligible", "This ChatGPT account cannot use its plan here.")).await, 0, "nothing goes upstream");

        sign_out(&r.login).await;
        assert_eq!(ask(&r, &mut seen, (403, "chatgpt_signed_out", "You are signed out of your ChatGPT plan.")).await, 0);
        for t in r.login.fake.tokens() {
            assert!(seen.iter().all(|s| !s.contains(t.as_str())), "an answer holds a token");
        }
        assert!(seen.iter().all(|s| !s.contains("MARK-REFRESH-BODY") && !s.contains("upstream words")));
    }

    #[tokio::test]
    async fn no_answer_is_a_bare_401() {
        let r = rig("plan-no-401", &["gpt-5.5"], true).await;
        let answers = [
            vec![ApiAnswer::Stream(vec![created(), json!({"type": "response.failed", "response": {"status": "failed", "error": {"code": "invalid_token"}}})])],
            vec![ApiAnswer::Status(401, upstream_error("token_expired")), ApiAnswer::Status(401, upstream_error("token_expired"))],
            vec![ApiAnswer::Status(401, upstream_error("subscription_sharing_invalid_user"))],
            vec![ApiAnswer::Status(401, upstream_error("some_other_code"))],
            vec![ApiAnswer::Status(401, json!({"detail": "Unauthorized"})), ApiAnswer::Status(401, json!({"detail": "Unauthorized"}))],
            vec![ApiAnswer::Always(401, upstream_error("invalid_token")), ApiAnswer::Always(401, upstream_error("invalid_token"))],
        ];
        let mut statuses = vec![];
        for script in answers {
            let (_, plan) = r.plan_token(&["gpt-5.5"]);
            r.login.fake.script(|s| s.api.clear());
            r.script(script);
            let resp = r.post(&plan, &plan_req("gpt-5.5")).await;
            statuses.push(resp.status().as_u16());
            assert!(resp.text().await.unwrap().contains("alethio_plan"));
        }
        assert_eq!(statuses, [200, 503, 503, 403, 503, 503], "a refresh the backoff holds back leaves no token: 503, not 401");
        sign_out(&r.login).await;
        let (_, plan) = r.plan_token(&["gpt-5.5"]);
        assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 403);
    }

    #[tokio::test]
    async fn an_upstream_403_user_not_eligible_sets_the_broker_not_eligible_and_the_offers_follow() {
        let r = rig("plan-not-eligible", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let mut changes = r.login.broker.changes();
        changes.mark_unchanged();
        r.script([ApiAnswer::Status(403, upstream_error("subscription_sharing_user_not_eligible"))]);
        let (status, answer) = status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await;
        assert_eq!((status, answer), (403, plan_body("chatgpt_not_eligible", "This ChatGPT account cannot use its plan here.")));
        assert!(changes.has_changed().unwrap());
        assert_eq!((r.login.broker.login_state(), r.login.broker.models()), (LoginState::NotEligible, vec![]), "the offers read not_eligible with no models");
        let (_, listed) = status_and_body(r.get(Some(&plan), "/openai/v1/models").await).await;
        assert_eq!(listed["data"], json!([]));
        assert_eq!(status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await.0, 403);
        assert_eq!(r.responses().len(), 1, "the second call never went upstream");
        let calls = r.calls(&session, 2).await;
        assert_eq!(calls.iter().map(|c| (c.outcome, c.error.clone())).collect::<Vec<_>>(), [(ModelCallOutcome::UpstreamError, Some("chatgpt_not_eligible".into())), (ModelCallOutcome::GatewayError, Some("chatgpt_not_eligible".into()))]);
        assert_eq!(r.failed(&session, 1).await, [LoginFailure::NotEligible]);
        assert_eq!(r.login.fake.seen("/oauth/revoke").len(), 0, "the grant is kept to revoke at sign-out");
    }

    #[tokio::test]
    async fn an_upstream_403_route_not_supported_is_unsupported_with_that_code() {
        let r = rig("plan-route-unsupported", &["gpt-5.5"], true).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        r.script([ApiAnswer::Status(403, upstream_error("subscription_sharing_route_not_supported"))]);
        let (status, answer) = status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await;
        assert_eq!((status, answer), (400, plan_body("unsupported:subscription_sharing_route_not_supported", "Your ChatGPT plan does not support this request.")));
        assert_eq!(r.calls(&session, 1).await[0].status, 403);
        assert_eq!(r.failed(&session, 1).await, [LoginFailure::UnsupportedRequest { param: "subscription_sharing_route_not_supported".into() }]);
        assert_eq!(r.login.broker.login_state(), LoginState::SignedIn);
    }

    mod pause {
        use super::*;

        #[tokio::test]
        async fn a_usage_limit_429_pauses_plan_calls_without_an_upstream_request() {
            let r = rig("plan-pause", &["gpt-5.5"], true).await;
            assert_eq!((r.login.cfg.pause_after_usage_limit_s, r.login.cfg.pause_max_s), (300, 3600));
            r.script([usage_limit(None)]);
            assert_eq!(r.ask().await, (429, Some(300)), "the node's own pause, as the probe spacing");
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            for _ in 0..3 {
                let resp = r.post(&plan, &plan_req("gpt-5.5")).await;
                let retry: u64 = resp.headers()["retry-after"].to_str().unwrap().parse().unwrap();
                assert!((298..=300).contains(&retry), "{retry}");
                assert_eq!(status_and_body(resp).await, (429, plan_body("chatgpt_usage_limit", "Your ChatGPT plan's usage limit is reached.")));
            }
            assert_eq!(r.responses().len(), 1, "no paused call went upstream");
            let calls = r.calls(&session, 3).await;
            assert!(calls.iter().all(|c| (c.status, c.outcome, c.error.as_deref()) == (429, ModelCallOutcome::RejectedLimit, Some("chatgpt_usage_limit"))));
            assert_eq!(r.failed(&session, 1).await, [LoginFailure::RateLimited { until: None }], "no reset time is inferred");
        }

        #[tokio::test]
        async fn when_a_pause_ends_one_probe_goes_upstream_and_the_rest_get_the_pause() {
            let r = rig_with("plan-probe", |c| c.pause_after_usage_limit_s = 1).await;
            r.script([usage_limit(None)]);
            assert_eq!(r.ask().await, (429, Some(1)));
            sleep_ms(1100).await;
            let gate = hold(&r, 1);
            let (probe, during) = tokio::join!(r.ask(), async {
                until_upstream(&r, 2).await;
                let during = [r.ask().await, r.ask().await];
                assert_eq!(r.responses().len(), 2, "only the probe went upstream");
                gate.add_permits(1);
                during
            });
            assert_eq!((probe, during), ((200, None), [(429, Some(1)), (429, Some(1))]));
            let gate = hold(&r, 2);
            let (a, b) = tokio::join!(r.ask(), async {
                until_upstream(&r, 3).await;
                let b = r.ask();
                let release = async {
                    until_upstream(&r, 4).await;
                    gate.add_permits(2);
                };
                tokio::join!(b, release).0
            });
            assert_eq!((a, b), ((200, None), (200, None)), "a success ends the pause: calls go upstream side by side");
        }

        #[tokio::test]
        async fn a_probe_that_is_cancelled_aborted_truncated_or_answered_unavailable_releases_the_slot_and_the_next_call_probes() {
            let r = rig_with("plan-probe-ends", |c| {
                c.pause_after_usage_limit_s = 1;
                c.pause_max_s = 1;
            })
            .await;
            let paused = async |r: &Rig| {
                r.script([usage_limit(None)]);
                assert_eq!(r.ask().await.0, 429);
                sleep_ms(1100).await;
            };
            let next_probes = async |r: &Rig, why: &str| {
                let before = r.responses().len();
                assert_eq!(r.ask().await, (200, None), "{why}: the next call is the probe");
                assert_eq!(r.responses().len(), before + 1, "{why}");
            };

            paused(&r).await;
            r.script([ApiAnswer::Status(503, upstream_error("server_is_overloaded"))]);
            assert_eq!(r.ask().await.0, 503);
            next_probes(&r, "answered unavailable").await;

            paused(&r).await;
            r.script([ApiAnswer::Stream(vec![created(), delta("cut")])]);
            assert_eq!(r.post(&r.plan_token(&["gpt-5.5"]).1, &plan_req("gpt-5.5")).await.text().await.unwrap(), sse_text(&[created(), delta("cut")]));
            next_probes(&r, "truncated").await;

            paused(&r).await;
            r.script([ApiAnswer::Trickle]);
            let mut stream = r.post(&r.plan_token(&["gpt-5.5"]).1, &plan_req("gpt-5.5")).await.bytes_stream();
            assert!(stream.next().await.is_some_and(|c| c.is_ok()), "the probe streams");
            drop(stream);
            sleep_ms(200).await;
            next_probes(&r, "aborted by the harness").await;

            paused(&r).await;
            r.script([ApiAnswer::Trickle]);
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            let mut stream = r.post(&plan, &plan_req("gpt-5.5")).await.bytes_stream();
            assert!(stream.next().await.is_some_and(|c| c.is_ok()));
            assert_eq!(r.gateway.drain(&session, Duration::ZERO).await.cut, 1, "the session's cancel cuts the probe");
            next_probes(&r, "cancelled").await;
        }

        #[tokio::test]
        async fn consecutive_usage_limits_without_retry_after_double_the_pause_and_a_success_resets_it() {
            let r = rig_with("plan-doubling", |c| {
                c.pause_after_usage_limit_s = 1;
                c.pause_max_s = 2;
            })
            .await;
            r.script([usage_limit(None)]);
            assert_eq!((r.ask().await, r.ask().await), ((429, Some(1)), (429, Some(1))));
            sleep_ms(1100).await;
            r.script([usage_limit(None)]);
            assert_eq!((r.ask().await, r.ask().await), ((429, Some(2)), (429, Some(2))), "doubled");
            sleep_ms(2100).await;
            r.script([usage_limit(None)]);
            assert_eq!(r.ask().await, (429, Some(2)), "capped at pause_max_s");
            sleep_ms(2100).await;
            assert_eq!(r.ask().await, (200, None), "the probe succeeds");
            r.script([usage_limit(None)]);
            assert_eq!(r.ask().await, (429, Some(1)), "a success reset the doubling");
            assert_eq!(r.responses().len(), 5);
        }

        #[tokio::test]
        async fn a_retry_after_is_honoured_as_sent_never_doubled_or_capped() {
            let r = rig_with("plan-retry-after", |c| {
                c.pause_after_usage_limit_s = 1;
                c.pause_max_s = 1;
            })
            .await;
            r.script([usage_limit(Some("0"))]);
            assert_eq!(r.ask().await, (429, Some(1)), "at least 1 s");
            sleep_ms(1100).await;
            r.script([usage_limit(Some("2"))]);
            assert_eq!((r.ask().await, r.ask().await), ((429, Some(2)), (429, Some(2))), "over pause_max_s, as sent");
            sleep_ms(2100).await;
            r.script([usage_limit(Some("2"))]);
            assert_eq!(r.ask().await, (429, Some(2)), "not doubled");
            sleep_ms(2100).await;
            r.script([usage_limit(Some("7200"))]);
            assert_eq!(r.ask().await, (429, Some(7200)), "not capped");
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            assert_eq!(r.post(&plan, &plan_req("gpt-5.5")).await.status(), 429);
            let failed = r.failed(&session, 1).await;
            let [LoginFailure::RateLimited { until: Some(until) }] = &failed[..] else { panic!("{failed:?}") };
            assert!(until_in(until, 7200), "a paused call carries the time OpenAI sent: {until}");
            assert_eq!(r.responses().len(), 4);
        }

        #[tokio::test]
        async fn sign_out_expiry_and_a_new_grant_clear_the_pause_and_its_probe_slot() {
            let r = rig_with("plan-pause-cleared", |c| c.refresh_backoff = alethio_node::gateway::plan::RefreshBackoff { first_s: 0, max_s: 0 }).await;
            r.script([usage_limit(None)]);
            assert_eq!(r.ask().await, (429, Some(300)));
            assert_eq!(r.ask().await.0, 429, "paused");
            sign_out(&r.login).await;
            r.login.fake.script(|s| s.expires_in = 2);
            sign_in(&r.login).await;
            assert_eq!(r.ask().await, (200, None), "signed out and in: the new grant starts unpaused");

            r.script([usage_limit(None)]);
            assert_eq!(r.ask().await.0, 429);
            sleep_ms(2100).await;
            r.login.fake.script(|s| {
                s.expires_in = 3600;
                s.refresh.push_back(RefreshAnswer::Status(400, json!({"error": "invalid_grant"})));
            });
            assert_eq!(r.login.broker.check().await, LoginState::Expired);
            sign_in(&r.login).await;
            let before = r.responses().len();
            assert_eq!(r.ask().await, (200, None), "expired and signed in again: unpaused");
            assert_eq!(r.responses().len(), before + 1);

            let r = rig_with("plan-probe-cleared", |c| c.pause_after_usage_limit_s = 1).await;
            r.script([usage_limit(None)]);
            assert_eq!(r.ask().await.0, 429);
            sleep_ms(1100).await;
            let gate = hold(&r, 1);
            let (probe, ()) = tokio::join!(r.ask(), async {
                until_upstream(&r, 2).await;
                assert_eq!(r.ask().await.0, 429, "the probe holds the slot");
                sign_out(&r.login).await;
            });
            assert_eq!(probe.0, 403, "sign-out cut the probe");
            gate.add_permits(1);
            sign_in(&r.login).await;
            let gate = hold(&r, 2);
            let (a, b) = tokio::join!(r.ask(), async {
                until_upstream(&r, 3).await;
                let b = r.ask();
                let release = async {
                    until_upstream(&r, 4).await;
                    gate.add_permits(2);
                };
                tokio::join!(b, release).0
            });
            assert_eq!((a, b), ((200, None), (200, None)), "no probe slot is left: calls go upstream side by side");
        }

        #[tokio::test]
        async fn sign_out_cuts_an_in_flight_stream_and_no_new_upstream_request_starts() {
            let r = rig("plan-sign-out-cut", &["gpt-5.5"], true).await;
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            r.script([ApiAnswer::Trickle]);
            let mut stream = r.post(&plan, &plan_req("gpt-5.5")).await.bytes_stream();
            assert!(stream.next().await.is_some_and(|c| c.is_ok()), "the stream flows");
            sign_out(&r.login).await;
            let ended = tokio::time::timeout(Duration::from_secs(2), async { while let Some(Ok(_)) = stream.next().await {} }).await;
            assert!(ended.is_ok(), "the stream was cut");
            let (status, body) = status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await;
            assert_eq!((status, body), (403, plan_body("chatgpt_signed_out", "You are signed out of your ChatGPT plan.")));
            assert_eq!(r.responses().len(), 1, "no new upstream request");
            let calls = r.calls(&session, 2).await;
            assert_eq!((calls[0].partial, calls[1].error.as_deref()), (true, Some("chatgpt_signed_out")));
        }

        #[tokio::test]
        async fn a_send_racing_sign_outs_flip_in_a_forced_interleaving_is_either_aborted_or_never_sent() {
            let r = rig("plan-sign-out-race", &["gpt-5.5"], true).await;
            let (session, plan) = r.plan_token(&["gpt-5.5"]);
            let gate = hold(&r, 1);
            let req = plan_req("gpt-5.5");
            let (sent, ()) = tokio::join!(r.post(&plan, &req), async {
                until_upstream(&r, 1).await;
                sign_out(&r.login).await;
            });
            assert_eq!(status_and_body(sent).await, (403, plan_body("chatgpt_signed_out", "You are signed out of your ChatGPT plan.")), "sent before the flip: aborted at the cut");
            gate.add_permits(1);

            sign_in(&r.login).await;
            let before = r.responses().len();
            let ticket = r.login.broker.begin_sign_out(SignOutOpts::default(), &r.login.logins.launch_gate().await).await.expect("the flip");
            let (status, _) = status_and_body(r.post(&plan, &plan_req("gpt-5.5")).await).await;
            assert_eq!((status, r.responses().len()), (403, before), "after the flip: never sent");
            assert!(r.login.broker.finish_sign_out(ticket).await.is_ok());
            let calls = r.calls(&session, 2).await;
            assert_eq!(calls.iter().map(|c| (c.outcome, c.error.as_deref())).collect::<Vec<_>>(), [(ModelCallOutcome::GatewayError, Some("chatgpt_signed_out")); 2]);
        }
    }
}

/// Holds the next `n` upstream answers until the returned gate gets permits.
fn hold(r: &Rig, n: usize) -> Arc<tokio::sync::Semaphore> {
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    r.script((0..n).map(|_| ApiAnswer::Hold(gate.clone())));
    gate
}

async fn until_upstream(r: &Rig, n: usize) {
    for _ in 0..250 {
        if r.responses().len() >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("fewer than {n} upstream requests");
}

mod caps {
    use super::*;

    #[tokio::test]
    async fn only_upstream_calls_count_toward_the_turn_cap_and_the_hourly_window() {
        let req = plan_req("gpt-5.5");
        let r = rig_with("plan-caps-count", |c| {
            c.caps.max_calls_per_turn = 2;
            c.caps.max_calls_per_hour_node = 3;
            c.caps.max_inflight_per_session = 1;
            c.inflight_wait_s = 1;
        })
        .await;
        let (a, plan_a) = r.plan_token(&["gpt-5.5"]);
        r.tokens.set_turn_active(&a, 1, false);
        assert_eq!(r.post(&plan_a, &req).await.status(), 403, "outside the turn");
        r.tokens.set_turn_active(&a, 1, true);
        let gate = hold(&r, 1);
        let (held, busy) = tokio::join!(r.post(&plan_a, &req), async {
            until_upstream(&r, 1).await;
            let busy = r.post(&plan_a, &req).await.status().as_u16();
            gate.add_permits(1);
            busy
        });
        assert_eq!((held.status().as_u16(), busy), (200, 429));
        assert_eq!(r.post(&plan_a, &req).await.status(), 200, "the turn's second upstream call");
        let (status, body) = status_and_body(r.post(&plan_a, &req).await).await;
        assert_eq!((status, body["error"]["code"].clone()), (429, json!("plan_turn_cap")));

        let (b, plan_b) = r.plan_token(&["gpt-5.5"]);
        assert_eq!(r.post(&plan_b, &req).await.status(), 200, "the hour's third upstream call: the turn cap's answer did not count");
        let (status, body) = status_and_body(r.post(&plan_b, &req).await).await;
        assert_eq!((status, body["error"]["code"].clone()), (429, json!("plan_hourly_cap")));
        assert_eq!(r.responses().len(), 3);
        let outcomes = |calls: Vec<ModelCall>| calls.into_iter().map(|c| (c.outcome, c.error)).collect::<Vec<_>>();
        let limit = |code: &str| (ModelCallOutcome::RejectedLimit, Some(code.to_string()));
        assert_eq!(outcomes(r.calls(&a, 5).await), [limit("plan_outside_turn"), limit("plan_busy"), (ModelCallOutcome::Ok, None), (ModelCallOutcome::Ok, None), limit("plan_turn_cap")]);
        assert_eq!(outcomes(r.calls(&b, 2).await), [(ModelCallOutcome::Ok, None), limit("plan_hourly_cap")]);
    }

    #[tokio::test]
    async fn the_per_turn_cap_fails_the_turn_and_not_the_session() {
        let req = plan_req("gpt-5.5");
        let r = rig_with("plan-turn-cap", |c| c.caps.max_calls_per_turn = 2).await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        for _ in 0..2 {
            assert_eq!(r.post(&plan, &req).await.status(), 200);
        }
        for _ in 0..2 {
            let (status, body) = status_and_body(r.post(&plan, &req).await).await;
            assert_eq!((status, body), (429, plan_body("plan_turn_cap", "This turn reached its cap on plan calls.")));
        }
        assert_eq!(r.failed(&session, 1).await, [LoginFailure::CallCap { scope: CapScope::Turn, until: None }], "once");
        assert!(matches!(r.tokens.lookup(&plan), Some(TokenState::Live(_))), "the session keeps its token");
        r.tokens.set_turn_active(&session, 2, true);
        assert_eq!(r.post(&plan, &req).await.status(), 200, "the next turn calls again");
        assert_eq!(r.responses().len(), 3);
    }

    #[tokio::test]
    async fn the_in_flight_cap_queues_then_answers_plan_busy() {
        let req = plan_req("gpt-5.5");
        let r = rig_with("plan-inflight", |c| c.inflight_wait_s = 2).await;
        assert_eq!(r.login.cfg.caps.max_inflight_per_session, 2, "P0-A row 18");
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let gate = hold(&r, 2);
        let (first, second, queued) = tokio::join!(r.post(&plan, &req), r.post(&plan, &req), async {
            until_upstream(&r, 2).await;
            let third = r.post(&plan, &req);
            let release = async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                assert_eq!(r.responses().len(), 2, "the third call waits for a slot");
                gate.add_permits(1);
            };
            let (third, ()) = tokio::join!(third, release);
            gate.add_permits(1);
            third.status().as_u16()
        });
        assert_eq!((first.status().as_u16(), second.status().as_u16(), queued), (200, 200, 200));
        assert_eq!(r.responses().len(), 3);

        let gate = hold(&r, 2);
        let (_, _, busy) = tokio::join!(r.post(&plan, &req), r.post(&plan, &req), async {
            until_upstream(&r, 5).await;
            let asked = std::time::Instant::now();
            let busy = status_and_body(r.post(&plan, &req).await).await;
            let waited = asked.elapsed();
            gate.add_permits(2);
            assert!(waited >= Duration::from_secs(2) && waited < Duration::from_secs(3), "{waited:?}");
            busy
        });
        assert_eq!(busy, (429, plan_body("plan_busy", "Too many plan calls are in flight in this session.")));
        assert_eq!(r.responses().len(), 5);
        assert_eq!(r.failed(&session, 0).await, []);
    }

    #[tokio::test]
    async fn the_hourly_cap_answers_retry_after() {
        let req = plan_req("gpt-5.5");
        let r = rig_with("plan-hourly", |c| c.caps.max_calls_per_hour_node = 2).await;
        for _ in 0..2 {
            assert_eq!(r.post(&r.plan_token(&["gpt-5.5"]).1, &req).await.status(), 200);
        }
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let resp = r.post(&plan, &req).await;
        let retry: u64 = resp.headers()["retry-after"].to_str().unwrap().parse().unwrap();
        assert!((3590..=3600).contains(&retry), "the window's next free slot: {retry}");
        assert_eq!(status_and_body(resp).await, (429, plan_body("plan_hourly_cap", "This node reached its hourly cap on plan calls.")));
        let failed = r.failed(&session, 1).await;
        let [LoginFailure::CallCap { scope: CapScope::Hour, until: Some(until) }] = &failed[..] else { panic!("{failed:?}") };
        assert!(until_in(until, 3600), "{until}");
        assert_eq!(r.responses().len(), 2);
    }
}

mod turn {
    use super::*;

    #[tokio::test]
    async fn a_plan_token_outside_a_turn_is_plan_outside_turn() {
        let req = plan_req("gpt-5.5");
        let r = rig("plan-outside-turn", &["gpt-5.5"], true).await;
        let session = new_session();
        let token = r.tokens.mint(Grant { session: session.clone(), harness: HarnessId::parse(CODEX).unwrap(), route: TokenRoute::Plan, models: vec!["gpt-5.5".into()] }).expose().to_string();
        let outside = (403, plan_body("plan_outside_turn", "Your ChatGPT plan answers only during a turn."));
        assert_eq!(status_and_body(r.post(&token, &req).await).await, outside, "before the first turn");
        r.tokens.set_turn_active(&session, 1, true);
        assert_eq!(r.post(&token, &req).await.status(), 200);
        r.tokens.set_turn_active(&session, 1, false);
        assert_eq!(status_and_body(r.post(&token, &req).await).await, outside, "after the turn ended");
        assert_eq!(r.responses().len(), 1);
        let calls = r.calls(&session, 3).await;
        assert_eq!(calls.iter().map(|c| (c.status, c.outcome)).collect::<Vec<_>>(), [(403, ModelCallOutcome::RejectedLimit), (200, ModelCallOutcome::Ok), (403, ModelCallOutcome::RejectedLimit)]);
    }

    #[tokio::test]
    async fn plan_busy_and_plan_outside_turn_fail_no_turn() {
        let req = plan_req("gpt-5.5");
        let r = rig_with("plan-no-fail", |c| {
            c.caps.max_inflight_per_session = 1;
            c.inflight_wait_s = 1;
        })
        .await;
        let (session, plan) = r.plan_token(&["gpt-5.5"]);
        let gate = hold(&r, 1);
        let (held, busy) = tokio::join!(r.post(&plan, &req), async {
            until_upstream(&r, 1).await;
            let busy = r.post(&plan, &req).await.status().as_u16();
            gate.add_permits(1);
            busy
        });
        assert_eq!((held.status().as_u16(), busy), (200, 429));
        r.tokens.set_turn_active(&session, 1, false);
        assert_eq!(r.post(&plan, &req).await.status(), 403);
        assert_eq!(r.calls(&session, 3).await.iter().map(|c| c.error.clone()).collect::<Vec<_>>(), [Some("plan_busy".to_string()), None, Some("plan_outside_turn".into())]);
        assert_eq!(r.failed(&session, 0).await, []);
    }
}

/// A 429 usage limit, with OpenAI's `Retry-After` when given.
fn usage_limit(retry_after: Option<&str>) -> ApiAnswer {
    match retry_after {
        Some(s) => ApiAnswer::With(429, upstream_error(USAGE_LIMIT), vec![("retry-after", s.into())]),
        None => ApiAnswer::Status(429, upstream_error(USAGE_LIMIT)),
    }
}

impl Rig {
    /// One plan call in a new session: its status and the `Retry-After` it got.
    async fn ask(&self) -> (u16, Option<u64>) {
        let resp = self.post(&self.plan_token(&["gpt-5.5"]).1, &plan_req("gpt-5.5")).await;
        (resp.status().as_u16(), resp.headers().get("retry-after").map(|v| v.to_str().unwrap().parse().unwrap()))
    }
}

async fn sleep_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}
