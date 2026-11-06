//! One sidecar's lifecycle as a pure transition function. The supervisor thread feeds it events
//! and performs the actions it returns; nothing else changes a sidecar's state.
//!
//! `Phase` is the shell-local state with monotonic deadlines; `view` projects it to the
//! protocol's `SidecarState`, whose times are wall-clock strings.

use std::collections::VecDeque;
use std::time::{Duration, Instant, SystemTime};

use alethio_protocol::{ExitInfo, SidecarState};

#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// Start a stopped sidecar (boot).
    Start,
    Spawned(u32),
    SpawnFailed(String),
    Healthy,
    HealthFailed,
    Exited(ExitInfo),
    /// A scheduled deadline may have passed; `step` checks it against `now`.
    Tick,
    /// Stop and start again with the current spec: a pairing code, a LAN address, a new epoch.
    Restart,
    /// The setup window's Retry on a sidecar that gave up.
    Retry,
    Quit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Spawn,
    /// SIGTERM to the guard, which stops its group and SIGKILLs it after the grace.
    Terminate,
    /// SIGKILL to the whole process group.
    KillGroup,
    ScheduleTick(Instant),
    Publish,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Then {
    Stop,
    Start,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    Stopped,
    Starting { misses: u32 },
    Healthy { since: Instant, misses: u32 },
    Backoff { attempt: u32, until: Instant },
    Stopping { deadline: Instant, then: Then, killed: bool },
    Failed { reason: String },
}

#[derive(Clone, Debug)]
pub struct RestartPolicy {
    /// Delay before restart `n` (1-based) is `backoff[min(n, 7) - 1]`; the last repeats.
    pub backoff: [Duration; 7],
    /// Healthy this long resets the attempt count and the crash window.
    pub healthy_reset: Duration,
    /// This many crashes within the window is `Failed`, with a Retry button.
    pub give_up: (u32, Duration),
    /// Consecutive failed health checks that count as a crash; 0 means no health check.
    pub health_misses: u32,
    /// The guard's grace between SIGTERM and SIGKILL of the group.
    pub stop_grace: Duration,
}

/// How long after the guard's grace the shell itself SIGKILLs the group.
pub const KILL_MARGIN: Duration = Duration::from_secs(1);

impl RestartPolicy {
    fn base(stop_grace: Duration, health_misses: u32) -> Self {
        let ms = Duration::from_millis;
        RestartPolicy {
            backoff: [ms(250), ms(500), ms(1000), ms(2000), ms(5000), ms(10_000), ms(30_000)],
            healthy_reset: Duration::from_secs(60),
            give_up: (10, Duration::from_secs(120)),
            health_misses,
            stop_grace,
        }
    }

    pub fn workerd() -> Self {
        Self::base(Duration::from_secs(2), 3)
    }

    pub fn node() -> Self {
        Self::base(Duration::from_secs(5), 0)
    }

    pub fn delay(&self, attempt: u32) -> Duration {
        self.backoff[(attempt.max(1) as usize - 1).min(self.backoff.len() - 1)]
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Attempts {
    /// Crashes since the last reset; the current backoff attempt.
    pub count: u32,
    crashes: VecDeque<Instant>,
    /// Every spawn after the first, crash or requested.
    pub restarts: u32,
    spawned_once: bool,
}

impl Attempts {
    fn reset(&mut self) {
        self.count = 0;
        self.crashes.clear();
    }

    fn spawn(&mut self) -> Action {
        if self.spawned_once {
            self.restarts += 1;
        }
        self.spawned_once = true;
        Action::Spawn
    }
}

pub fn describe_exit(e: &ExitInfo) -> String {
    match (e.code, e.signal) {
        (Some(c), _) => format!("exit status {c}"),
        (None, Some(s)) => format!("killed by signal {s}"),
        _ => "exited".into(),
    }
}

pub fn step(p: &Phase, a: &mut Attempts, e: Event, policy: &RestartPolicy, now: Instant) -> (Phase, Vec<Action>) {
    use Action::*;
    use Phase::*;
    let stopping = |then| (Stopping { deadline: now + policy.stop_grace + KILL_MARGIN, then, killed: false }, vec![Terminate, ScheduleTick(now + policy.stop_grace + KILL_MARGIN), Publish]);
    let unchanged = (p.clone(), vec![]);
    match (p, e) {
        (Stopped, Event::Start | Event::Restart) => (Starting { misses: 0 }, vec![a.spawn(), Publish]),
        (Stopped, Event::Quit) => (Stopped, vec![]),

        (Starting { .. }, Event::Spawned(_)) => (Starting { misses: 0 }, vec![Publish]),
        (Starting { .. }, Event::Healthy) => (Healthy { since: now, misses: 0 }, vec![ScheduleTick(now + policy.healthy_reset), Publish]),
        (Healthy { since, .. }, Event::Healthy) => (Healthy { since: *since, misses: 0 }, vec![]),
        (Starting { misses }, Event::HealthFailed) => health_failed(Starting { misses: misses + 1 }, misses + 1, policy),
        (Healthy { since, misses }, Event::HealthFailed) => health_failed(Healthy { since: *since, misses: misses + 1 }, misses + 1, policy),
        (Starting { .. }, Event::SpawnFailed(why)) => crashed(a, why, policy, now),
        (Starting { .. }, Event::Exited(x)) => crashed(a, describe_exit(&x), policy, now),
        (Healthy { since, .. }, Event::Exited(x)) => {
            if now.duration_since(*since) >= policy.healthy_reset {
                a.reset();
            }
            crashed(a, describe_exit(&x), policy, now)
        }
        (Healthy { since, .. }, Event::Tick) if now.duration_since(*since) >= policy.healthy_reset => {
            a.reset();
            unchanged
        }
        (Starting { .. } | Healthy { .. }, Event::Restart) => stopping(Then::Start),
        (Starting { .. } | Healthy { .. }, Event::Quit) => stopping(Then::Stop),

        (Backoff { until, .. }, Event::Tick) if now >= *until => (Starting { misses: 0 }, vec![a.spawn(), Publish]),
        (Backoff { .. }, Event::Restart) => (Starting { misses: 0 }, vec![a.spawn(), Publish]),
        (Backoff { .. } | Failed { .. }, Event::Quit) => (Stopped, vec![Publish]),

        (Stopping { then, .. }, Event::Exited(_) | Event::SpawnFailed(_)) => match then {
            Then::Stop => (Stopped, vec![KillGroup, Publish]),
            Then::Start => (Starting { misses: 0 }, vec![KillGroup, a.spawn(), Publish]),
        },
        (Stopping { deadline, then, killed: false }, Event::Tick) if now >= *deadline => (Stopping { deadline: *deadline, then: *then, killed: true }, vec![KillGroup]),
        (Stopping { deadline, killed, .. }, Event::Restart) => (Stopping { deadline: *deadline, then: Then::Start, killed: *killed }, vec![]),
        (Stopping { deadline, killed, .. }, Event::Quit) => (Stopping { deadline: *deadline, then: Then::Stop, killed: *killed }, vec![]),

        (Failed { .. }, Event::Retry | Event::Restart) => {
            a.reset();
            (Starting { misses: 0 }, vec![a.spawn(), Publish])
        }

        _ => unchanged,
    }
}

fn health_failed(next: Phase, misses: u32, policy: &RestartPolicy) -> (Phase, Vec<Action>) {
    if policy.health_misses > 0 && misses >= policy.health_misses {
        let reset = match next {
            Phase::Starting { .. } => Phase::Starting { misses: 0 },
            Phase::Healthy { since, .. } => Phase::Healthy { since, misses: 0 },
            other => other,
        };
        (reset, vec![Action::KillGroup])
    } else {
        (next, vec![])
    }
}

fn crashed(a: &mut Attempts, why: String, policy: &RestartPolicy, now: Instant) -> (Phase, Vec<Action>) {
    let (limit, window) = policy.give_up;
    a.crashes.push_back(now);
    while a.crashes.front().is_some_and(|t| now.duration_since(*t) > window) {
        a.crashes.pop_front();
    }
    if a.crashes.len() as u32 >= limit {
        let reason = format!("{} crashes within {} s; last: {why}", a.crashes.len(), window.as_secs());
        return (Phase::Failed { reason }, vec![Action::KillGroup, Action::Publish]);
    }
    a.count += 1;
    let until = now + policy.delay(a.count);
    (Phase::Backoff { attempt: a.count, until }, vec![Action::KillGroup, Action::ScheduleTick(until), Action::Publish])
}

/// The protocol view of a phase. `wall` and `mono` are the same moment on the two clocks.
pub fn view(p: &Phase, mono: Instant, wall: SystemTime) -> SidecarState {
    match p {
        Phase::Stopped => SidecarState::Stopped,
        Phase::Starting { .. } => SidecarState::Starting,
        Phase::Healthy { .. } => SidecarState::Healthy,
        Phase::Backoff { attempt, until } => SidecarState::Backoff { attempt: *attempt, retry_at: crate::rfc3339(wall + until.saturating_duration_since(mono)) },
        Phase::Stopping { .. } => SidecarState::Stopping,
        Phase::Failed { reason } => SidecarState::Failed { reason: reason.clone() },
    }
}

/// Whether the process is meant to be running in this phase (the runner holds a child).
pub fn runs(p: &Phase) -> bool {
    matches!(p, Phase::Starting { .. } | Phase::Healthy { .. } | Phase::Stopping { .. })
}
