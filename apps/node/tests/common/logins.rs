//! A node's login state for L1a's tests (M5.2 §1.6): the real `Logins` over a real broker that
//! talks to the in-process fake OAuth, a recording supervisor stub, and on macOS a real sandbox
//! whose `sandbox-exec` a test can break and mend.
#![allow(dead_code)]

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use alethio_node::gateway::plan::PlanConfig;
use alethio_node::gateway::{Gateway, GatewayProfile, pricing::PriceTable};
use alethio_node::local_http::{Admin, PeerCheck, bind_node};
use alethio_node::tokens::Tokens;
use alethio_node::logins::chatgpt::{BrokerStore, ChatgptBroker, KeyError, KeyStore, StorageKind};
use alethio_node::logins::{Consent, LoginSessions, Logins, Sandboxing, SignInError, SignInStep};
#[cfg(target_os = "macos")]
use alethio_node::process::sandbox::{NodeDirs, SandboxData, SandboxHealth};
use alethio_node::process::sandbox::Sandbox;
use alethio_node::test_hooks::TestOpenai;
use alethio_protocol::{LoginFailure, LoginProvider, LoginRefusal, LoginState, NodeId};
use futures::future::BoxFuture;
use futures::{Stream, StreamExt};

use super::fake_oauth::FakeOauth;

pub type Steps<'a> = Pin<Box<dyn Stream<Item = SignInStep> + 'a>>;

/// A key store that makes its key on the first `create`, or answers what the test forces.
#[derive(Default)]
pub struct Keys {
    key: Mutex<Option<[u8; 32]>>,
    pub answer: Mutex<Option<KeyError>>,
}

struct KeysRef(Arc<Keys>);

impl KeyStore for KeysRef {
    fn key(&self, create: bool) -> Result<zeroize::Zeroizing<[u8; 32]>, KeyError> {
        if let Some(a) = *self.0.answer.lock().unwrap() {
            return Err(a);
        }
        let mut key = self.0.key.lock().unwrap();
        match (*key, create) {
            (Some(k), _) => Ok(zeroize::Zeroizing::new(k)),
            (None, true) => {
                let mut k = [0u8; 32];
                getrandom::fill(&mut k).unwrap();
                *key = Some(k);
                Ok(zeroize::Zeroizing::new(k))
            }
            (None, false) => Err(KeyError::Gone),
        }
    }
}

/// What a stop saw: whether `launch_gate` was free and the broker's state then.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stopped {
    pub why: LoginFailure,
    pub gate_free: bool,
    pub state: LoginState,
    pub on: bool,
}

/// The supervisor's side: an unsandboxed count the test sets and every stop recorded.
#[derive(Default)]
pub struct Sessions {
    pub unsandboxed: AtomicU32,
    pub stops: Mutex<Vec<Stopped>>,
    logins: OnceLock<Weak<Logins>>,
    broker: OnceLock<Weak<ChatgptBroker>>,
}

impl LoginSessions for Sessions {
    fn unsandboxed_live(&self) -> u32 {
        self.unsandboxed.load(Ordering::SeqCst)
    }

    fn stop_unsandboxed(&self) -> BoxFuture<'_, u32> {
        Box::pin(async { 0 })
    }

    fn stop_login_sessions(&self, _p: LoginProvider, why: LoginFailure) -> BoxFuture<'_, u32> {
        Box::pin(async move {
            let logins = self.logins.get().and_then(Weak::upgrade).expect("the rig's logins");
            let broker = self.broker.get().and_then(Weak::upgrade).expect("the rig's broker");
            let gate_free = tokio::time::timeout(Duration::from_millis(50), logins.launch_gate()).await.is_ok();
            self.stops.lock().unwrap().push(Stopped { why, gate_free, state: broker.login_state(), on: broker.on() });
            0
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Host {
    /// No sandbox on this OS, as on Linux.
    NoSandbox,
    /// The real sandbox, self-tested before `Logins` reads it.
    #[cfg(target_os = "macos")]
    Sandboxed,
}

pub struct LoginsRig {
    pub fake: FakeOauth,
    pub data: PathBuf,
    pub cfg: &'static PlanConfig,
    pub keys: Arc<Keys>,
    pub broker: Arc<ChatgptBroker>,
    pub logins: Arc<Logins>,
    pub sessions: Arc<Sessions>,
    pub sandbox: Option<Arc<Sandbox>>,
    host: Host,
}

pub fn config(f: impl FnOnce(&mut PlanConfig)) -> &'static PlanConfig {
    let mut c = PlanConfig::bundled();
    f(&mut c);
    Box::leak(Box::new(c))
}

pub fn wrapped() -> &'static PlanConfig {
    config(|c| c.refresh_token_storage = StorageKind::Wrapped)
}

/// `sandbox-exec`, or a program that fails, as the node's sandbox runs it.
#[cfg(target_os = "macos")]
fn write_exec(path: &Path, works: bool) {
    use std::os::unix::fs::PermissionsExt as _;
    let body = if works { "#!/bin/sh\nexec /usr/bin/sandbox-exec \"$@\"\n" } else { "#!/bin/sh\nexit 1\n" };
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

impl LoginsRig {
    pub async fn new(name: &str, host: Host) -> LoginsRig {
        Self::with(name, host, config(|_| {})).await
    }

    pub async fn with(name: &str, host: Host, cfg: &'static PlanConfig) -> LoginsRig {
        Self::build(name, host, cfg, true).await
    }

    /// A sandboxed rig whose `Logins` is left for a real supervisor to attach.
    #[cfg(target_os = "macos")]
    pub async fn unattached(name: &str) -> LoginsRig {
        Self::build(name, Host::Sandboxed, config(|_| {}), false).await
    }

    async fn build(name: &str, host: Host, cfg: &'static PlanConfig, attach: bool) -> LoginsRig {
        let root = std::fs::canonicalize(super::temp_dir(name)).unwrap();
        let data = root.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let sandbox = match host {
            Host::NoSandbox => None,
            #[cfg(target_os = "macos")]
            Host::Sandboxed => Some(sandbox(&root, &data).await),
        };
        let fake = FakeOauth::start().await;
        let keys = Arc::<Keys>::default();
        let sessions = Arc::<Sessions>::default();
        let broker = broker(&data, &fake.url, cfg, &keys).await;
        let logins = logins(&broker, host, &sandbox, &data, cfg, attach.then_some(&sessions));
        LoginsRig { fake, data, cfg, keys, broker, logins, sessions, sandbox, host }
    }

    /// The node restarts: a new broker and `Logins` on the same data dir, the broker started.
    pub async fn restart(&mut self) {
        self.sessions = Arc::default();
        self.broker = broker(&self.data, &self.fake.url, self.cfg, &self.keys).await;
        self.logins = logins(&self.broker, self.host, &self.sandbox, &self.data, self.cfg, Some(&self.sessions));
    }

    /// The next self-test fails (`sandbox-exec` exits 1) or passes again.
    #[cfg(target_os = "macos")]
    pub fn sandbox_works(&self, works: bool) {
        write_exec(&self.sandbox.as_ref().expect("a sandboxed rig").exec, works);
    }

    pub fn node_db(&self) -> PathBuf {
        self.data.join("node.sqlite")
    }

    /// The node's loopback server over this rig's `Logins`, with the admin routes on `token`.
    pub async fn admin_server(&self, token: &str, peers: Option<PeerCheck>) -> (SocketAddr, Arc<Tokens>) {
        let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
        let store = Arc::new(alethio_node::outbox::Store::open(&self.node_db(), node).unwrap());
        let (providers, mcp) = alethio_node::secrets::open(&self.node_db()).unwrap();
        let tokens = Arc::new(Tokens::default());
        let gateway = Gateway::new(store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, None, tokens.clone());
        let hub = alethio_node::hub::Hub::new(store, mcp, alethio_node::hub::trust::TrustTable::new(&self.node_db()));
        let admin = Admin { node_token: token.into(), logins: self.logins.clone() };
        let s = bind_node(0, tokens.clone(), gateway, hub, peers, None, Some(admin)).await.unwrap();
        (s.addr, tokens)
    }

    pub async fn steps(&self) -> Result<Steps<'_>, LoginRefusal> {
        Ok(Box::pin(self.logins.chatgpt_sign_in(Consent { background_use: true }).await?))
    }

    pub async fn begin(&self) -> (Steps<'_>, String) {
        let mut steps = self.steps().await.expect("the sign-in starts");
        match next(&mut steps).await {
            SignInStep::OpenBrowser { url } => (steps, url),
            other => panic!("first step {other:?}"),
        }
    }

    pub async fn sign_in(&self) -> Result<(), (SignInError, bool)> {
        let (mut steps, url) = self.begin().await;
        self.fake.approve(&url).await;
        outcome(next(&mut steps).await)
    }
}

/// The real sandbox over a `sandbox-exec` the test can break, its self-test passed.
#[cfg(target_os = "macos")]
async fn sandbox(root: &Path, data: &Path) -> Arc<Sandbox> {
    let exec = root.join("sandbox-exec");
    write_exec(&exec, true);
    let sandbox_data = SandboxData::bundled();
    let node_dirs = NodeDirs::from_env(&sandbox_data, data, &root.join("work"), &root.join("harness"), None).unwrap();
    let mut s = Sandbox::new(sandbox_data, node_dirs, PathBuf::from(env!("CARGO_BIN_EXE_alethio-node")));
    s.exec = exec;
    let s = Arc::new(s);
    assert_eq!(s.self_test().await, SandboxHealth::Ok, "the rig's sandbox passes its self-test");
    s
}

async fn broker(data: &Path, openai: &str, cfg: &'static PlanConfig, keys: &Arc<Keys>) -> Arc<ChatgptBroker> {
    let test = TestOpenai { openai: Some(openai.to_string()), registration: None };
    let b = Arc::new(ChatgptBroker::new(BrokerStore { dir: data.into() }, Box::new(KeysRef(keys.clone())), cfg, Arc::default(), Some(test)));
    b.start().await;
    b
}

fn logins(broker: &Arc<ChatgptBroker>, host: Host, sandbox: &Option<Arc<Sandbox>>, data: &Path, cfg: &'static PlanConfig, sessions: Option<&Arc<Sessions>>) -> Arc<Logins> {
    let sandboxing = match (host, sandbox) {
        (Host::NoSandbox, _) => Sandboxing::Absent,
        #[cfg(target_os = "macos")]
        (Host::Sandboxed, sandbox) => Sandboxing::Present(Ok(sandbox.clone().unwrap())),
    };
    let logins = Logins::new(broker.clone(), alethio_node::logins::claude::ClaudeLogin::absent(), sandboxing, &data.join("node.sqlite"), cfg);
    if let Some(sessions) = sessions {
        let _ = sessions.logins.set(Arc::downgrade(&logins));
        let _ = sessions.broker.set(Arc::downgrade(broker));
        let weak: Weak<dyn LoginSessions> = Arc::downgrade(sessions) as _;
        logins.attach(weak);
    }
    logins
}

pub async fn next(steps: &mut Steps<'_>) -> SignInStep {
    tokio::time::timeout(Duration::from_secs(15), steps.next()).await.expect("a step in time").expect("the attempt ends with a step")
}

pub fn outcome(step: SignInStep) -> Result<(), (SignInError, bool)> {
    match step {
        SignInStep::Done => Ok(()),
        SignInStep::Failed { why, revoke_failed } => Err((why, revoke_failed)),
        SignInStep::OpenBrowser { .. } => panic!("a second OpenBrowser"),
    }
}
