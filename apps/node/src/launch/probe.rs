//! Harness probes (§1.4): one state machine per harness, run concurrently. No sample is final
//! except success, an unsupported Claude Code CLI, and the last of `max_attempts`; every other
//! failure retries on the backoff schedule. Each change of what `hello` would say is published,
//! so `serve` can report it to the control plane without a restart (carry-over a).

use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use alethio_protocol::{ApprovalFloor, HarnessInfo, HarnessProbe, HarnessState};
use serde_json::{Value, json};
use tokio::sync::watch;
use tokio::time::Instant;

use super::{HarnessPaths, LaunchInput, PROFILES, Profile, ProxyEnv, info, launch};
use crate::tokens::SessionToken;

/// The Claude Code CLI range the pinned Claude Agent SDK supports: the floor its manifest names
/// (docs/M5-P0.md row 6) up to the next major.
pub const CLAUDE_CLI_FLOOR: (u64, u64, u64) = (2, 1, 316);
pub const CLAUDE_CLI_CEILING: (u64, u64, u64) = (3, 0, 0);

#[derive(Clone, Debug, PartialEq)]
pub enum ProbeError {
    Timeout(Duration),
    Exited(String),
    Spawn(String),
    Protocol(String),
    /// Final: a retry cannot change the installed CLI.
    Unsupported(String),
}

impl std::fmt::Display for ProbeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Timeout(d) => write!(f, "initialize timed out after {} ms", d.as_millis()),
            Self::Exited(m) | Self::Spawn(m) | Self::Protocol(m) | Self::Unsupported(m) => f.write_str(m),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Probe {
    NotInstalled { detail: String },
    Running { attempt: u32 },
    Ready,
    Failed { attempt: u32, error: ProbeError, retry_at: Instant },
    GaveUp { attempts: u32, error: ProbeError },
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProbeSchedule {
    /// Attempt `n` waits `timeouts[n - 1]`; the last value repeats.
    pub timeouts: Vec<Duration>,
    /// After failed attempt `n`, the next starts `backoff[n - 1]` later; the last value repeats.
    pub backoff: Vec<Duration>,
    pub max_attempts: u32,
    pub hello_hold: Duration,
}

impl Default for ProbeSchedule {
    fn default() -> Self {
        let s = Duration::from_secs;
        Self { timeouts: vec![s(30), s(30), s(60)], backoff: vec![s(2), s(5), s(15), s(60), s(300), s(300), s(300)], max_attempts: 8, hello_hold: s(15) }
    }
}

impl ProbeSchedule {
    /// `serve --probe-timeouts <ms,ms,…>`: replaces `timeouts` only; each value at least 1 ms.
    pub fn with_timeouts(mut self, list: &str) -> Result<Self, String> {
        let t: Vec<Duration> = list.split(',').map(|v| v.trim().parse::<u64>().ok().filter(|ms| *ms >= 1).map(Duration::from_millis).ok_or_else(|| format!("--probe-timeouts takes milliseconds of at least 1, not {v:?}"))).collect::<Result<_, _>>()?;
        if t.is_empty() {
            return Err("--probe-timeouts needs at least one value".into());
        }
        self.timeouts = t;
        Ok(self)
    }

    fn pick(list: &[Duration], attempt: u32) -> Duration {
        list.get(attempt.saturating_sub(1) as usize).or(list.last()).copied().unwrap_or_default()
    }

    pub fn timeout(&self, attempt: u32) -> Duration {
        Self::pick(&self.timeouts, attempt)
    }

    pub fn backoff(&self, attempt: u32) -> Duration {
        Self::pick(&self.backoff, attempt)
    }

    /// The state after attempt `attempt` ended with `result` at `now`.
    pub fn after(&self, attempt: u32, result: Result<(), ProbeError>, now: Instant) -> Probe {
        match result {
            Ok(()) => Probe::Ready,
            Err(error @ ProbeError::Unsupported(_)) => Probe::GaveUp { attempts: attempt, error },
            Err(error) if attempt < self.max_attempts => Probe::Failed { attempt, error, retry_at: now + self.backoff(attempt) },
            Err(error) => Probe::GaveUp { attempts: attempt, error },
        }
    }
}

/// `x.y.z` from `claude --version` (`2.1.318 (Claude Code)`).
fn semver(v: &str) -> Option<(u64, u64, u64)> {
    let mut it = v.split('.').map(|p| p.parse::<u64>().ok());
    let t = (it.next()??, it.next()??, it.next()??);
    it.next().is_none().then_some(t)
}

pub fn claude_supported(version: &str) -> Result<(), ProbeError> {
    let fmt = |(a, b, c): (u64, u64, u64)| format!("{a}.{b}.{c}");
    match semver(version) {
        Some(v) if (CLAUDE_CLI_FLOOR..CLAUDE_CLI_CEILING).contains(&v) => Ok(()),
        _ => Err(ProbeError::Unsupported(format!(
            "Claude Code {version} is not supported by this build (needs >= {}, < {})",
            fmt(CLAUDE_CLI_FLOOR),
            fmt(CLAUDE_CLI_CEILING)
        ))),
    }
}

struct Slot {
    base: HarnessInfo,
    probe: Probe,
    /// What a broken harness says, kept across the next attempt's `Running`.
    detail: Option<String>,
}

impl Slot {
    fn view(&self) -> HarnessInfo {
        let mut h = self.base.clone();
        match &self.probe {
            Probe::NotInstalled { detail } => (h.state, h.detail) = (HarnessState::NotInstalled, Some(detail.clone())),
            Probe::Ready => (h.state, h.detail) = (HarnessState::Ready, None),
            _ => (h.state, h.detail) = (HarnessState::Broken, Some(self.detail.clone().unwrap_or_else(|| "starting".into()))),
        }
        h.probe = match &self.probe {
            Probe::NotInstalled { .. } | Probe::Ready => None,
            Probe::Running { attempt } => Some(HarnessProbe { attempt: attempt - 1, next_at: (*attempt > 1).then(|| wall(Instant::now())), last_error: self.detail.clone() }),
            Probe::Failed { attempt, error, retry_at } => Some(HarnessProbe { attempt: *attempt, next_at: Some(wall(*retry_at)), last_error: Some(error.to_string()) }),
            Probe::GaveUp { attempts, error } => Some(HarnessProbe { attempt: *attempts, next_at: None, last_error: Some(error.to_string()) }),
        };
        h
    }
}

/// An `Instant` as RFC 3339 wall-clock time, for `HarnessProbe.next_at`.
fn wall(at: Instant) -> String {
    let now = Instant::now();
    let t = time::OffsetDateTime::now_utc();
    let t = if at >= now { t + (at - now) } else { t - (now - at) };
    t.replace_nanosecond(0).unwrap_or(t).format(&time::format_description::well_known::Rfc3339).expect("utc formats")
}

struct Inner {
    slots: Mutex<Vec<Slot>>,
    infos: watch::Sender<Vec<HarnessInfo>>,
    /// How many harnesses have left their first `Running`.
    first_done: watch::Sender<usize>,
}

impl Inner {
    fn set(&self, i: usize, probe: Probe, sched: &ProbeSchedule) {
        let mut slots = self.slots.lock().unwrap_or_else(PoisonError::into_inner);
        let s = &mut slots[i];
        let first = matches!(s.probe, Probe::Running { attempt: 1 }) && !matches!(probe, Probe::Running { .. });
        s.detail = match &probe {
            Probe::Failed { attempt, error, .. } => Some(format!("probe attempt {attempt} failed: {error}; retrying in {} s", sched.backoff(*attempt).as_secs_f32())),
            Probe::GaveUp { error: e @ ProbeError::Unsupported(_), .. } => Some(e.to_string()),
            Probe::GaveUp { attempts, error } => Some(format!("gave up after {attempts} attempts: {error}; restart the node to retry")),
            _ => s.detail.take(),
        };
        s.probe = probe;
        let view = s.view();
        let now: Vec<HarnessInfo> = slots.iter().map(Slot::view).collect();
        drop(slots);
        self.infos.send_if_modified(|cur| {
            if *cur == now {
                return false;
            }
            eprintln!("serve: harness {} {:?} {}", view.id, view.state, view.detail.as_deref().unwrap_or(""));
            *cur = now;
            true
        });
        if first {
            self.first_done.send_modify(|n| *n += 1);
        }
    }
}

#[derive(Clone)]
pub struct Prober(Arc<Inner>);

fn profiles() -> Vec<&'static Profile> {
    PROFILES.iter().filter(|p| p.id != "test-panic").collect()
}

fn slots(profiles: &[&'static Profile], paths: &HarnessPaths, models: &[String], tmp: &Path, missing: &[(&str, String)]) -> Vec<Slot> {
    profiles
        .iter()
        .map(|p| {
            let base = info(p, paths, models, tmp);
            let probe = match missing.iter().find(|(id, _)| *id == p.id) {
                Some((_, why)) => Probe::NotInstalled { detail: why.clone() },
                None if base.state == HarnessState::NotInstalled => Probe::NotInstalled { detail: base.detail.clone().unwrap_or_default() },
                None => Probe::Running { attempt: 1 },
            };
            Slot { base, probe, detail: None }
        })
        .collect()
}

impl Prober {
    /// Starts every harness's probe. `tmp` holds each attempt's home (`probe-<id>-<n>`), removed
    /// after the attempt; leftovers of an earlier run are removed first. `missing` names harnesses
    /// that are not installed whatever the tree holds, with why (`--claude-bin none`).
    pub fn start(paths: HarnessPaths, models: &[String], sched: ProbeSchedule, tmp: &Path, missing: &[(&str, String)]) -> Prober {
        let _ = std::fs::create_dir_all(tmp);
        for e in std::fs::read_dir(tmp).into_iter().flatten().flatten() {
            if e.file_name().to_string_lossy().starts_with("probe-") {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
        let profiles = profiles();
        let slots = slots(&profiles, &paths, models, tmp, missing);
        let running: Vec<usize> = slots.iter().enumerate().filter(|(_, s)| matches!(s.probe, Probe::Running { .. })).map(|(i, _)| i).collect();
        let infos = watch::Sender::new(slots.iter().map(Slot::view).collect());
        let first_done = watch::Sender::new(slots.len() - running.len());
        let inner = Arc::new(Inner { slots: Mutex::new(slots), infos, first_done });
        let sched = Arc::new(sched);
        for i in running {
            let (inner, sched, paths, tmp, p) = (inner.clone(), sched.clone(), paths.clone(), tmp.to_path_buf(), profiles[i]);
            tokio::spawn(async move {
                let version = inner.slots.lock().unwrap_or_else(PoisonError::into_inner)[i].base.version.clone();
                let mut n = 1;
                loop {
                    inner.set(i, Probe::Running { attempt: n }, &sched);
                    let r = attempt(p, &paths, &version, &tmp, n, sched.timeout(n)).await;
                    let next = sched.after(n, r, Instant::now());
                    inner.set(i, next.clone(), &sched);
                    let Probe::Failed { retry_at, .. } = next else { return };
                    tokio::time::sleep_until(retry_at).await;
                    n += 1;
                }
            });
        }
        Prober(inner)
    }

    /// Installed or not, with no probe run: `ready` here means only "installed".
    pub fn installed(paths: &HarnessPaths, models: &[String], tmp: &Path, missing: &[(&str, String)]) -> Vec<HarnessInfo> {
        slots(&profiles(), paths, models, tmp, missing).into_iter().map(|s| if matches!(s.probe, Probe::NotInstalled { .. }) { s.view() } else { s.base }).collect()
    }

    pub fn infos(&self) -> Vec<HarnessInfo> {
        self.0.infos.borrow().clone()
    }

    /// Changes of `infos`, one per change of what `hello` would say.
    pub fn subscribe(&self) -> watch::Receiver<Vec<HarnessInfo>> {
        self.0.infos.subscribe()
    }

    /// Waits until every harness has left its first attempt, or `hold` passed.
    pub async fn hold(&self, hold: Duration) {
        let total = self.0.slots.lock().unwrap_or_else(PoisonError::into_inner).len();
        let mut rx = self.0.first_done.subscribe();
        let _ = tokio::time::timeout(hold, rx.wait_for(|n| *n >= total)).await;
    }

    /// Waits until no harness will change again (`harnesses`, with one attempt each).
    pub async fn settled(&self) -> Vec<HarnessInfo> {
        loop {
            let done = self.0.slots.lock().unwrap_or_else(PoisonError::into_inner).iter().all(|s| matches!(s.probe, Probe::Ready | Probe::NotInstalled { .. } | Probe::GaveUp { .. }));
            if done {
                return self.infos();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// One attempt: the version range for `claude-code`, then ACP `initialize` (and for
/// `claude-code` a throwaway `session/new`, which starts the user's CLI) within `timeout`, in a
/// fresh home that is removed once the attempt's process group is dead.
async fn attempt(p: &Profile, paths: &HarnessPaths, version: &str, tmp: &Path, n: u32, timeout: Duration) -> Result<(), ProbeError> {
    if p.id == "claude-code" {
        claude_supported(version)?;
    }
    let home = tmp.join(format!("probe-{}-{n}", p.id));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).map_err(|e| ProbeError::Spawn(format!("probe home: {e}")))?;
    let r = in_home(p, paths, &home, timeout).await;
    let _ = std::fs::remove_dir_all(&home);
    r
}

async fn in_home(p: &Profile, paths: &HarnessPaths, home: &Path, timeout: Duration) -> Result<(), ProbeError> {
    let id = alethio_protocol::HarnessId::parse(p.id).expect("valid");
    let token = SessionToken::mint();
    let node_env = |k: &str| std::env::var(k).ok();
    let input = LaunchInput {
        harness: &id,
        model: "probe",
        effort: None,
        source: crate::auth::Resolved::Gateway,
        paths,
        home,
        cwd: home,
        local: "http://127.0.0.1:9",
        token: &token,
        proxy_env: ProxyEnv::Drop,
        node_env: &node_env,
        floor: ApprovalFloor::None,
        context_window: None,
        sandboxed: false,
        plan_models: &[],
    };
    let l = launch(&input).map_err(|e| ProbeError::Spawn(e.to_string()))?;
    let _ = std::fs::create_dir_all(home.join(super::SESSION_TMP));
    for f in &l.home_files {
        let path = home.join(&f.path);
        let _ = std::fs::create_dir_all(path.parent().expect("has parent"));
        let _ = std::fs::write(path, &f.content);
    }
    let session_new = (p.id == "claude-code").then(|| json!({"cwd": home, "mcpServers": []}));
    acp_check(l.spec, session_new, timeout).await
}

async fn acp_check(spec: crate::process::LaunchSpec, session_new: Option<Value>, timeout: Duration) -> Result<(), ProbeError> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let mut spawned = crate::process::spawn(&spec, std::process::Stdio::null()).map_err(|e| ProbeError::Spawn(format!("spawn {}: {e}", spec.program.display())))?;
    let mut stdin = spawned.child.stdin.take().expect("piped");
    let stdout = spawned.child.stdout.take().expect("piped");
    let run = async {
        let mut lines = BufReader::new(stdout).lines();
        let mut call = async |id: u64, method: &str, params: Value| -> Result<(), ProbeError> {
            let req = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
            stdin.write_all(format!("{req}\n").as_bytes()).await.map_err(|e| ProbeError::Exited(format!("{method}: {e}")))?;
            while let Some(line) = lines.next_line().await.map_err(|e| ProbeError::Exited(e.to_string()))? {
                if let Ok(v) = serde_json::from_str::<Value>(&line)
                    && v["id"] == id
                {
                    return if v.get("result").is_some() { Ok(()) } else { Err(ProbeError::Protocol(format!("{method}: {}", v["error"]))) };
                }
            }
            Err(ProbeError::Exited(format!("adapter exited before answering {method}")))
        };
        call(1, "initialize", json!({"protocolVersion": 1, "clientCapabilities": {}})).await?;
        if let Some(params) = session_new {
            call(2, "session/new", params).await?;
        }
        Ok(())
    };
    let r = tokio::time::timeout(timeout, run).await.unwrap_or(Err(ProbeError::Timeout(timeout)));
    crate::process::kill_group(spawned.pgid);
    let _ = spawned.child.wait().await;
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_schedule_is_eight_attempts_over_about_seventeen_minutes() {
        let s = ProbeSchedule::default();
        assert_eq!(s.max_attempts, 8);
        let waits: Duration = (1..s.max_attempts).map(|n| s.backoff(n)).sum();
        assert_eq!(waits, Duration::from_secs(2 + 5 + 15 + 60 + 300 * 3));
        assert_eq!((s.timeout(1), s.timeout(2), s.timeout(3), s.timeout(7)), (Duration::from_secs(30), Duration::from_secs(30), Duration::from_secs(60), Duration::from_secs(60)));
        assert_eq!(s.hello_hold, Duration::from_secs(15));
    }

    #[test]
    fn every_error_retries_until_the_last_attempt_except_unsupported() {
        let s = ProbeSchedule::default();
        let now = Instant::now();
        let e = ProbeError::Timeout(Duration::from_secs(30));
        assert_eq!(s.after(1, Err(e.clone()), now), Probe::Failed { attempt: 1, error: e.clone(), retry_at: now + Duration::from_secs(2) });
        assert_eq!(s.after(8, Err(e.clone()), now), Probe::GaveUp { attempts: 8, error: e });
        assert_eq!(s.after(3, Ok(()), now), Probe::Ready);
        let u = ProbeError::Unsupported("old".into());
        assert_eq!(s.after(1, Err(u.clone()), now), Probe::GaveUp { attempts: 1, error: u });
    }

    #[test]
    fn probe_timeouts_take_positive_milliseconds() {
        let s = ProbeSchedule::default().with_timeouts("200, 5000").unwrap();
        assert_eq!(s.timeouts, [Duration::from_millis(200), Duration::from_millis(5000)]);
        for bad in ["", "0", "1,x", "-5"] {
            assert!(ProbeSchedule::default().with_timeouts(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn claude_versions_in_the_range_are_supported() {
        assert!(claude_supported("2.1.316").is_ok());
        assert!(claude_supported("2.1.318").is_ok());
        assert!(claude_supported("2.9.0").is_ok());
        for v in ["2.1.315", "3.0.0", "1.9.9", "false", "2.1", "2.1.318-beta", "missing"] {
            let Err(ProbeError::Unsupported(m)) = claude_supported(v) else { panic!("{v} accepted") };
            assert_eq!(m, format!("Claude Code {v} is not supported by this build (needs >= 2.1.316, < 3.0.0)"));
        }
    }
}
