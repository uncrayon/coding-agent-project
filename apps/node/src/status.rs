//! `serve --status-lines` (§1.6): one `STATUS <json NodeStatusLine>` line on stdout per change,
//! for the desktop shell. Off unless enabled; when on, nothing else is written to stdout.

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};

use alethio_protocol::{LinkState, NodeId, NodeStatusLine};

static ON: AtomicBool = AtomicBool::new(false);

pub fn enable() {
    ON.store(true, Ordering::Relaxed);
}

pub fn emit(line: &NodeStatusLine) {
    if !ON.load(Ordering::Relaxed) {
        return;
    }
    let text = serde_json::to_string(line).expect("status lines serialize");
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "STATUS {text}");
    let _ = out.flush();
}

pub fn link(state: LinkState, node: &NodeId) {
    emit(&NodeStatusLine::Link { state, node: node.clone() });
}
