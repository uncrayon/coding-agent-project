//! Boot, pairing and quit. Boot is a list of idempotent steps, re-entered from the top after
//! any failure; each step skips what an earlier run already did.

use std::fs::File;
use std::io::{self, Write as _};
use std::net::{IpAddr, Ipv4Addr, TcpListener};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alethio_protocol::{
    ClaudeCli, DeleteProviderKeyReply, DeleteProviderKeyRequest, DesktopStatus, LanView, PairStateResponse, PhonePairing, PhoneState, ProductInfo, ProviderId, ProviderKeyView, SdkState, SetProviderKeyReply, SetProviderKeyRequest, SidecarName, SidecarState,
};

mod cloudflare;
mod cred;

pub use cloudflare::CloudflareRequest;
pub use cred::{KEYRING_LOCKED, StoreOpener};

use crate::claude::{self, Range};
use crate::config::DesktopConfig;
use crate::dirs::AppDirs;
use crate::lan;
use crate::sidecar::RestartPolicy;
use crate::stack::{self, CodeKind, HostEnv, Identity, Listen, Minted, Paths, Resolved, TestLimits};
use crate::status::Status;
use crate::supervisor::Supervisor;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BootStep {
    Dirs,
    Lock,
    Config,
    Repo,
    Codes,
    Workerd,
    Enroll,
    /// The desktop credential: checked out of the store, verified, or minted and claimed. Before
    /// the node, so no harness runs while a Secret Service item is read (docs/M5.1-PLAN.md §3).
    Credential,
    Node,
    Windows,
}

#[derive(Debug)]
pub struct BootError {
    pub step: BootStep,
    pub error: io::Error,
}

impl BootError {
    /// A second instance holds the lock: exit with status 3, never retry.
    pub fn is_second_instance(&self) -> bool {
        self.step == BootStep::Lock && self.error.kind() == io::ErrorKind::WouldBlock
    }
}

pub const SECOND_INSTANCE_EXIT: i32 = 3;
const HEALTHY_WITHIN: Duration = Duration::from_secs(20);

/// The windows, as `main.rs` opens them.
pub trait Windows: Send + Sync {
    fn open(&self, main_url: &str, onboarding: bool) -> io::Result<()>;
    fn navigate_main(&self, url: &str);
}

pub struct Options {
    pub data_root: PathBuf,
    pub resources: PathBuf,
    pub host: HostEnv,
    /// `ALETHIO_DESKTOP_GATEWAY_TEST_LIMITS`, raw.
    pub test_limits: Option<String>,
    pub claude_candidates: Vec<PathBuf>,
    pub login_shell: Option<PathBuf>,
    pub node_name: String,
    /// `ALETHIO_DESKTOP_SHOW_SETUP=1` opens the bundled guide for a test driver.
    pub show_setup: bool,
    /// `secret_store::open` in the app, a `MemoryStore` in tests.
    pub store: StoreOpener,
    /// The store item's service: the product identifier.
    pub store_service: String,
}

#[derive(Default)]
struct State {
    lock: Option<File>,
    config: Option<DesktopConfig>,
    /// The loopback listener workerd serves, held for the shell's whole life (§1.5).
    listener: Option<TcpListener>,
    enrolled: Option<String>,
    node_code: Option<Minted>,
    /// A desktop or viewer code whose hash workerd has, to be claimed by the shell at once.
    pending: Option<Minted>,
    /// The phone's bootstrap code: in memory only, from "Pair a phone" until a phone pairs.
    device: Option<Minted>,
    device_minted_at: Option<std::time::SystemTime>,
    /// "Pair a phone" was clicked in this run and pairing is not over.
    asked: bool,
    code_expires_at: Option<String>,
    lan: Option<IpAddr>,
    lan_host: Option<String>,
    workerd_entries: Option<Vec<String>>,
    resolved: Option<Resolved>,
    node_started: bool,
    windows: bool,
}

pub struct App {
    pub dirs: AppDirs,
    pub paths: Paths,
    pub claude_range: Range,
    /// Providers the setup window takes keys for, from the bundle manifest's `key_providers`.
    pub key_providers: Vec<ProviderId>,
    /// The claude-code base tree and the SDK to fetch into it; None in a dev build without one.
    claude_sdk: Option<(PathBuf, crate::claude_sdk::Sdk)>,
    pub status: Arc<Status>,
    host: HostEnv,
    limits: Option<TestLimits>,
    opts: Options,
    supervisor: Supervisor,
    st: Mutex<State>,
    keys_cache: Mutex<Option<(Instant, Vec<ProviderKeyView>)>>,
    cred: Mutex<cred::CredState>,
    /// One credential run at a time: boot, the setup window's commands and the watcher.
    cred_run: Mutex<()>,
    http: reqwest::blocking::Client,
    logins: crate::logins::Logins,
}

fn policy(n: SidecarName) -> RestartPolicy {
    match n {
        SidecarName::Workerd => RestartPolicy::workerd(),
        SidecarName::Node => RestartPolicy::node(),
    }
}

/// What "Pair a phone" did.
#[derive(Debug, PartialEq)]
pub enum PairOutcome {
    Pairing { restart: Duration },
    NoNetwork,
    AlreadyPaired,
}

impl App {
    pub fn new(opts: Options) -> io::Result<Arc<App>> {
        let dirs = AppDirs::new(&opts.data_root);
        let paths = Paths::from_resources(&opts.resources)?;
        let manifest: serde_json::Value = serde_json::from_slice(&std::fs::read(opts.resources.join("bundle-manifest.json"))?)?;
        let claude_range: Range = serde_json::from_value(manifest["claude_cli"].clone()).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("bundle-manifest.json claude_cli: {e}")))?;
        let key_providers: Vec<ProviderId> =
            serde_json::from_value(manifest["key_providers"].clone()).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("bundle-manifest.json key_providers: {e}")))?;
        let claude_sdk = match crate::claude_sdk::base(&opts.resources, &manifest) {
            Some(base) => Some((base, serde_json::from_value(manifest["claude_sdk"].clone()).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("bundle-manifest.json claude_sdk: {e}")))?)),
            None => None,
        };
        let logins = crate::logins::Logins::new(&paths, &dirs, &opts.host);
        let (limits, why) = stack::parse_test_limits(opts.test_limits.as_deref());
        let status = Arc::new(Status::new(dirs.state_file(), 0, ClaudeCli::Missing { searched: vec![], install: claude::INSTALL.into() }));
        let supervisor = Supervisor::start(policy, status.clone());
        let app = Arc::new(App {
            dirs,
            paths,
            claude_range,
            key_providers,
            claude_sdk,
            status,
            host: opts.host.clone(),
            limits,
            opts,
            supervisor,
            st: Mutex::new(State::default()),
            keys_cache: Mutex::new(None),
            cred: Mutex::new(Default::default()),
            cred_run: Mutex::new(()),
            http: crate::cp::blocking(),
            logins,
        });
        if let Some(why) = why {
            app.log(&why);
        }
        Ok(app)
    }

    pub fn log(&self, msg: &str) {
        eprintln!("desktop: {msg}");
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(self.dirs.log("desktop")) {
            let _ = writeln!(f, "{} {msg}", crate::rfc3339(std::time::SystemTime::now()));
        }
    }

    pub fn port(&self) -> u16 {
        self.st.lock().unwrap().config.as_ref().map(|c| c.port).unwrap_or(0)
    }

    pub fn main_url(&self) -> String {
        crate::scheme::MAIN_URL.into()
    }

    /// Runs every boot step from the top. Safe to call again after an error.
    pub fn boot(self: &Arc<Self>, windows: &dyn Windows) -> Result<(), BootError> {
        let at = |step: BootStep| move |error: io::Error| BootError { step, error };
        self.dirs.create().map_err(at(BootStep::Dirs))?;
        self.lock().map_err(at(BootStep::Lock))?;
        self.config().map_err(at(BootStep::Config))?;
        let paths = &self.paths;
        if let Some(why) = stack::scratch_repo(&self.dirs, &self.host, paths).map_err(at(BootStep::Repo))? {
            self.log(&why);
        }
        self.codes().map_err(at(BootStep::Codes))?;
        self.workerd().map_err(at(BootStep::Workerd))?;
        self.enroll().map_err(at(BootStep::Enroll))?;
        self.credential().map_err(at(BootStep::Credential))?;
        self.node().map_err(at(BootStep::Node))?;
        self.windows(windows).map_err(at(BootStep::Windows))?;
        Ok(())
    }

    fn lock(&self) -> io::Result<()> {
        let mut st = self.st.lock().unwrap();
        if st.lock.is_some() {
            return Ok(());
        }
        let f = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(self.dirs.lock_file())?;
        match f.try_lock() {
            Ok(()) => {
                st.lock = Some(f);
                Ok(())
            }
            Err(std::fs::TryLockError::WouldBlock) => Err(io::Error::new(io::ErrorKind::WouldBlock, "another instance of the app is running")),
            Err(std::fs::TryLockError::Error(e)) => Err(e),
        }
    }

    fn config(&self) -> io::Result<()> {
        let mut st = self.st.lock().unwrap();
        if st.config.is_some() {
            return Ok(());
        }
        let path = self.dirs.config_file();
        let mut fresh = None;
        let c = DesktopConfig::load_or_create(&path, || {
            let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
            let port = l.local_addr()?.port();
            fresh = Some(l);
            Ok(port)
        })?;
        // Never SO_REUSEPORT: while the shell holds the port, no other process can bind it.
        let listener = match fresh {
            Some(l) => l,
            None => TcpListener::bind((Ipv4Addr::LOCALHOST, c.port)).map_err(|e| {
                let reason = format!("port {} is in use", c.port);
                self.status.update(|s| s.credential = alethio_protocol::CredentialView::Failed { reason: reason.clone() });
                io::Error::new(e.kind(), reason)
            })?,
        };
        st.listener = Some(listener);
        if c.lan {
            st.lan = lan::detect();
            st.lan_host = lan::local_host_name();
        }
        let port = c.port;
        st.config = Some(c);
        drop(st);
        self.status.update(|s| s.port = port);
        self.publish_lan();
        Ok(())
    }

    fn codes(&self) -> io::Result<()> {
        if self.st.lock().unwrap().enrolled.is_none()
            && let Identity::Enrolled { node } = stack::identity(&self.paths, &self.dirs, &self.host)? {
                self.st.lock().unwrap().enrolled = Some(node);
            }
        let st = self.st.lock().unwrap();
        let mut kinds = vec![];
        if st.enrolled.is_none() && st.node_code.is_none() {
            kinds.push(CodeKind::Node);
        }
        drop(st);
        kinds.extend(self.premint());
        if kinds.is_empty() {
            return Ok(());
        }
        let minted = stack::mint(&self.paths, &self.dirs, &kinds)?;
        let mut st = self.st.lock().unwrap();
        for m in minted {
            match m.kind {
                CodeKind::Node => st.node_code = Some(m),
                _ => st.pending = Some(m),
            }
        }
        Ok(())
    }

    fn entries(st: &State) -> Vec<String> {
        let node = st.node_code.as_ref().filter(|_| st.enrolled.is_none());
        node.into_iter().chain(&st.pending).chain(&st.device).map(|m| m.entry.clone()).collect()
    }

    fn listen(st: &State) -> Listen {
        let c = st.config.as_ref().expect("config step ran");
        let l = st.listener.as_ref().expect("config step ran");
        let port = l.local_addr().map(|a| a.port()).unwrap_or(c.port);
        Listen { port, fd: l.as_raw_fd(), lan: if c.lan { st.lan } else { None }, lan_host: st.lan_host.clone() }
    }

    fn specs(&self, st: &State) -> stack::Specs {
        let resolved = st.resolved.clone().unwrap_or(Resolved { port: Self::listen(st).port, claude: None });
        let epoch = st.config.as_ref().map(|c| c.pairing_epoch).unwrap_or(0);
        stack::specs(&self.host, &self.dirs, &self.paths, &resolved, &Self::listen(st), &Self::entries(st), epoch, self.limits)
    }

    /// Starts workerd, or restarts it when it lacks a bootstrap entry the shell now holds. A code
    /// claimed since its spawn is no reason to restart: it is single-use.
    fn workerd(&self) -> io::Result<()> {
        let mut st = self.st.lock().unwrap();
        let entries = Self::entries(&st);
        let spec = self.specs(&st).workerd;
        match &st.workerd_entries {
            None => self.supervisor.run(spec),
            Some(e) if entries.iter().any(|x| !e.contains(x)) => self.supervisor.restart(spec),
            Some(_) => {}
        }
        if st.workerd_entries.as_ref().is_none_or(|e| entries.iter().any(|x| !e.contains(x))) {
            st.workerd_entries = Some(entries);
        }
        drop(st);
        self.wait_healthy(SidecarName::Workerd, None).map(|_| ())
    }

    /// Waits until `name` is healthy with a pid other than `not_pid`; returns that pid.
    fn wait_healthy(&self, name: SidecarName, not_pid: Option<u32>) -> io::Result<u32> {
        let end = Instant::now() + HEALTHY_WITHIN;
        loop {
            if let Some(v) = self.status.snapshot().sidecars.get(&name) {
                if let Some(pid) = v.pid.filter(|p| v.state == SidecarState::Healthy && Some(*p) != not_pid) {
                    return Ok(pid);
                }
                if let SidecarState::Failed { reason } = &v.state {
                    return Err(io::Error::other(format!("{name:?} failed: {reason}")));
                }
            }
            if Instant::now() > end {
                return Err(io::Error::new(io::ErrorKind::TimedOut, format!("{name:?} not healthy within {} s", HEALTHY_WITHIN.as_secs())));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn enroll(&self) -> io::Result<()> {
        let st = self.st.lock().unwrap();
        if st.enrolled.is_some() {
            return Ok(());
        }
        let code = st.node_code.clone().ok_or_else(|| io::Error::other("no node code"))?;
        let port = Self::listen(&st).port;
        drop(st);
        if let Err(e) = stack::enroll(&self.paths, &self.dirs, &self.host, port, &code, &self.opts.node_name) {
            self.st.lock().unwrap().node_code = None;
            return Err(e);
        }
        match stack::identity(&self.paths, &self.dirs, &self.host)? {
            Identity::Enrolled { node } => {
                self.log(&format!("node enrolled {node}"));
                self.st.lock().unwrap().enrolled = Some(node);
                Ok(())
            }
            Identity::NotEnrolled => Err(io::Error::other("enroll exited 0 but the node is not enrolled")),
        }
    }

    fn node(&self) -> io::Result<()> {
        let mut st = self.st.lock().unwrap();
        if st.node_started {
            return Ok(());
        }
        if st.resolved.is_none() {
            let (cli, bin) = claude::resolve(&self.opts.claude_candidates, self.opts.login_shell.as_deref(), &self.claude_range);
            self.status.update(|s| s.claude = cli);
            st.resolved = Some(Resolved { port: Self::listen(&st).port, claude: bin });
        }
        link_harnesses(&self.paths.harness, &self.dirs.harness)?;
        if st.resolved.as_ref().is_some_and(|r| r.claude.is_some()) {
            // A dev build links a full claude-code tree from the repo and has no base to assemble.
            let sdk_state = match &self.claude_sdk {
                None => SdkState::Ready,
                Some((base, sdk)) => match crate::claude_sdk::assemble(base, &self.dirs.harness.join("claude-code"), &self.dirs.tmp, sdk, &crate::claude_sdk::fetch) {
                    Ok(()) => SdkState::Ready,
                    Err(reason) => SdkState::Failed { reason },
                },
            };
            self.log(&format!("claude sdk: {sdk_state:?}"));
            self.status.update(|s| {
                if let ClaudeCli::Found { sdk, .. } = &mut s.claude {
                    *sdk = sdk_state;
                }
            });
        }
        self.supervisor.run(self.specs(&st).node);
        st.node_started = true;
        Ok(())
    }

    fn windows(&self, w: &dyn Windows) -> io::Result<()> {
        if self.st.lock().unwrap().windows {
            return Ok(());
        }
        let onboarding = self.opts.show_setup || !self.onboarding_complete();
        w.open(&self.main_url(), onboarding)?;
        self.st.lock().unwrap().windows = true;
        Ok(())
    }

    /// Names and observed health only, cached so Settings polls do not spawn a process each second.
    pub fn keys(&self) -> Vec<ProviderKeyView> {
        let mut cache = self.keys_cache.lock().unwrap();
        if let Some((at, k)) = &*cache
            && at.elapsed() < Duration::from_secs(5) {
                return k.clone();
            }
        let k = self.list_keys();
        *cache = Some((Instant::now(), k.clone()));
        k
    }

    fn list_keys(&self) -> Vec<ProviderKeyView> {
        let out = std::process::Command::new(&self.paths.alethio_node)
            .args(["secrets", "providers", "--data"])
            .arg(&self.dirs.node)
            .env_clear()
            .envs(stack::node_env(&self.host, &self.dirs, &self.paths))
            .stdin(std::process::Stdio::null())
            .output();
        out.ok().filter(|o| o.status.success()).and_then(|o| serde_json::from_slice(&o.stdout).ok()).unwrap_or_default()
    }

    pub fn onboarding_complete(&self) -> bool {
        self.st.lock().unwrap().config.as_ref().is_some_and(|c| c.onboarding_complete)
    }

    pub fn appearance(&self) -> crate::config::Appearance {
        self.st.lock().unwrap().config.as_ref().map(|c| c.appearance).unwrap_or_default()
    }

    pub fn set_appearance(&self, appearance: crate::config::Appearance) -> io::Result<()> {
        self.save_config(|c| c.appearance = appearance)
    }

    pub fn onboarding_ready(&self, status: &DesktopStatus) -> bool {
        use alethio_protocol::{CredentialView, HarnessState, LinkState, LoginState, ViewReason};
        if status.node.state != LinkState::Connected { return false; }
        if matches!(status.credential, CredentialView::View { reason: ViewReason::Chosen, .. }) { return true; }
        if !matches!(status.credential, CredentialView::Full { .. }) { return false; }
        let ready = status.harnesses.iter().filter(|h| h.state == HarnessState::Ready).collect::<Vec<_>>();
        if status.logins.iter().any(|l| l.state == LoginState::SignedIn && ready.iter().any(|h| l.used_by.contains(&h.id))) { return true; }
        #[derive(serde::Deserialize)]
        struct Model { id: String, provider: String }
        #[derive(serde::Deserialize)]
        struct Profile { models: Vec<Model> }
        let profile = std::fs::read(self.opts.resources.join("gateway-profile.json")).ok().and_then(|b| serde_json::from_slice::<Profile>(&b).ok());
        profile.is_some_and(|p| p.models.iter().any(|m| status.keys.iter().any(|k| k.set && k.provider.as_str() == m.provider) && ready.iter().any(|h| h.models.contains(&m.id))))
    }

    pub fn finish_onboarding(&self, status: &DesktopStatus) -> Result<(), String> {
        if !self.onboarding_ready(status) { return Err("Connect a model and wait for this computer to be ready before opening Tasks.".into()); }
        self.save_config(|c| c.onboarding_complete = true).map_err(|e| e.to_string())
    }

    fn publish_lan(&self) {
        let st = self.st.lock().unwrap();
        let Some(c) = &st.config else { return };
        let addr = if c.lan { st.lan } else { None };
        let host = addr.map(|a| st.lan_host.clone().unwrap_or_else(|| a.to_string()));
        let view = LanView { enabled: c.lan, address: addr.map(|a| a.to_string()), url: host.as_ref().map(|h| format!("http://{h}:{}", c.port)), host };
        drop(st);
        self.status.update(|s| s.lan = view);
    }

    fn save_config(&self, f: impl FnOnce(&mut DesktopConfig)) -> io::Result<()> {
        let mut st = self.st.lock().unwrap();
        let mut candidate = st.config.clone().ok_or_else(|| io::Error::other("not booted"))?;
        f(&mut candidate);
        candidate.save(&self.dirs.config_file())?;
        st.config = Some(candidate);
        Ok(())
    }

    fn restart_workerd(&self) -> io::Result<Duration> {
        let t0 = Instant::now();
        let old = self.status.snapshot().sidecars.get(&SidecarName::Workerd).and_then(|v| v.pid);
        let mut st = self.st.lock().unwrap();
        st.workerd_entries = Some(Self::entries(&st));
        self.supervisor.restart(self.specs(&st).workerd);
        drop(st);
        self.publish_lan();
        self.wait_healthy(SidecarName::Workerd, old)?;
        Ok(t0.elapsed())
    }

    /// "Pair a phone" and "New code": LAN on, a fresh device code, workerd restarted with it.
    pub fn pair_phone(&self) -> io::Result<PairOutcome> {
        if self.status.snapshot().phone == PhoneState::Paired {
            return Ok(PairOutcome::AlreadyPaired);
        }
        self.save_config(|c| c.lan = true)?;
        let addr = lan::detect();
        {
            let mut st = self.st.lock().unwrap();
            st.asked = true;
            st.lan = addr;
            st.lan_host = lan::local_host_name();
            st.code_expires_at = None;
        }
        if addr.is_none() {
            self.publish_lan();
            self.log("pair a phone: no LAN address; no code minted");
            return Ok(PairOutcome::NoNetwork);
        }
        let device = stack::mint(&self.paths, &self.dirs, &[CodeKind::Device])?.pop().expect("one code");
        self.set_device(device);
        let restart = self.restart_workerd()?;
        self.log(&format!("pair restart {} ms", restart.as_millis()));
        Ok(PairOutcome::Pairing { restart })
    }

    /// "Reset pairing": a raised epoch makes workerd revoke every phone, desktop and viewer and
    /// revive the bootstraps; the shell claims a new credential of its kind at once, minted with
    /// the phone's code so one restart serves both.
    pub fn reset_pairing(&self, w: &dyn Windows) -> io::Result<()> {
        self.save_config(|c| {
            c.pairing_epoch += 1;
            c.lan = true;
        })?;
        let minted = stack::mint(&self.paths, &self.dirs, &[CodeKind::Device, self.wanted_code()])?;
        let addr = lan::detect();
        {
            let mut st = self.st.lock().unwrap();
            for m in minted {
                match m.kind {
                    CodeKind::Device => {
                        st.device = Some(m);
                        st.device_minted_at = Some(std::time::SystemTime::now());
                    }
                    _ => st.pending = Some(m),
                }
            }
            st.asked = true;
            st.lan = addr;
            st.lan_host = lan::local_host_name();
            st.code_expires_at = None;
        }
        self.status.update(|s| s.phone = PhoneState::Unpaired);
        let restart = self.restart_workerd()?;
        self.log(&format!("reset pairing: epoch raised, restart {} ms", restart.as_millis()));
        self.credential_after_reset();
        w.navigate_main(&self.main_url());
        Ok(())
    }

    /// The LAN switch. Off cancels a pairing in progress and closes the LAN socket.
    pub fn set_lan(&self, on: bool) -> io::Result<()> {
        self.save_config(|c| c.lan = on)?;
        {
            let mut st = self.st.lock().unwrap();
            st.lan = if on { lan::detect() } else { None };
            if !on {
                st.asked = false;
                st.device = None;
            }
        }
        self.restart_workerd().map(|_| ())
    }

    /// The LAN watcher saw a new address (or none).
    pub fn lan_changed(&self, addr: Option<IpAddr>) -> io::Result<()> {
        let mint = {
            let mut st = self.st.lock().unwrap();
            if !st.config.as_ref().is_some_and(|c| c.lan) {
                return Ok(());
            }
            st.lan = addr;
            st.asked && st.device.is_none() && addr.is_some()
        };
        self.log(&format!("LAN address now {}", addr.map(|a| a.to_string()).unwrap_or_else(|| "none".into())));
        if mint && self.status.snapshot().phone != PhoneState::Paired {
            let device = stack::mint(&self.paths, &self.dirs, &[CodeKind::Device])?.pop().expect("one code");
            self.set_device(device);
        }
        self.restart_workerd().map(|_| ())
    }

    /// Starts the 15 s LAN re-detection.
    pub fn watch_lan(self: &Arc<Self>) {
        let (a, b, served) = (self.clone(), self.clone(), self.clone());
        lan::watch(
            lan::REDETECT_EVERY,
            move || served.st.lock().unwrap().lan,
            move || a.st.lock().unwrap().config.as_ref().is_some_and(|c| c.lan),
            lan::detect,
            move |addr| {
                if let Err(e) = b.lan_changed(addr) {
                    b.log(&format!("LAN change: {e}"));
                }
            },
        );
    }

    /// One `GET /api/pair/state`. A paired phone drops the code from memory.
    pub fn poll_pair_state(&self) {
        let port = self.port();
        let r = crate::http::get(([127, 0, 0, 1], port).into(), "/api/pair/state", Duration::from_secs(1));
        let Some(resp) = r.ok().filter(|r| r.status == 200).and_then(|r| serde_json::from_slice::<PairStateResponse>(&r.body).ok()) else { return };
        {
            let mut st = self.st.lock().unwrap();
            st.code_expires_at = resp.code_expires_at.clone();
            if resp.phone == PhoneState::Paired {
                st.device = None;
                st.asked = false;
            }
        }
        self.status.update(|s| s.phone = resp.phone);
    }

    pub fn watch_pair_state(self: &Arc<Self>) {
        let app = self.clone();
        std::thread::Builder::new()
            .name("pair-state".into())
            .spawn(move || {
                loop {
                    std::thread::sleep(Duration::from_secs(2));
                    app.poll_pair_state();
                    app.refresh_credential();
                }
            })
            .expect("spawn the pair-state thread");
    }

    fn set_device(&self, d: Minted) {
        let mut st = self.st.lock().unwrap();
        st.device = Some(d);
        st.device_minted_at = Some(std::time::SystemTime::now());
    }

    /// Stores a provider key through the node; the request (and its key) is consumed here.
    pub fn set_provider_key(&self, req: SetProviderKeyRequest) -> SetProviderKeyReply {
        let reply = crate::keys::set(&self.paths, &self.dirs, &self.host, req, &self.key_providers);
        *self.keys_cache.lock().unwrap() = None;
        match &reply {
            SetProviderKeyReply::Saved { provider } => self.log(&format!("key saved for {}", provider.as_str())),
            SetProviderKeyReply::Rejected { reason } => self.log(&format!("key refused: {reason}")),
        }
        reply
    }

    pub fn delete_provider_key(&self, req: DeleteProviderKeyRequest) -> DeleteProviderKeyReply {
        let reply = crate::keys::delete(&self.paths, &self.dirs, &self.host, req, &self.key_providers);
        *self.keys_cache.lock().unwrap() = None;
        match &reply {
            DeleteProviderKeyReply::Deleted { provider } => self.log(&format!("key deleted for {}", provider.as_str())),
            DeleteProviderKeyReply::Rejected { reason } => self.log(&format!("key deletion refused: {reason}")),
        }
        reply
    }

    /// Everything the setup window shows. The only place a pairing code leaves the shell.
    pub fn desktop_status(&self, product: ProductInfo) -> DesktopStatus {
        if let Some(views) = self.logins.refresh(&self.status.snapshot().harnesses) {
            self.status.update(|s| s.logins = views);
        }
        let snap = self.status.snapshot();
        let phone = {
            let st = self.st.lock().unwrap();
            let port = st.config.as_ref().map(|c| c.port).unwrap_or(0);
            let host = st.lan.map(|a| st.lan_host.clone().unwrap_or_else(|| a.to_string()));
            let code = st.device.as_ref().map(|d| d.code.clone());
            let expires = st.code_expires_at.clone().or_else(|| st.device_minted_at.map(|t| crate::rfc3339(t + Duration::from_secs(3600))));
            phone_view(PhoneInput { phone: snap.phone, asked: st.asked, lan: st.lan, host, port, code, expires_at: expires }, std::time::SystemTime::now())
        };
        DesktopStatus {
            product,
            sidecars: snap.sidecars.values().cloned().collect(),
            node: snap.node.clone(),
            harnesses: snap.harnesses.clone(),
            claude: snap.claude.clone(),
            phone,
            keys: crate::keys::views(&self.keys(), &self.key_providers),
            lan: snap.lan.clone(),
            data_dir: self.dirs.root.display().to_string(),
            credential: snap.credential.clone(),
            logins: self.logins.with_attempt(snap.logins.clone()),
        }
    }

    /// The device code while pairing is in progress, for the setup window only.
    pub fn phone_code(&self) -> Option<(String, Option<String>)> {
        let st = self.st.lock().unwrap();
        st.device.as_ref().filter(|_| st.asked).map(|d| (d.code.clone(), st.code_expires_at.clone()))
    }

    pub fn retry(&self, name: SidecarName) {
        self.supervisor.retry(name);
    }

    /// Node first, then workerd; then a checked-out credential goes back into the store. When a
    /// sidecar did not stop in time it is not written back: a harness may still run.
    pub fn quit(&self) -> bool {
        let ok = self.supervisor.quit(Duration::from_secs(15));
        if ok {
            self.write_back();
        } else {
            self.log("quit: a sidecar did not stop in time; the credential is not written back");
        }
        ok
    }

    pub fn logins(&self) -> &crate::logins::Logins {
        &self.logins
    }

    /// Sidecar crash or test hook: the supervisor's handle.
    pub fn supervisor(&self) -> &Supervisor {
        &self.supervisor
    }
}

pub struct PhoneInput {
    pub phone: PhoneState,
    /// "Pair a phone" was clicked and pairing is not over.
    pub asked: bool,
    pub lan: Option<IpAddr>,
    /// The URL's host: `<LocalHostName>.local` on macOS, else the address.
    pub host: Option<String>,
    pub port: u16,
    pub code: Option<String>,
    pub expires_at: Option<String>,
}

pub const NO_NETWORK: &str = "No network: connect to Wi-Fi to pair";

/// The setup window's phone block, from what the shell and the control plane know.
pub fn phone_view(i: PhoneInput, now: std::time::SystemTime) -> PhonePairing {
    match i.phone {
        PhoneState::Paired => return PhonePairing::Paired,
        PhoneState::Locked => return PhonePairing::Locked,
        PhoneState::Unpaired => {}
    }
    if !i.asked {
        return PhonePairing::NotStarted;
    }
    let (Some(_), Some(host)) = (i.lan, i.host) else { return PhonePairing::NoNetwork { reason: NO_NETWORK.into() } };
    let Some(code) = i.code else { return PhonePairing::NotStarted };
    let expires_at = i.expires_at.unwrap_or_default();
    let past = time::OffsetDateTime::parse(&expires_at, &time::format_description::well_known::Rfc3339).is_ok_and(|t| t <= time::OffsetDateTime::from(now));
    if past {
        return PhonePairing::Expired;
    }
    let url = format!("http://{host}:{}/#pair={code}", i.port);
    PhonePairing::Pairing { qr_svg: crate::qr::svg(&url), code, url, expires_at }
}

/// `<app-data>/harness/<id>` links to the bundle's read-only `harness/<id>`; `claude-code` is
/// assembled there separately.
fn link_harnesses(bundle: &Path, dest: &Path) -> io::Result<()> {
    let Ok(entries) = std::fs::read_dir(bundle) else { return Ok(()) };
    for e in entries.flatten() {
        let link = dest.join(e.file_name());
        if std::fs::read_link(&link).is_ok_and(|t| t == e.path()) {
            continue;
        }
        if link.symlink_metadata().is_ok() {
            if link.is_dir() && link.symlink_metadata().is_ok_and(|m| !m.file_type().is_symlink()) {
                continue;
            }
            std::fs::remove_file(&link)?;
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(e.path(), &link)?;
    }
    Ok(())
}
