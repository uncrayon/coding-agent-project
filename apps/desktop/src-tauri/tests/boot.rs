//! Boot, supervision and pairing against fake sidecars: a shell-script `alethio-node`, a Node.js
//! `workerd` that answers `/healthz` and `/api/pair/state`, and a fake `codes.mjs`.

use std::io;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alethio_desktop::app::{App, BootStep, Options, PairOutcome, Windows};
use alethio_desktop::sidecar::RestartPolicy;
use alethio_desktop::stack::{HostEnv, NODE_ENV, WORKERD_ENV};
use alethio_desktop::supervisor::{SidecarSpec, Sink, Supervisor};
use alethio_protocol::{LinkState, RunState, SidecarName, SidecarState, SidecarView};

const FAKE_NODE: &str = r#"#!/bin/sh
fake="$(cd "$(dirname "$0")/../fake" && pwd)"
cmd="$1"; shift
case "$cmd" in
guard)
  while [ "$1" != "--" ]; do shift; done; shift
  exec env -u PWD "$@" ;;
identity)
  data="$2"
  if [ -f "$data/enrolled" ]; then echo "IDENTITY node:01JB4TWKCRQRP9P82N4BENYH00 cp=x name=x"; else echo NOT_ENROLLED; fi ;;
enroll)
  data=""; while [ $# -gt 0 ]; do [ "$1" = "--data" ] && data="$2"; shift; done
  read -r code
  if [ -f "$fake/fail-enroll" ]; then rm "$fake/fail-enroll"; echo "enroll: refused" >&2; exit 1; fi
  echo "$code" >> "$fake/enrolled-codes"
  touch "$data/enrolled" ;;
serve)
  trap 'exit 0' TERM
  echo 'STATUS {"t":"link","state":"connected","node":"node:01JB4TWKCRQRP9P82N4BENYH00"}'
  echo 'not a status line'
  while :; do sleep 1 & wait $!; done ;;
secrets)
  [ -f "$fake/keys" ] && cat "$fake/keys"; exit 0 ;;
*) echo "fake alethio-node: $cmd" >&2; exit 2 ;;
esac
"#;

const FAKE_WORKERD: &str = r#"#!/usr/bin/env node
const fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const fake = path.join(__dirname, "../fake");
if (fs.existsSync(path.join(fake, "workerd-crash-once"))) { fs.rmSync(path.join(fake, "workerd-crash-once")); process.exit(1); }
const port = Number(process.argv.find((a) => a.startsWith("http=")).split(":")[1]);
const phone = () => (fs.existsSync(path.join(fake, "paired")) ? "paired" : "unpaired");
http.createServer((q, r) => {
  if (q.url === "/healthz") return r.end("ok");
  if (q.url === "/api/pair/state") { r.setHeader("content-type", "application/json"); return r.end(JSON.stringify({ phone: phone(), code_expires_at: null })); }
  r.statusCode = 404; r.end();
}).listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
"#;

const FAKE_CODES: &str = r#"import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
const fake = path.join(import.meta.dirname, "../fake");
if (fs.existsSync(path.join(fake, "fail-codes"))) { fs.rmSync(path.join(fake, "fail-codes")); console.error("codes: refused"); process.exit(1); }
const codes = process.argv.slice(2).map((kind) => {
  const id = String(crypto.randomInt(0, 10000)).padStart(4, "0");
  const code = `${id}-${String(crypto.randomInt(0, 1e6)).padStart(6, "0")}${String(crypto.randomInt(0, 1e6)).padStart(6, "0")}`;
  fs.appendFileSync(path.join(fake, "minted"), `${code}\n`);
  return { kind, code, entry: `${id}:${crypto.randomBytes(4).toString("hex")}:${crypto.randomBytes(8).toString("hex")}:${kind}` };
});
console.log(JSON.stringify({ codes }));
"#;

struct Fixture {
    _tmp: tempfile::TempDir,
    res: PathBuf,
    data: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let res = tmp.path().join("res");
        for d in ["bin", "node/bin", "cp", "fake", "harness/codex", "harness/pi"] {
            std::fs::create_dir_all(res.join(d)).unwrap();
        }
        write_exec(&res.join("bin/alethio-node"), FAKE_NODE);
        write_exec(&res.join("bin/workerd"), FAKE_WORKERD);
        std::fs::write(res.join("cp/codes.mjs"), FAKE_CODES).unwrap();
        std::fs::write(res.join("cp/workerd.capnp"), "").unwrap();
        std::fs::write(res.join("bundle-manifest.json"), r#"{"claude_cli":{"floor":"2.1.316","ceiling":"3.0.0"},"key_providers":["deepseek","openrouter"]}"#).unwrap();
        std::fs::write(res.join("gateway-profile.json"), r#"{"models":[{"id":"deepseek-flash"},{"id":"openrouter/x"}]}"#).unwrap();
        std::os::unix::fs::symlink(which("node"), res.join("node/bin/node")).unwrap();
        let data = tmp.path().join("data/dev.alethio.test");
        Fixture { _tmp: tmp, res, data }
    }

    fn fake(&self, name: &str) -> PathBuf {
        self.res.join("fake").join(name)
    }

    fn app(&self) -> Arc<App> {
        App::new(Options {
            data_root: self.data.clone(),
            resources: self.res.clone(),
            host: HostEnv::read(hostile),
            test_limits: None,
            claude_candidates: vec![self.res.join("no-claude-here")],
            login_shell: None,
            node_name: "test".into(),
        show_setup: false,
        })
        .unwrap()
    }
}

/// The shell's environment as a hostile one would be: signing material and noise everywhere.
fn hostile(name: &str) -> Option<String> {
    match name {
        "HOME" => Some(std::env::var("HOME").unwrap_or_else(|_| "/root".into())),
        "LANG" => Some("C.UTF-8".into()),
        n if n.starts_with("ALETHIO_") => Some("sealed-secret".into()),
        _ => None,
    }
}

fn which(bin: &str) -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|d| d.join(bin)).find(|p| p.is_file()).expect("on PATH")
}

fn write_exec(p: &Path, text: &str) {
    std::fs::write(p, text).unwrap();
    std::fs::set_permissions(p, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
}

#[derive(Default)]
struct Recorder {
    opened: Mutex<Vec<(String, bool)>>,
    navigated: Mutex<Vec<String>>,
    fail_once: Mutex<bool>,
}

impl Windows for Recorder {
    fn open(&self, main_url: &str, setup: bool) -> io::Result<()> {
        if std::mem::take(&mut *self.fail_once.lock().unwrap()) {
            return Err(io::Error::other("no display"));
        }
        self.opened.lock().unwrap().push((main_url.into(), setup));
        Ok(())
    }
    fn navigate_main(&self, url: &str) {
        self.navigated.lock().unwrap().push(url.into());
    }
}

fn wait_for(what: &str, within: Duration, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + within;
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn state(app: &App) -> RunState {
    serde_json::from_slice(&std::fs::read(app.dirs.state_file()).unwrap()).unwrap()
}

fn sidecar(app: &App, name: SidecarName) -> Option<SidecarView> {
    app.status.snapshot().sidecars.get(&name).cloned()
}

fn both_healthy(app: &App) -> bool {
    [SidecarName::Workerd, SidecarName::Node].iter().all(|n| sidecar(app, *n).is_some_and(|v| v.state == SidecarState::Healthy))
}

fn alive(pid: u32) -> bool {
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid as i32), None).is_ok() && !zombie(pid)
}

fn zombie(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| s.rsplit(") ").next().is_some_and(|r| r.starts_with('Z')))
}

fn environ_keys(pid: u32) -> Vec<String> {
    let raw = std::fs::read(format!("/proc/{pid}/environ")).unwrap();
    let mut k: Vec<String> = raw.split(|b| *b == 0).filter(|e| !e.is_empty()).map(|e| String::from_utf8_lossy(e).split('=').next().unwrap().to_string()).collect();
    k.sort();
    k
}

fn environ(pid: u32) -> String {
    String::from_utf8_lossy(&std::fs::read(format!("/proc/{pid}/environ")).unwrap()).replace('\0', "\n")
}

fn cmdline(pid: u32) -> Vec<String> {
    String::from_utf8_lossy(&std::fs::read(format!("/proc/{pid}/cmdline")).unwrap()).split('\0').filter(|s| !s.is_empty()).map(str::to_string).collect()
}

fn quit_and_check(app: &App) {
    let pids: Vec<u32> = app.status.snapshot().sidecars.values().filter_map(|v| v.pid).collect();
    assert!(app.quit(), "quit within 15 s");
    for pid in pids {
        assert!(!alive(pid), "pid {pid} survived quit");
    }
    let s = state(app);
    assert!(s.sidecars.iter().all(|v| v.state == SidecarState::Stopped && v.pid.is_none()), "{:?}", s.sidecars);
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
    assert!(opened[0].0.starts_with(&format!("http://127.0.0.1:{}/#view=", app.port())), "{opened:?}");
    assert!(opened[0].1, "first launch opens the setup window");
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

#[test]
fn workerd_and_node_environments_are_exactly_the_closed_lists() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    wait_for("both healthy", Duration::from_secs(10), || both_healthy(&app));
    let w = sidecar(&app, SidecarName::Workerd).unwrap().pid.unwrap();
    let n = sidecar(&app, SidecarName::Node).unwrap().pid.unwrap();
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
        for pid in app.status.snapshot().sidecars.values().filter_map(|v| v.pid) {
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
    let plain = SidecarSpec { name: SidecarName::Node, program: "/bin/sleep".into(), args: vec!["60".into()], env: vec![], log: tmp.path().join("n.log"), health: None };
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
