//! The workspace provider registry (docs/M4-PLAN.md §1.12). U0 fixes the signatures; N1 moves
//! `git-worktree` behind them and the other providers fill them in.

use std::collections::BTreeMap;
use std::sync::Arc;

use alethio_protocol::*;

use super::{Prepared, TurnEnd};
use crate::outbox::Store;
use crate::process::LaunchSpec;

#[derive(Debug, PartialEq)]
pub enum WsError {
    Unimplemented,
    UnknownProvider(String),
    Failed(String),
}

impl std::fmt::Display for WsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unimplemented => f.write_str("not implemented"),
            Self::UnknownProvider(p) => write!(f, "workspace provider {p} is not available on this node"),
            Self::Failed(e) => f.write_str(e),
        }
    }
}

impl From<String> for WsError {
    fn from(e: String) -> Self {
        Self::Failed(e)
    }
}

pub struct PrepareReq {
    pub repo: RepoRef,
    pub ulid: String,
    pub spawner: Option<SessionId>,
}

pub type LaunchCmd = LaunchSpec;

/// How the node recognizes a harness's connections as its session's (M3 peer binding).
#[derive(Clone, Debug, PartialEq)]
pub enum PeerGroup {
    OwnPgid,
    Container { name: String, pidns: u64, cgroup: Option<String> },
}

pub struct Launch {
    pub cmd: LaunchCmd,
    pub group: PeerGroup,
}

/// A `repo`-backed spawner's snapshot pushed for a cross-node child.
#[derive(Clone, Debug, PartialEq)]
pub struct ForkBase {
    pub repo: RepoName,
    pub base: Sha1,
}

pub trait WorkspaceProvider: Send + Sync {
    fn id(&self) -> WorkspaceProviderId;
    fn probe(&self) -> WorkspaceInfo;
    fn prepare(&self, req: &PrepareReq) -> Result<Prepared, WsError>;
    fn launch(&self, prepared: &Prepared, cmd: LaunchCmd) -> Launch;
    fn checkpoint(&self, store: &Store, end: TurnEnd) -> Result<Option<Checkpoint>, WsError>;
    fn discard(&self, prepared: &Prepared) -> Result<(), WsError>;
    fn fork_base(&self, _prepared: &Prepared, _call: &HubCallId) -> Result<Option<ForkBase>, WsError> {
        Ok(None)
    }
}

/// Every provider this node has, looked up by the provider a `RepoRef` names; no match arms elsewhere.
pub struct Providers(pub BTreeMap<WorkspaceProviderId, Arc<dyn WorkspaceProvider>>);

impl Providers {
    pub fn new(providers: impl IntoIterator<Item = Arc<dyn WorkspaceProvider>>) -> Self {
        Self(providers.into_iter().map(|p| (p.id(), p)).collect())
    }

    pub fn add(&mut self, p: Arc<dyn WorkspaceProvider>) {
        self.0.insert(p.id(), p);
    }

    pub fn for_ref(&self, r: &RepoRef) -> Result<&Arc<dyn WorkspaceProvider>, WsError> {
        let id = r.provider();
        self.0.get(&id).ok_or_else(|| WsError::UnknownProvider(serde_json::to_value(id).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()))
    }

    pub fn probe_all(&self) -> Vec<WorkspaceInfo> {
        self.0.values().map(|p| p.probe()).collect()
    }
}
