//! The variant registry the fixture corpus is checked against, and one parse entry point per
//! variant family. `parse.ts` has the same registry.

use serde::Serialize;
use serde_json::Value;

use crate::api::*;
use crate::event::{Event, EventBody};
use crate::frames::*;
use crate::parse::*;

macro_rules! api_bodies {
    ($($name:literal => $ty:ty),* $(,)?) => {
        pub const API_BODIES: &[&str] = &[$($name),*];

        fn parse_api(name: &str, text: &str) -> Result<Value, ParseError> {
            match name {
                $($name => to_value(&parse_json::<$ty>(text)?),)*
                _ => panic!("unknown api body {name}"),
            }
        }
    };
}

api_bodies! {
    "pair_claim_request" => PairClaimRequest,
    "pair_claim_response" => PairClaimResponse,
    "pair_codes_request" => PairCodesRequest,
    "pair_codes_response" => PairCodesResponse,
    "me_response" => MeResponse,
    "node_list" => Vec<NodeSummary>,
    "session_list" => Vec<SessionSummary>,
    "create_session_request" => CreateSessionRequest,
    "create_session_response" => CreateSessionResponse,
    "events_page" => EventsPage,
    "seq_response" => SeqResponse,
    "stream_frame" => StreamFrame,
    "decide_request" => DecideRequest,
    "cancel_session_request" => CancelSessionRequest,
    "api_error" => ApiError,
    "registry_item" => crate::registry::RegistryItem,
    "registry_snapshot" => crate::registry::RegistrySnapshot,
    "registry_write_response" => crate::registry::RegistryWriteResponse,
}

const NODE_TO_CP: &[&str] = &["hello", "events", "job_ack", "coord"];
const CP_TO_NODE: &[&str] = &["welcome", "ack", "reject", "job.start_session", "job.approval_decision", "job.cancel", "job.prompt", "job.close", "coord_reply"];

pub fn variants() -> Vec<String> {
    let mut out = Vec::new();
    out.extend(EventBody::TYPE_NAMES.iter().map(|t| format!("event.{t}")));
    out.extend(NODE_TO_CP.iter().map(|t| format!("node_to_cp.{t}")));
    out.extend(CP_TO_NODE.iter().map(|t| format!("cp_to_node.{t}")));
    out.extend(API_BODIES.iter().map(|t| format!("api.{t}")));
    out
}

fn to_value<T: Serialize>(v: &T) -> Result<Value, ParseError> {
    Ok(serde_json::to_value(v).expect("protocol types serialize"))
}

fn tag(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// Parses `text` with the parser for `variant`'s family. Returns the variant the input
/// turned out to be and the parsed value re-serialized.
pub fn parse_as(variant: &str, text: &str) -> Result<(String, Value), ParseError> {
    let family = variant.split('.').next().unwrap_or_default();
    match family {
        "event" => {
            let e: Event = parse_event(text)?;
            Ok((format!("event.{}", e.body.type_name()), to_value(&e)?))
        }
        "node_to_cp" => {
            let v = to_value(&parse_node_to_cp(text)?)?;
            Ok((format!("node_to_cp.{}", tag(&v, "t")), v))
        }
        "cp_to_node" => {
            let f = parse_cp_to_node(text)?;
            let v = to_value(&f)?;
            let name = match &f {
                CpToNode::Job { .. } => format!("job.{}", tag(&v["body"], "kind")),
                _ => tag(&v, "t"),
            };
            Ok((format!("cp_to_node.{name}"), v))
        }
        "api" => {
            let name = &variant["api.".len()..];
            Ok((variant.to_owned(), parse_api(name, text)?))
        }
        _ => panic!("unknown variant family {variant}"),
    }
}
