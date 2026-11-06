use std::time::{Duration, Instant, SystemTime};

use alethio_desktop::sidecar::{Action, Attempts, Event, KILL_MARGIN, Phase, RestartPolicy, Then, step, view};
use alethio_protocol::{ExitInfo, SidecarState};

fn exit() -> ExitInfo {
    ExitInfo { code: Some(1), signal: None, at: "2026-11-06T00:00:00Z".into() }
}

fn events() -> Vec<(&'static str, Event)> {
    vec![
        ("start", Event::Start),
        ("spawned", Event::Spawned(7)),
        ("spawn_failed", Event::SpawnFailed("x".into())),
        ("healthy", Event::Healthy),
        ("health_failed", Event::HealthFailed),
        ("exited", Event::Exited(exit())),
        ("tick", Event::Tick),
        ("restart", Event::Restart),
        ("retry", Event::Retry),
        ("quit", Event::Quit),
    ]
}

#[test]
fn every_state_event_pair() {
    use Action::*;
    let p = RestartPolicy::workerd();
    let now = Instant::now() + Duration::from_secs(1000);
    let since = now - Duration::from_secs(10);
    let due = now - Duration::from_millis(1);
    let stop_at = now + p.stop_grace + KILL_MARGIN;
    let backoff1 = Phase::Backoff { attempt: 1, until: now + Duration::from_millis(250) };
    let crash = (backoff1.clone(), vec![KillGroup, ScheduleTick(now + Duration::from_millis(250)), Publish]);
    let stopping = |then| (Phase::Stopping { deadline: stop_at, then, killed: false }, vec![Terminate, ScheduleTick(stop_at), Publish]);
    let starting = (Phase::Starting { misses: 0 }, vec![Spawn, Publish]);

    let stopped = Phase::Stopped;
    let start = Phase::Starting { misses: 0 };
    let healthy = Phase::Healthy { since, misses: 0 };
    let backoff = Phase::Backoff { attempt: 1, until: due };
    let stop = Phase::Stopping { deadline: due, then: Then::Start, killed: false };
    let failed = Phase::Failed { reason: "r".into() };
    let same = |ph: &Phase| (ph.clone(), vec![]);

    type Row<'a> = (&'a Phase, [(Phase, Vec<Action>); 10]);
    let table: Vec<Row> = vec![
        (&stopped, [starting.clone(), same(&stopped), same(&stopped), same(&stopped), same(&stopped), same(&stopped), same(&stopped), starting.clone(), same(&stopped), same(&stopped)]),
        (
            &start,
            [
                same(&start),
                (start.clone(), vec![Publish]),
                crash.clone(),
                (Phase::Healthy { since: now, misses: 0 }, vec![ScheduleTick(now + p.healthy_reset), Publish]),
                (Phase::Starting { misses: 1 }, vec![]),
                crash.clone(),
                same(&start),
                stopping(Then::Start),
                same(&start),
                stopping(Then::Stop),
            ],
        ),
        (
            &healthy,
            [
                same(&healthy),
                same(&healthy),
                same(&healthy),
                same(&healthy),
                (Phase::Healthy { since, misses: 1 }, vec![]),
                crash.clone(),
                same(&healthy),
                stopping(Then::Start),
                same(&healthy),
                stopping(Then::Stop),
            ],
        ),
        (
            &backoff,
            [same(&backoff), same(&backoff), same(&backoff), same(&backoff), same(&backoff), same(&backoff), starting.clone(), starting.clone(), same(&backoff), (Phase::Stopped, vec![Publish])],
        ),
        (
            &stop,
            [
                same(&stop),
                same(&stop),
                (Phase::Starting { misses: 0 }, vec![KillGroup, Spawn, Publish]),
                same(&stop),
                same(&stop),
                (Phase::Starting { misses: 0 }, vec![KillGroup, Spawn, Publish]),
                (Phase::Stopping { deadline: due, then: Then::Start, killed: true }, vec![KillGroup]),
                same(&stop),
                same(&stop),
                (Phase::Stopping { deadline: due, then: Then::Stop, killed: false }, vec![]),
            ],
        ),
        (&failed, [same(&failed), same(&failed), same(&failed), same(&failed), same(&failed), same(&failed), same(&failed), starting.clone(), starting.clone(), (Phase::Stopped, vec![Publish])]),
    ];
    let mut checked = 0;
    for (phase, expected) in table {
        for ((name, e), want) in events().into_iter().zip(expected) {
            let mut a = Attempts::default();
            let got = step(phase, &mut a, e, &p, now);
            assert_eq!(got, want, "{phase:?} + {name}");
            checked += 1;
        }
    }
    assert_eq!(checked, 60);
}

#[test]
fn stopping_then_stop_ends_stopped_and_kills_the_group() {
    let p = RestartPolicy::node();
    let now = Instant::now();
    let s = Phase::Stopping { deadline: now, then: Then::Stop, killed: false };
    assert_eq!(step(&s, &mut Attempts::default(), Event::Exited(exit()), &p, now), (Phase::Stopped, vec![Action::KillGroup, Action::Publish]));
}

/// Crashes on every spawn, advancing a fake clock by each backoff; returns the delays seen.
fn crash_loop(p: &RestartPolicy, a: &mut Attempts, mut now: Instant, n: usize) -> (Vec<Duration>, Phase, Instant) {
    let mut phase = step(&Phase::Stopped, a, Event::Start, p, now).0;
    let mut delays = vec![];
    for _ in 0..n {
        let (next, _) = step(&phase, a, Event::Exited(exit()), p, now);
        phase = next;
        match &phase {
            Phase::Backoff { until, .. } => {
                delays.push(*until - now);
                now = *until;
                phase = step(&phase, a, Event::Tick, p, now).0;
                assert_eq!(phase, Phase::Starting { misses: 0 });
            }
            _ => break,
        }
    }
    (delays, phase, now)
}

#[test]
fn backoff_follows_the_policy_and_resets_after_60_s_healthy() {
    let p = RestartPolicy::workerd();
    let ms = Duration::from_millis;
    let mut a = Attempts::default();
    let (delays, phase, now) = crash_loop(&p, &mut a, Instant::now(), 8);
    assert_eq!(delays, [ms(250), ms(500), ms(1000), ms(2000), ms(5000), ms(10_000), ms(30_000), ms(30_000)]);
    assert_eq!(a.restarts, 8);

    let (phase, _) = step(&phase, &mut a, Event::Healthy, &p, now);
    let (phase, _) = step(&phase, &mut a, Event::Tick, &p, now + Duration::from_secs(59));
    assert_eq!(a.count, 8, "59 s healthy is not enough");
    let (phase, _) = step(&phase, &mut a, Event::Tick, &p, now + Duration::from_secs(60));
    assert_eq!(a.count, 0);
    let (next, _) = step(&phase, &mut a, Event::Exited(exit()), &p, now + Duration::from_secs(61));
    assert!(matches!(next, Phase::Backoff { attempt: 1, until } if until == now + Duration::from_secs(61) + ms(250)));
}

#[test]
fn a_crash_after_60_s_healthy_restarts_the_count_even_without_a_tick() {
    let p = RestartPolicy::workerd();
    let mut a = Attempts::default();
    let (_, phase, now) = crash_loop(&p, &mut a, Instant::now(), 5);
    let (phase, _) = step(&phase, &mut a, Event::Healthy, &p, now);
    let (next, _) = step(&phase, &mut a, Event::Exited(exit()), &p, now + Duration::from_secs(61));
    assert!(matches!(next, Phase::Backoff { attempt: 1, .. }), "{next:?}");
}

#[test]
fn ten_crashes_in_120_s_is_failed() {
    let p = RestartPolicy::workerd();
    let mut a = Attempts::default();
    let t0 = Instant::now();
    let (delays, phase, now) = crash_loop(&p, &mut a, t0, 20);
    assert_eq!(delays.len(), 9, "the 10th crash gives up");
    assert!(now - t0 < Duration::from_secs(120));
    match &phase {
        Phase::Failed { reason } => assert!(reason.starts_with("10 crashes within 120 s"), "{reason}"),
        other => panic!("{other:?}"),
    }
    let (after, actions) = step(&phase, &mut a, Event::Tick, &p, now + Duration::from_secs(600));
    assert_eq!((after.clone(), actions), (phase.clone(), vec![]), "a failed sidecar is never respawned on its own");
    let (retried, actions) = step(&phase, &mut a, Event::Retry, &p, now);
    assert_eq!(retried, Phase::Starting { misses: 0 });
    assert_eq!(actions, vec![Action::Spawn, Action::Publish]);
    assert_eq!(a.count, 0);
}

#[test]
fn crashes_spread_over_more_than_120_s_do_not_give_up() {
    let p = RestartPolicy::workerd();
    let mut a = Attempts::default();
    let mut now = Instant::now();
    let mut phase = Phase::Starting { misses: 0 };
    for _ in 0..12 {
        now += Duration::from_secs(15);
        phase = step(&phase, &mut a, Event::Exited(exit()), &p, now).0;
        let Phase::Backoff { until, .. } = phase else { panic!("{phase:?}") };
        now = until;
        phase = step(&phase, &mut a, Event::Tick, &p, now).0;
    }
    assert_eq!(phase, Phase::Starting { misses: 0 });
}

#[test]
fn three_missed_health_checks_kill_and_restart_workerd() {
    let p = RestartPolicy::workerd();
    let mut a = Attempts::default();
    let now = Instant::now();
    let mut phase = Phase::Healthy { since: now, misses: 0 };
    for i in 1..=2 {
        let (next, actions) = step(&phase, &mut a, Event::HealthFailed, &p, now);
        assert_eq!(actions, vec![], "miss {i}");
        phase = next;
    }
    let (next, actions) = step(&phase, &mut a, Event::HealthFailed, &p, now);
    assert_eq!(actions, vec![Action::KillGroup]);
    let (next, _) = step(&next, &mut a, Event::Exited(ExitInfo { code: None, signal: Some(9), at: String::new() }), &p, now);
    let Phase::Backoff { until, .. } = next else { panic!("{next:?}") };
    let (next, actions) = step(&next, &mut a, Event::Tick, &p, until);
    assert_eq!(next, Phase::Starting { misses: 0 });
    assert_eq!(actions, vec![Action::Spawn, Action::Publish]);
}

#[test]
fn a_healthy_check_clears_misses() {
    let p = RestartPolicy::workerd();
    let now = Instant::now();
    let mut a = Attempts::default();
    let s = Phase::Healthy { since: now, misses: 2 };
    let (s, _) = step(&s, &mut a, Event::Healthy, &p, now);
    let (_, actions) = step(&s, &mut a, Event::HealthFailed, &p, now);
    assert_eq!(actions, vec![]);
}

#[test]
fn the_node_has_no_health_misses() {
    let p = RestartPolicy::node();
    let now = Instant::now();
    let mut s = Phase::Healthy { since: now, misses: 0 };
    for _ in 0..10 {
        let (next, actions) = step(&s, &mut Attempts::default(), Event::HealthFailed, &p, now);
        assert_eq!(actions, vec![]);
        s = next;
    }
}

#[test]
fn quit_during_backoff_never_respawns() {
    let p = RestartPolicy::workerd();
    let now = Instant::now();
    let mut a = Attempts::default();
    let (s, _) = step(&Phase::Backoff { attempt: 2, until: now }, &mut a, Event::Quit, &p, now);
    assert_eq!(s, Phase::Stopped);
    assert_eq!(step(&s, &mut a, Event::Tick, &p, now + Duration::from_secs(60)), (Phase::Stopped, vec![]));
}

#[test]
fn view_maps_backoff_to_a_wall_clock_retry_time() {
    let mono = Instant::now();
    let wall = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
    let v = view(&Phase::Backoff { attempt: 3, until: mono + Duration::from_secs(2) }, mono, wall);
    assert_eq!(v, SidecarState::Backoff { attempt: 3, retry_at: "2027-01-15T08:00:02Z".into() });
    assert_eq!(view(&Phase::Failed { reason: "r".into() }, mono, wall), SidecarState::Failed { reason: "r".into() });
}
