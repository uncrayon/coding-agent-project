//! The supervisor thread: the only place sidecars are spawned, signalled and reaped. It starts at
//! boot and never ends; callers on any thread send it requests. Sidecars run under
//! `alethio-node guard --parent <shell pid>` (see `stack::guarded`), which watches the shell
//! process itself, so the thread that asked for a sidecar can exit without stopping it.

use std::collections::HashMap;
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use alethio_protocol::{ExitInfo, SidecarName, SidecarView};

use crate::sidecar::{self, Action, Attempts, Event, Phase, RestartPolicy};

/// How often a sidecar with a health address is checked.
pub const HEALTH_EVERY: Duration = Duration::from_secs(2);
/// A sidecar with no health address is healthy once it has run this long.
pub const SETTLE: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(50);

#[derive(Clone, Debug, PartialEq)]
pub struct SidecarSpec {
    pub name: SidecarName,
    pub program: PathBuf,
    pub args: Vec<OsString>,
    /// The child's whole environment: it is spawned with `env_clear()`.
    pub env: Vec<(String, String)>,
    pub log: PathBuf,
    /// `GET /healthz` on this address must answer 200.
    pub health: Option<SocketAddr>,
    /// A listening socket the shell holds, passed as fd 3 to this child only.
    pub pass_fd: Option<i32>,
}

/// Where the supervisor reports. Implemented by `status::Status`.
pub trait Sink: Send + Sync + 'static {
    fn publish(&self, view: SidecarView);
    /// One line of a sidecar's stdout (already written to its log).
    fn stdout_line(&self, name: SidecarName, line: &str);
}

enum Request {
    Run(SidecarSpec),
    Restart(SidecarSpec),
    Retry(SidecarName),
    Quit(Sender<()>),
}

#[derive(Clone)]
pub struct Supervisor {
    tx: Sender<Request>,
}

impl Supervisor {
    /// Starts the thread. `policy` gives each sidecar's restart policy.
    pub fn start(policy: fn(SidecarName) -> RestartPolicy, sink: Arc<dyn Sink>) -> Supervisor {
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new().name("supervisor".into()).spawn(move || Runner { slots: HashMap::new(), policy, sink, quit: None, quitting: false }.run(rx)).expect("spawn the supervisor thread");
        Supervisor { tx }
    }

    /// Starts `spec`, or, when it already runs, keeps it running and uses `spec` from its next spawn.
    pub fn run(&self, spec: SidecarSpec) {
        let _ = self.tx.send(Request::Run(spec));
    }

    /// Stops the sidecar if it runs and starts it again with `spec`.
    pub fn restart(&self, spec: SidecarSpec) {
        let _ = self.tx.send(Request::Restart(spec));
    }

    pub fn retry(&self, name: SidecarName) {
        let _ = self.tx.send(Request::Retry(name));
    }

    /// Stops the node, then workerd. True when both stopped within `wait`.
    pub fn quit(&self, wait: Duration) -> bool {
        let (tx, rx) = mpsc::channel();
        self.tx.send(Request::Quit(tx)).is_ok() && rx.recv_timeout(wait).is_ok()
    }
}

struct Slot {
    spec: SidecarSpec,
    phase: Phase,
    attempts: Attempts,
    policy: RestartPolicy,
    child: Option<Child>,
    /// The guard's pid, which leads the group; kept after its exit until the group is killed.
    pgid: Option<u32>,
    last_view: Option<SidecarView>,
    spawned_at: Option<Instant>,
    last_exit: Option<ExitInfo>,
    ticks: Vec<Instant>,
    next_health: Instant,
}

struct Runner {
    slots: HashMap<SidecarName, Slot>,
    policy: fn(SidecarName) -> RestartPolicy,
    sink: Arc<dyn Sink>,
    quit: Option<Sender<()>>,
    quitting: bool,
}

/// Quit order: the node first, so it never sees its control plane vanish mid-shutdown.
const QUIT_ORDER: [SidecarName; 2] = [SidecarName::Node, SidecarName::Workerd];

impl Runner {
    fn run(mut self, rx: Receiver<Request>) {
        let mut open = true;
        loop {
            if open {
                match rx.recv_timeout(POLL) {
                    Ok(r) => self.request(r),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => {
                        open = false;
                        self.begin_quit(None);
                    }
                }
            } else {
                std::thread::sleep(POLL);
            }
            self.poll();
        }
    }

    fn request(&mut self, r: Request) {
        if self.quitting {
            if let Request::Quit(reply) = r {
                self.begin_quit(Some(reply));
            }
            return;
        }
        match r {
            Request::Run(spec) => {
                let name = spec.name;
                let policy = (self.policy)(name);
                let slot = self.slots.entry(name).or_insert_with(|| Slot {
                    spec: spec.clone(),
                    phase: Phase::Stopped,
                    attempts: Attempts::default(),
                    policy,
                    child: None,
                    pgid: None,
                    last_view: None,
                    spawned_at: None,
                    last_exit: None,
                    ticks: vec![],
                    next_health: Instant::now(),
                });
                slot.spec = spec;
                self.feed(name, Event::Start);
            }
            Request::Restart(spec) => {
                let name = spec.name;
                if let Some(slot) = self.slots.get_mut(&name) {
                    slot.spec = spec;
                    self.feed(name, Event::Restart);
                } else {
                    self.request(Request::Run(spec));
                }
            }
            Request::Retry(name) => self.feed(name, Event::Retry),
            Request::Quit(reply) => self.begin_quit(Some(reply)),
        }
    }

    fn begin_quit(&mut self, reply: Option<Sender<()>>) {
        self.quitting = true;
        if reply.is_some() {
            self.quit = reply;
        }
        self.advance_quit();
    }

    fn advance_quit(&mut self) {
        if !self.quitting {
            return;
        }
        for name in QUIT_ORDER {
            let Some(slot) = self.slots.get(&name) else { continue };
            if slot.child.is_none() && !sidecar::runs(&slot.phase) {
                if slot.phase != Phase::Stopped {
                    self.feed(name, Event::Quit);
                }
                continue;
            }
            if !matches!(slot.phase, Phase::Stopping { then: sidecar::Then::Stop, .. }) {
                self.feed(name, Event::Quit);
            }
            return;
        }
        if let Some(reply) = self.quit.take() {
            let _ = reply.send(());
        }
    }

    fn poll(&mut self) {
        let now = Instant::now();
        let names: Vec<SidecarName> = self.slots.keys().copied().collect();
        for name in names {
            let exited = {
                let slot = self.slots.get_mut(&name).expect("slot");
                match slot.child.as_mut().map(Child::try_wait) {
                    Some(Ok(Some(status))) => Some(exit_info(status)),
                    _ => None,
                }
            };
            if let Some(info) = exited {
                let slot = self.slots.get_mut(&name).expect("slot");
                slot.child = None;
                slot.last_exit = Some(info.clone());
                self.feed(name, Event::Exited(info));
            }
            let slot = self.slots.get_mut(&name).expect("slot");
            if slot.ticks.iter().any(|t| *t <= now) {
                slot.ticks.retain(|t| *t > now);
                self.feed(name, Event::Tick);
            }
            let slot = self.slots.get_mut(&name).expect("slot");
            let checking = matches!(slot.phase, Phase::Starting { .. } | Phase::Healthy { .. }) && slot.child.is_some();
            match slot.spec.health {
                Some(addr) if checking && now >= slot.next_health => {
                    slot.next_health = now + HEALTH_EVERY;
                    let ok = crate::http::get(addr, "/healthz", Duration::from_millis(800)).is_ok_and(|r| r.status == 200);
                    self.feed(name, if ok { Event::Healthy } else { Event::HealthFailed });
                }
                None if checking && matches!(slot.phase, Phase::Starting { .. }) && slot.spawned_at.is_some_and(|t| now >= t + SETTLE) => {
                    self.feed(name, Event::Healthy);
                }
                _ => {}
            }
        }
        self.advance_quit();
    }

    fn feed(&mut self, name: SidecarName, e: Event) {
        let Some(slot) = self.slots.get_mut(&name) else { return };
        let now = Instant::now();
        let (next, actions) = sidecar::step(&slot.phase, &mut slot.attempts, e, &slot.policy, now);
        slot.phase = next;
        for a in actions {
            match a {
                Action::Spawn => {
                    let ev = match spawn(&slot.spec, self.sink.clone()) {
                        Ok(child) => {
                            let pid = child.id();
                            slot.child = Some(child);
                            slot.pgid = Some(pid);
                            slot.spawned_at = Some(Instant::now());
                            slot.next_health = Instant::now() + Duration::from_millis(300);
                            Event::Spawned(pid)
                        }
                        Err(e) => Event::SpawnFailed(format!("spawn {}: {e}", slot.spec.program.display())),
                    };
                    let (next, more) = sidecar::step(&slot.phase, &mut slot.attempts, ev, &slot.policy, Instant::now());
                    slot.phase = next;
                    for m in more {
                        apply_simple(slot, m);
                    }
                }
                other => apply_simple(slot, other),
            }
        }
        let view = SidecarView {
            name,
            state: sidecar::view(&slot.phase, Instant::now(), SystemTime::now()),
            pid: slot.child.as_ref().map(Child::id),
            restarts: slot.attempts.restarts,
            last_exit: slot.last_exit.clone(),
        };
        if slot.last_view.as_ref() != Some(&view) {
            slot.last_view = Some(view.clone());
            self.sink.publish(view);
        }
    }
}

/// Every action but `Spawn`, which needs the sink and feeds back an event.
fn apply_simple(slot: &mut Slot, a: Action) {
    match a {
        Action::Terminate => {
            if let Some(c) = &slot.child {
                signal(c.id() as i32, false);
            }
        }
        Action::KillGroup => {
            if let Some(pgid) = slot.pgid {
                signal(-(pgid as i32), true);
            }
            if slot.child.is_none() {
                slot.pgid = None;
            }
        }
        Action::ScheduleTick(t) => slot.ticks.push(t),
        Action::Publish | Action::Spawn => {}
    }
}

#[cfg(unix)]
fn signal(target: i32, kill: bool) {
    use nix::sys::signal::{Signal, kill as send};
    let _ = send(nix::unistd::Pid::from_raw(target), if kill { Signal::SIGKILL } else { Signal::SIGTERM });
}

#[cfg(not(unix))]
fn signal(_: i32, _: bool) {}

fn exit_info(s: std::process::ExitStatus) -> ExitInfo {
    #[cfg(unix)]
    let signal = std::os::unix::process::ExitStatusExt::signal(&s);
    #[cfg(not(unix))]
    let signal = None;
    ExitInfo { code: s.code(), signal, at: crate::rfc3339(SystemTime::now()) }
}

fn spawn(spec: &SidecarSpec, sink: Arc<dyn Sink>) -> std::io::Result<Child> {
    let log = Arc::new(Mutex::new(std::fs::OpenOptions::new().create(true).append(true).open(&spec.log)?));
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args).env_clear().envs(spec.env.iter().map(|(k, v)| (k, v))).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    #[cfg(unix)]
    if let Some(fd) = spec.pass_fd {
        pass_as_fd3(&mut cmd, fd);
    }
    let mut child = cmd.spawn()?;
    let _ = writeln!(log.lock().unwrap(), "--- {} {:?} started pid {}", crate::rfc3339(SystemTime::now()), spec.name, child.id());
    let name = spec.name;
    let out = child.stdout.take().expect("piped");
    let err = child.stderr.take().expect("piped");
    copy_lines(out, log.clone(), Some((name, sink)));
    copy_lines(err, log, None);
    Ok(child)
}

/// The held listener stays close-on-exec in the shell, so no other child inherits it; in this
/// child, after fork, it becomes fd 3 without close-on-exec. A listener already at 3 only loses
/// the flag (`dup2` onto itself would keep it).
#[cfg(unix)]
fn pass_as_fd3(cmd: &mut Command, fd: i32) {
    use nix::libc;
    let pass = move || {
        // SAFETY: async-signal-safe calls on raw fds in the forked child, before exec.
        unsafe {
            if fd == 3 {
                let flags = libc::fcntl(3, libc::F_GETFD);
                if flags < 0 || libc::fcntl(3, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            } else if libc::dup2(fd, 3) < 0 {
                return Err(std::io::Error::last_os_error());
            }
        }
        Ok(())
    };
    // SAFETY: the closure only calls fcntl and dup2.
    unsafe { std::os::unix::process::CommandExt::pre_exec(cmd, pass) };
}

fn copy_lines(from: impl std::io::Read + Send + 'static, log: Arc<Mutex<File>>, sink: Option<(SidecarName, Arc<dyn Sink>)>) {
    std::thread::spawn(move || {
        for line in BufReader::new(from).lines() {
            let Ok(line) = line else { break };
            let _ = writeln!(log.lock().unwrap(), "{line}");
            if let Some((name, sink)) = &sink {
                sink.stdout_line(*name, &line);
            }
        }
    });
}
