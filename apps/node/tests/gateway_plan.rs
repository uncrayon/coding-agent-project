//! The gateway's plan route, shaping (M5.2 §1.8, unit B2a): `plan::shape`, the plan routes and
//! the models endpoint, and the header allowlists, against the in-process fake OpenAI.
#![cfg(feature = "test-fake-upstream")]

use alethio_node::gateway::plan::{PlanConfig, PlanRefusal, PlanRules, Shaped, UnlistedFields, WebSearch, shape};
use serde_json::{Value, json};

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
