//! The Alethio wire protocol. Source of truth for `@alethio/protocol`, whose types are
//! generated from here by `scripts/protocol-gen.sh`.

pub mod agents;
pub mod api;
pub mod corpus;
pub mod event;
pub mod frames;
pub mod ids;
pub mod parse;
pub mod registry;

pub use agents::*;
pub use api::*;
pub use event::*;
pub use frames::*;
pub use ids::*;
pub use registry::*;
pub use parse::{ParseError, ParseErrorCode, parse_cp_to_node, parse_event, parse_json, parse_node_to_cp};
