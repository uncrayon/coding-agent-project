//! Boot, supervision and pairing against the fake sidecars in `common`.

mod common;

use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alethio_desktop::app::{BootStep, PairOutcome};
use alethio_desktop::sidecar::RestartPolicy;
use alethio_desktop::supervisor::{SidecarSpec, Sink, Supervisor};
use alethio_protocol::{LinkState, RunState, SidecarName, SidecarView};
use common::*;

fn ready_harness(models: &[&str]) -> alethio_protocol::HarnessInfo {
    serde_json::from_value(serde_json::json!({
        "id":"codex", "version":"1", "adapter_version":"1", "models":models,
        "efforts":[], "state":"ready", "detail":null,
        "approval_model":"escalation_only", "auth":"gateway_api_key"
    })).unwrap()
}

fn product() -> alethio_protocol::ProductInfo {
    alethio_protocol::ProductInfo { name: "Alethio".into(), identifier: "dev.alethio.test".into(), version: "0".into() }
}

#[test]
fn appearance_is_shared_by_settings_and_persists_across_relaunch() {
    use alethio_desktop::config::{Appearance, AppearanceStyle, TextSize, Spacing};
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    assert_eq!(app.appearance(), Appearance::default());
    let saved = Appearance { style: AppearanceStyle::Quiet, text_size: TextSize::Largest, spacing: Spacing::Compact };
    app.set_appearance(saved).unwrap();
    assert_eq!(app.appearance(), saved);
    quit_and_check(&app);
    drop(app);
    let again = f.app();
    again.boot(&Recorder::default()).unwrap();
    assert_eq!(again.appearance(), saved);
    quit_and_check(&again);
}

#[test]
fn a_refused_appearance_save_keeps_the_current_theme_in_memory() {
    use alethio_desktop::config::{Appearance, Theme};
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    let path = app.dirs.config_file();
    let saved = std::fs::read(&path).unwrap();
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(app.set_appearance(Appearance::classic(Theme::Light)).is_err());
    assert_eq!(app.appearance(), Appearance::default());
    std::fs::remove_dir(&path).unwrap();
    std::fs::write(&path, saved).unwrap();
    quit_and_check(&app);
}

#[test]
fn a_subscription_without_api_keys_or_phone_completes_first_run_and_relaunches_to_tasks() {
    let f = Fixture::new();
    std::fs::write(f.fake("logins-status"), r#"{"storage":"keychain","any_on":true,"logins":[{"provider":"openai","state":"signed_in","off":false,"sign_out_offered":true,"unsandboxed_live":0}]}"#).unwrap();
    let app = f.app();
    let w = Recorder::default();
    app.boot(&w).unwrap();
    assert!(w.opened.lock().unwrap()[0].1);
    assert!(!app.onboarding_complete());
    let not_ready = app.desktop_status(product());
    assert!(app.finish_onboarding(&not_ready).is_err());
    assert!(!app.onboarding_complete());
    wait_for("node link", Duration::from_secs(5), || state(&app).node.state == LinkState::Connected);
    app.status.update(|s| s.harnesses = vec![ready_harness(&[])]);
    wait_for("subscription supports the ready harness", Duration::from_secs(10), || app.desktop_status(product()).logins.iter().any(|l| !l.used_by.is_empty()));
    let status = app.desktop_status(product());
    assert!(status.keys.iter().all(|key| !key.set));
    assert!(app.onboarding_ready(&status));
    app.finish_onboarding(&status).unwrap();
    assert!(app.onboarding_complete());
    quit_and_check(&app);
    drop(app);

    let again = f.app();
    let w = Recorder::default();
    again.boot(&w).unwrap();
    assert!(!w.opened.lock().unwrap()[0].1, "completed setup goes to Tasks without a phone or API key");
    quit_and_check(&again);
}

#[test]
fn an_interrupted_first_run_remains_incomplete_and_an_api_key_needs_a_matching_ready_model() {
    let f = Fixture::new();
    std::fs::write(f.res.join("gateway-profile.json"), r#"{"models":[{"id":"deepseek-flash","provider":"deepseek"}]}"#).unwrap();
    std::fs::write(f.fake("keys"), r#"[{"provider":"deepseek","set":true,"health":"unchecked"}]"#).unwrap();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    wait_for("node link", Duration::from_secs(5), || state(&app).node.state == LinkState::Connected);
    app.status.update(|s| s.harnesses = vec![ready_harness(&["deepseek-flash"])]);
    let mut status = app.desktop_status(product());
    assert!(app.onboarding_ready(&status));
    status.harnesses[0].models = vec!["another-model".into()];
    assert!(!app.onboarding_ready(&status));
    status.harnesses[0].models = vec!["deepseek-flash".into()];
    status.keys.iter_mut().for_each(|key| key.set = key.provider.as_str() == "openrouter");
    assert!(!app.onboarding_ready(&status));
    let alethio_protocol::CredentialView::Full { device, .. } = status.credential else { panic!("fixture has full access") };
    status.credential = alethio_protocol::CredentialView::View { device: device.clone(), reason: alethio_protocol::ViewReason::Chosen };
    assert!(app.onboarding_ready(&status), "an explicitly chosen viewer can browse Tasks without a model");
    status.credential = alethio_protocol::CredentialView::View { device, reason: alethio_protocol::ViewReason::NoSecretStore { detail: "locked".into() } };
    assert!(!app.onboarding_ready(&status), "credential recovery is not silently marked complete");
    quit_and_check(&app);
    drop(app);

    let again = f.app();
    let w = Recorder::default();
    again.boot(&w).unwrap();
    assert!(w.opened.lock().unwrap()[0].1, "interrupted setup remains in the guide");
    quit_and_check(&again);
}
#[test]
fn boot_starts_both_sidecars_enrolls_once_and_opens_the_windows() {
    let f = Fixture::new();
    let app = f.app();
    let w = Recorder::default();
    app.boot(&w).unwrap();
    wait_for("both healthy", Duration::from_secs(10), || both_healthy(&app));
    wait_for("node link", Duration::from_secs(5), || state(&app).node.state == LinkState::Connected);
    assert_eq!(std::fs::read_to_string(f.fake("enrolled-codes")).unwrap().lines().count(), 1);
    let opened = w.opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0].0, "cp://localhost/", "the main window loads the shell's scheme, with no code in its URL");
    assert!(opened[0].1, "first launch opens the guide in main");
    assert!(std::fs::read_link(app.dirs.harness.join("codex")).is_ok_and(|t| t == f.res.join("harness/codex")));
    assert!(app.dirs.work.join("repos/scratch/.git").is_dir());
    for d in app.dirs.all() {
        let mode = std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(d).unwrap().permissions()) & 0o777;
        assert_eq!(mode, 0o700, "{}", d.display());
    }
    let node_log = std::fs::read_to_string(app.dirs.log("node")).unwrap();
    assert!(node_log.contains("not a status line"), "{node_log}");
    app.boot(&w).unwrap();
    assert_eq!(w.opened.lock().unwrap().len(), 1, "a second boot run opens nothing twice");
    let second = f.app().boot(&Recorder::default()).unwrap_err();
    assert!(second.is_second_instance(), "{second:?}");
    quit_and_check(&app);
    let port = app.port();
    drop(app);

    let again = f.app();
    let w2 = Recorder::default();
    again.boot(&w2).unwrap();
    assert_eq!(std::fs::read_to_string(f.fake("enrolled-codes")).unwrap().lines().count(), 1, "an enrolled node is not enrolled again");
    assert_eq!(again.port(), port, "the port is kept across launches");
    quit_and_check(&again);
}

#[test]
fn boot_rerun_after_a_failure_at_each_step_converges() {
    type Case = (BootStep, fn(&Fixture, &Recorder), fn(&Fixture));
    let cases: [Case; 5] = [
        (BootStep::Dirs, |f, _| std::fs::write(f.data.parent().unwrap(), "").unwrap(), |f| std::fs::remove_file(f.data.parent().unwrap()).unwrap()),
        (
            BootStep::Repo,
            |f, _| {
                std::fs::create_dir_all(f.data.join("work")).unwrap();
                std::fs::write(f.data.join("work/repos"), "").unwrap();
            },
            |f| std::fs::remove_file(f.data.join("work/repos")).unwrap(),
        ),
        (BootStep::Codes, |f, _| std::fs::write(f.fake("fail-codes"), "").unwrap(), |_| {}),
        (BootStep::Enroll, |f, _| std::fs::write(f.fake("fail-enroll"), "").unwrap(), |_| {}),
        (BootStep::Windows, |_, w| *w.fail_once.lock().unwrap() = true, |_| {}),
    ];
    for (step, break_it, fix_it) in cases {
        let f = Fixture::new();
        let w = Recorder::default();
        break_it(&f, &w);
        let app = f.app();
        let err = app.boot(&w).unwrap_err();
        assert_eq!(err.step, step, "{err:?}");
        fix_it(&f);
        app.boot(&w).unwrap();
        wait_for("both healthy", Duration::from_secs(10), || both_healthy(&app));
        assert_eq!(std::fs::read_to_string(f.fake("enrolled-codes")).unwrap().lines().count(), 1, "{step:?}: enrolled once");
        assert_eq!(w.opened.lock().unwrap().len(), 1, "{step:?}: windows opened once");
        let s = state(&app);
        assert_eq!(s.sidecars.len(), 2);
        assert!(s.sidecars.iter().all(|v| v.restarts <= 1 && v.last_exit.as_ref().is_none_or(|e| e.code != Some(1))), "{step:?}: no crash: {:?}", s.sidecars);
        quit_and_check(&app);
    }
}

#[test]
fn a_workerd_crash_at_first_spawn_is_restarted_within_one_boot() {
    let f = Fixture::new();
    std::fs::write(f.fake("workerd-crash-once"), "").unwrap();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    let w = sidecar(&app, SidecarName::Workerd).unwrap();
    assert_eq!(w.restarts, 1);
    assert_eq!(w.last_exit.unwrap().code, Some(1));
    quit_and_check(&app);
}

// Reads the sidecars' /proc/<pid>/environ and cmdline, which only Linux has.
#[cfg(target_os = "linux")]
#[test]
fn workerd_and_node_environments_are_exactly_the_closed_lists() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    wait_for("both healthy", Duration::from_secs(10), || both_healthy(&app));
    let w = sidecar(&app, SidecarName::Workerd).unwrap().pid.unwrap();
    let n = sidecar(&app, SidecarName::Node).unwrap().pid.unwrap();
    use alethio_desktop::stack::{NODE_ENV, WORKERD_ENV};
    let mut want_w: Vec<String> = WORKERD_ENV.iter().map(|s| s.to_string()).collect();
    want_w.sort();
    assert_eq!(environ_keys(w), want_w);
    let got_n = environ_keys(n);
    assert!(got_n.iter().all(|k| NODE_ENV.contains(&k.as_str())), "{got_n:?}");
    for pid in [w, n] {
        let env = environ(pid);
        assert!(!env.contains("sealed-secret"), "{env}");
        assert!(!cmdline(pid).iter().any(|a| a.contains("sealed-secret")));
    }
    quit_and_check(&app);
}

#[test]
fn run_state_never_holds_a_code() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    let paired = app.pair_phone().unwrap();
    if lan_address().is_some() {
        assert!(matches!(paired, PairOutcome::Pairing { .. }), "{paired:?}");
        assert!(app.phone_code().is_some());
    } else {
        assert_eq!(paired, PairOutcome::NoNetwork);
    }
    app.reset_pairing(&Recorder::default()).unwrap();
    app.status.write_now();
    let minted = std::fs::read_to_string(f.fake("minted")).unwrap();
    assert!(minted.lines().count() >= 3);
    let state_text = std::fs::read_to_string(app.dirs.state_file()).unwrap();
    let desktop_log = std::fs::read_to_string(app.dirs.log("desktop")).unwrap_or_default();
    for code in minted.lines() {
        let secret = &code[5..];
        assert!(!state_text.contains(secret), "state.json holds a code");
        assert!(!desktop_log.contains(secret), "desktop.log holds a code");
        // A sidecar's environment and command line are read from /proc, which only Linux has.
        for pid in app.status.snapshot().sidecars.values().filter_map(|v| v.pid).filter(|_| cfg!(target_os = "linux")) {
            assert!(!environ(pid).contains(secret) && !cmdline(pid).join(" ").contains(secret), "a sidecar's environment or command line holds a code");
        }
    }
    serde_json::from_str::<RunState>(&state_text).unwrap();
    quit_and_check(&app);
}

#[test]
fn a_paired_phone_drops_the_code_from_memory() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    if !matches!(app.pair_phone().unwrap(), PairOutcome::Pairing { .. }) {
        eprintln!("no LAN address here: pairing is NoNetwork, nothing to drop");
        quit_and_check(&app);
        return;
    }
    assert!(app.phone_code().is_some());
    std::fs::write(f.fake("paired"), "").unwrap();
    app.poll_pair_state();
    assert_eq!(app.phone_code(), None);
    assert_eq!(state(&app).phone, alethio_protocol::PhoneState::Paired);
    assert_eq!(app.pair_phone().unwrap(), PairOutcome::AlreadyPaired);
    quit_and_check(&app);
}

// Reads workerd's /proc/<pid>/cmdline and environ, which only Linux has.
#[cfg(target_os = "linux")]
#[test]
fn an_address_change_restarts_workerd_with_the_new_lan_socket_and_origins() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    let port = app.port();
    let pid0 = sidecar(&app, SidecarName::Workerd).unwrap().pid.unwrap();
    assert!(cmdline(pid0).contains(&"lan=127.0.0.1:0".to_string()), "LAN off at first launch");
    app.set_lan(true).unwrap();
    let new: IpAddr = "10.9.8.7".parse().unwrap();
    app.lan_changed(Some(new)).unwrap();
    let pid = sidecar(&app, SidecarName::Workerd).unwrap().pid.unwrap();
    assert_ne!(pid, pid0);
    assert!(cmdline(pid).contains(&format!("lan=10.9.8.7:{port}")), "{:?}", cmdline(pid));
    let origins = environ(pid).lines().find(|l| l.starts_with("ALETHIO_ORIGINS=")).unwrap().to_string();
    assert!(origins.contains(&format!("http://10.9.8.7:{port}")), "{origins}");
    assert_eq!(state(&app).lan.address.as_deref(), Some("10.9.8.7"));

    app.lan_changed(None).unwrap();
    let pid2 = sidecar(&app, SidecarName::Workerd).unwrap().pid.unwrap();
    assert!(cmdline(pid2).contains(&"lan=127.0.0.1:0".to_string()), "no address keeps loopback only");
    let origins = environ(pid2).lines().find(|l| l.starts_with("ALETHIO_ORIGINS=")).unwrap().to_string();
    assert_eq!(origins, format!("ALETHIO_ORIGINS=http://127.0.0.1:{port},http://localhost:{port}"));
    quit_and_check(&app);
}

fn lan_address() -> Option<IpAddr> {
    alethio_desktop::lan::detect()
}

#[derive(Default)]
struct Views(Mutex<Vec<SidecarView>>);

impl Sink for Views {
    fn publish(&self, v: SidecarView) {
        self.0.lock().unwrap().push(v);
    }
    fn stdout_line(&self, _: SidecarName, _: &str) {}
}

/// The real guard when this tree has built one, else the plain program.
fn guard_bin() -> Option<PathBuf> {
    let p = std::env::var_os("ALETHIO_NODE_BIN").map(PathBuf::from).unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../target/debug/alethio-node"));
    let p = std::fs::canonicalize(&p).ok()?;
    let usage = std::process::Command::new(&p).arg("guard").output().ok()?;
    (usage.status.code() == Some(125)).then_some(p)
}

#[test]
fn a_sidecar_requested_from_a_thread_that_then_exits_keeps_running() {
    let tmp = tempfile::tempdir().unwrap();
    let views = Arc::new(Views::default());
    let sup = Supervisor::start(|_| RestartPolicy::node(), views.clone());
    let plain = SidecarSpec { name: SidecarName::Node, program: "/bin/sleep".into(), args: vec!["60".into()], env: vec![], log: tmp.path().join("n.log"), health: None, pass_fd: None };
    let spec = match guard_bin() {
        Some(g) => alethio_desktop::stack::guarded(&g, std::process::id(), Duration::from_secs(1), plain),
        None => {
            eprintln!("no built alethio-node guard: the plain program stands in");
            plain
        }
    };
    let s2 = sup.clone();
    std::thread::spawn(move || s2.run(spec)).join().unwrap();
    wait_for("spawned", Duration::from_secs(5), || views.0.lock().unwrap().iter().any(|v| v.pid.is_some()));
    let pid = views.0.lock().unwrap().iter().find_map(|v| v.pid).unwrap();
    std::thread::sleep(Duration::from_secs(3));
    assert!(alive(pid), "the sidecar died with the thread that asked for it");
    assert!(sup.quit(Duration::from_secs(10)));
    wait_for("gone", Duration::from_secs(3), || !alive(pid));
}

/// The common fixture's guard is a script that only execs, so this one runs the real guard.
#[test]
fn the_real_guard_hands_workerd_the_held_listener_as_fd_3() {
    let Some(g) = guard_bin() else {
        eprintln!("no built alethio-node guard: nothing to check");
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let log = tmp.path().join("w.log");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let sup = Supervisor::start(|_| RestartPolicy::workerd(), Arc::new(Views::default()));
    let probe = "if [ -S /dev/fd/3 ]; then echo 'fd 3: socket'; else echo 'fd 3: none'; fi; exec /bin/sleep 60";
    let workerd = SidecarSpec {
        name: SidecarName::Workerd,
        program: "/bin/sh".into(),
        args: vec!["-c".into(), probe.into()],
        env: vec![],
        log: log.clone(),
        health: None,
        pass_fd: Some(std::os::fd::AsRawFd::as_raw_fd(&listener)),
    };
    sup.run(alethio_desktop::stack::guarded(&g, std::process::id(), Duration::from_secs(1), workerd));
    let mut line = String::new();
    wait_for("the probe's line", Duration::from_secs(10), || {
        line = std::fs::read_to_string(&log).unwrap_or_default().lines().find(|l| l.starts_with("fd 3: ")).unwrap_or_default().to_string();
        !line.is_empty()
    });
    assert_eq!(line, "fd 3: socket");
    assert!(sup.quit(Duration::from_secs(10)));
}

fn socket_inode(link: &Path) -> Option<String> {
    std::fs::read_link(link).ok()?.to_str()?.strip_prefix("socket:[")?.strip_suffix(']').map(str::to_string)
}

#[test]
fn workerd_serves_the_held_listener_and_the_port_stays_bound_while_it_is_down() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    wait_for("both healthy", Duration::from_secs(10), || both_healthy(&app));
    let port = app.port();
    assert_eq!(app.target().base.as_str(), format!("http://127.0.0.1:{port}/"), "the target comes from the held listener");
    let w = sidecar(&app, SidecarName::Workerd).unwrap().pid.unwrap();
    // Command lines and fds are read from /proc, which only Linux has.
    if cfg!(target_os = "linux") {
        assert!(cmdline(w).windows(2).any(|a| a[0] == "-S" && a[1] == "http=3"), "{:?}", cmdline(w));
        let inode = socket_inode(&PathBuf::from(format!("/proc/{w}/fd/3"))).expect("workerd's fd 3 is a socket");
        let shell_has_it = std::fs::read_dir("/proc/self/fd").unwrap().flatten().any(|e| socket_inode(&e.path()).as_deref() == Some(inode.as_str()));
        assert!(shell_has_it, "workerd's fd 3 is the shell's own listener");
        let n = sidecar(&app, SidecarName::Node).unwrap().pid.unwrap();
        assert!(socket_inode(&PathBuf::from(format!("/proc/{n}/fd/3"))).as_deref() != Some(inode.as_str()), "the node does not inherit the listener");
    }

    nix::sys::signal::kill(nix::unistd::Pid::from_raw(w as i32), nix::sys::signal::Signal::SIGKILL).unwrap();
    wait_for("workerd gone", Duration::from_secs(5), || !alive(w));
    let taken = std::net::TcpListener::bind(("127.0.0.1", port)).expect_err("another bind while workerd is down");
    assert_eq!(taken.kind(), std::io::ErrorKind::AddrInUse);
    let asked = std::thread::spawn(move || alethio_desktop::http::get(([127, 0, 0, 1], port).into(), "/healthz", Duration::from_secs(20)).map(|r| r.status));
    wait_for("workerd restarted", Duration::from_secs(20), || sidecar(&app, SidecarName::Workerd).is_some_and(|v| v.pid.is_some_and(|p| p != w) && v.state == alethio_protocol::SidecarState::Healthy));
    assert_eq!(asked.join().unwrap().unwrap(), 200, "a request sent while workerd was down waits in the shell's backlog");
    quit_and_check(&app);
}
