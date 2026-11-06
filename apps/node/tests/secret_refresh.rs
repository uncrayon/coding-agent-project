//! Carry-over (g): a secret set with `alethio-node secrets set` while the node runs is redacted by
//! exact value within 2 s, without a restart.

mod common;

use std::io::Write as _;
use std::sync::Arc;
use std::time::Duration;

use alethio_node::outbox::{Draft, Store};
use alethio_protocol::*;
use common::temp_dir;

#[tokio::test(flavor = "multi_thread")]
async fn a_secret_set_after_serve_starts_is_redacted_by_exact_value_within_2_s() {
    let dir = temp_dir("secret-refresh");
    let db = dir.join("node.sqlite");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&db, node.clone()).unwrap());
    alethio_node::secrets::watch(&db, store.redactor.clone(), Duration::from_millis(500));
    tokio::time::sleep(Duration::from_millis(200)).await;
    let value = format!("late-value-{}", ulid::Ulid::generate().to_string().to_lowercase());
    let mut set = std::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"))
        .args(["secrets", "set", "mcp/tickets/TICKETS_TOKEN", "--stdin", "--data", &dir.display().to_string()])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    set.stdin.take().unwrap().write_all(value.as_bytes()).unwrap();
    assert!(set.wait().unwrap().success());
    tokio::time::sleep(Duration::from_secs(2)).await;
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let body = EventBody::Error(ErrorPayload { location: "test".into(), message: format!("the tool printed {value}"), raw: None });
    store.append(&session, vec![Draft { eid: store.mint_eid(), actor: Actor::Node { node }, causation_id: None, body }]).unwrap();
    let EventBody::Error(e) = &store.events(&session).unwrap()[0].body else { panic!("not an error event") };
    assert_eq!(e.message, format!("the tool printed {}", alethio_node::redact::SECRET), "scrubbed by exact value");
    let raw: Vec<u8> = ["node.sqlite", "node.sqlite-wal"].iter().flat_map(|f| std::fs::read(dir.join(f)).unwrap_or_default()).collect();
    let in_events = raw.windows(b"the tool printed late-value".len()).any(|w| w == b"the tool printed late-value");
    assert!(!in_events, "no stored event holds the value");
}
