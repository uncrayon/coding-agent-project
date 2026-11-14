//! What the shell knows about the stack, and `run/state.json`, its copy for the smoke test and
//! for support. The file is a `RunState`, whose `phone` is a `PhoneState`: a pairing code has
//! no field to go in.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use alethio_protocol::{ClaudeCli, CredentialView, HarnessInfo, LanView, LinkState, LoginView, NodeLinkView, NodeStatusLine, PhoneState, RunState, SidecarName, SidecarView};

use crate::supervisor::Sink;

#[derive(Clone, Debug, PartialEq)]
pub struct Peer {
    pub verified: bool,
    pub detail: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Snapshot {
    pub port: u16,
    pub lan: LanView,
    pub sidecars: BTreeMap<SidecarName, SidecarView>,
    pub node: NodeLinkView,
    pub harnesses: Vec<HarnessInfo>,
    pub peer: Option<Peer>,
    pub phone: PhoneState,
    pub claude: ClaudeCli,
    pub credential: CredentialView,
    /// The node's login states as of the last refresh. Not part of `RunState`: the file carries no
    /// login, and no sign-in URL.
    pub logins: Vec<LoginView>,
}

pub struct Status {
    file: PathBuf,
    snap: Mutex<Snapshot>,
}

impl Status {
    pub fn new(file: PathBuf, port: u16, claude: ClaudeCli) -> Self {
        Status {
            file,
            snap: Mutex::new(Snapshot {
                port,
                lan: LanView::default(),
                sidecars: BTreeMap::new(),
                node: NodeLinkView { state: LinkState::Connecting, node: None },
                harnesses: vec![],
                peer: None,
                phone: PhoneState::Unpaired,
                claude,
                credential: CredentialView::Checking,
                logins: vec![],
            }),
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        self.snap.lock().unwrap().clone()
    }

    /// Changes the snapshot and rewrites `state.json` when it changed.
    pub fn update(&self, f: impl FnOnce(&mut Snapshot)) {
        let mut s = self.snap.lock().unwrap();
        let before = run_state(&s);
        f(&mut s);
        let after = run_state(&s);
        if after != before
            && let Err(e) = crate::dirs::write_atomic(&self.file, &serde_json::to_vec_pretty(&after).expect("RunState serializes")) {
                eprintln!("desktop: writing {}: {e}", self.file.display());
            }
    }

    pub fn write_now(&self) {
        let s = self.snap.lock().unwrap();
        let _ = crate::dirs::write_atomic(&self.file, &serde_json::to_vec_pretty(&run_state(&s)).expect("RunState serializes"));
    }
}

pub fn run_state(s: &Snapshot) -> RunState {
    RunState {
        pid: std::process::id(),
        port: s.port,
        lan: s.lan.clone(),
        sidecars: s.sidecars.values().cloned().collect(),
        node: s.node.clone(),
        harnesses: s.harnesses.clone(),
        phone: s.phone,
        claude: s.claude.clone(),
        credential: s.credential.clone(),
    }
}

/// A `STATUS <json>` line from `serve --status-lines`; anything else is not a status line.
pub fn parse_status_line(line: &str) -> Option<NodeStatusLine> {
    serde_json::from_str(line.strip_prefix("STATUS ")?).ok()
}

impl Sink for Status {
    fn publish(&self, view: SidecarView) {
        self.update(|s| {
            if view.name == SidecarName::Node && view.pid.is_none() {
                s.node.state = LinkState::Closed;
            }
            s.sidecars.insert(view.name, view);
        });
    }

    fn stdout_line(&self, name: SidecarName, line: &str) {
        if name != SidecarName::Node {
            return;
        }
        let Some(l) = parse_status_line(line) else { return };
        self.update(|s| match l {
            NodeStatusLine::Link { state, node } => s.node = NodeLinkView { state, node: Some(node) },
            NodeStatusLine::Harnesses { harnesses } => s.harnesses = harnesses,
            NodeStatusLine::Peer { verified, detail } => s.peer = Some(Peer { verified, detail }),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_lines_parse_and_other_lines_do_not() {
        assert!(matches!(parse_status_line(r#"STATUS {"t":"peer","verified":true,"detail":null}"#), Some(NodeStatusLine::Peer { verified: true, .. })));
        assert!(parse_status_line(r#"{"t":"peer","verified":true,"detail":null}"#).is_none());
        assert!(parse_status_line("STATUS not json").is_none());
    }
}
