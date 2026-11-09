//! The desktop shapes are read only by Rust (the shell parses the node's STATUS lines and its
//! own run/state.json), so they are checked here instead of in the Rust-and-TS corpus.

use alethio_protocol::*;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

const NODE: &str = "node:01JC2G7Q8M3X9K4T5V6W7Y8Z9B";

fn harness() -> Value {
    json!({ "id": "codex", "version": "0.165.0", "adapter_version": "0.14.0", "models": ["deepseek-flash"], "efforts": [],
            "state": "broken", "detail": null, "approval_model": "per_tool", "auth": "gateway_api_key",
            "probe": { "attempt": 8, "next_at": null, "last_error": "gave up after 8 attempts: exited 1" } })
}

fn ok<T: DeserializeOwned + serde::Serialize>(v: Value) {
    let parsed: T = serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{v} should parse: {e}"));
    assert_eq!(serde_json::to_value(&parsed).unwrap(), v, "round trip");
}

fn bad<T: DeserializeOwned + std::fmt::Debug>(v: Value) {
    assert!(serde_json::from_value::<T>(v.clone()).is_err(), "{v} should be refused");
}

#[test]
fn status_lines() {
    ok::<NodeStatusLine>(json!({ "t": "link", "state": "connected", "node": NODE }));
    ok::<NodeStatusLine>(json!({ "t": "harnesses", "harnesses": [harness()] }));
    ok::<NodeStatusLine>(json!({ "t": "peer", "verified": false, "detail": "EPERM" }));
    bad::<NodeStatusLine>(json!({ "t": "link", "state": "connected" }));
    bad::<NodeStatusLine>(json!({ "t": "link", "state": "up", "node": NODE }));
}

#[test]
fn phone_pairing_variants() {
    ok::<PhonePairing>(json!({ "t": "not_started" }));
    ok::<PhonePairing>(json!({ "t": "pairing", "code": "1234-567890-123456", "url": "http://192.0.2.2:8860/#pair=1234567890123456", "qr_svg": "<svg/>", "expires_at": "2026-11-06T09:00:00Z" }));
    ok::<PhonePairing>(json!({ "t": "no_network", "reason": "no LAN address" }));
    ok::<PhonePairing>(json!({ "t": "expired" }));
    ok::<PhonePairing>(json!({ "t": "paired" }));
    ok::<PhonePairing>(json!({ "t": "locked" }));
    bad::<PhonePairing>(json!({ "t": "pairing", "code": "1", "url": "u", "expires_at": "2026-11-06T09:00:00Z" }));
}

#[test]
fn claude_and_sdk() {
    ok::<ClaudeCli>(json!({ "t": "found", "path": "/usr/bin/claude", "version": "2.1.318", "sdk": { "t": "ready" } }));
    ok::<ClaudeCli>(json!({ "t": "unsupported", "path": "/usr/bin/claude", "version": "1.0.0", "floor": "2.1.316", "ceiling": "3.0.0" }));
    ok::<ClaudeCli>(json!({ "t": "missing", "searched": ["/usr/bin/claude"], "install": "npm install -g @anthropic-ai/claude-code" }));
    bad::<ClaudeCli>(json!({ "t": "unsupported", "path": "/usr/bin/claude", "version": "1.0.0", "ceiling": "3.0.0" }));
    bad::<SdkState>(json!({ "t": "failed" }));
    ok::<SdkState>(json!({ "t": "failed", "reason": "integrity mismatch" }));
}

#[test]
fn run_state_has_no_room_for_a_code() {
    let state = json!({ "pid": 1, "port": 8860, "lan": { "enabled": false, "address": null, "host": null, "url": null },
        "sidecars": [{ "name": "workerd", "state": { "t": "healthy" }, "pid": 2, "restarts": 0, "last_exit": null }],
        "node": { "state": "connected", "node": NODE }, "harnesses": [harness()], "phone": "locked",
        "claude": { "t": "missing", "searched": [], "install": "x" },
        "credential": { "t": "full", "device": "device:01JC2G7Q8M3X9K4T5V6W7Y8Z9D", "store": "secret_service", "approvals": "phone_only" } });
    ok::<RunState>(state.clone());
    let mut without = state.clone();
    without.as_object_mut().unwrap().remove("credential");
    bad::<RunState>(without);
    let mut with_code = state.clone();
    with_code["phone"] = json!({ "code": "1234-567890-123456" });
    bad::<RunState>(with_code);
    let mut extra = state;
    extra["code"] = json!("1234-567890-123456");
    bad::<RunState>(extra);
}

#[test]
fn provider_key_request_hides_the_key() {
    let r: SetProviderKeyRequest = serde_json::from_value(json!({ "provider": "deepseek", "key": "sk-secret" })).unwrap();
    assert!(!format!("{r:?}").contains("sk-secret"));
    bad::<SetProviderKeyRequest>(json!({ "provider": { "id": "deepseek" }, "key": "k" }));
}

#[test]
fn claim_code_request_hides_the_code() {
    let r: ClaimCodeRequest = serde_json::from_value(json!({ "code": "0421-123456789012" })).unwrap();
    assert!(!format!("{r:?}").contains("123456789012"));
}
