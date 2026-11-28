//! The fakes the desktop's integration tests run against: a shell-script `alethio-node`, a
//! Node.js `workerd` that answers `/healthz`, the pairing and the `/api/me` routes the shell
//! calls (credentials kept as SHA-256 hashes, as the real one keeps them), and a fake `codes.mjs`.
#![allow(dead_code)]

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alethio_desktop::app::{App, Options, StoreOpener, Windows};
use alethio_desktop::secret_store::{MemoryStore, Residence, SecretStore};
use alethio_desktop::stack::HostEnv;
use alethio_protocol::{RunState, SidecarName, SidecarState, SidecarView};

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
logins)
  echo "$*" >> "$fake/logins-argv"
  offline=no; for a in "$@"; do [ "$a" = "--offline" ] && offline=yes; done
  if [ -f "$fake/node-down" ] && [ "$offline" = no ]; then echo "alethio-node: node not running" >&2; exit 1; fi
  case "$1 $2" in
  "status --json") cat "$fake/logins-status" ;;
  "check chatgpt") echo '{}' ;;
  "check claude") echo '{"provider":"anthropic","state":"signed_in"}' ;;
  "claude sign-in") if [ -f "$fake/claude-sign-in-refused" ]; then cat "$fake/claude-sign-in-refused"; exit 1; fi; echo '{"step":"terminal_opened"}' ;;
  "claude sign-out") echo '{"kind":"ok","revoke_failed":false}' ;;
  "stop-unsandboxed --data") echo '{"stopped":2}' ;;
  "chatgpt cancel") echo '{"step":"failed","why":"cancelled","revoke_failed":false}' >> "$fake/sign-in-end"; touch "$fake/sign-in-release" ;;
  "chatgpt sign-out") if [ -f "$fake/sign-out-outcome" ]; then cat "$fake/sign-out-outcome"; else echo '{"kind":"ok","revoke_failed":false}'; fi ;;
  "chatgpt sign-in")
    if [ -f "$fake/sign-in-refused" ]; then cat "$fake/sign-in-refused"; exit 1; fi
    printf '{"step":"open_browser","url":"%s"}\n' "$(cat "$fake/sign-in-url")"
    while [ ! -f "$fake/sign-in-release" ]; do sleep 0.05; done
    cat "$fake/sign-in-end"
    case "$(tail -n 1 "$fake/sign-in-end")" in *'"done"'*) exit 0 ;; *) exit 1 ;; esac ;;
  *) echo "fake alethio-node: logins $*" >&2; exit 2 ;;
  esac ;;
*) echo "fake alethio-node: $cmd" >&2; exit 2 ;;
esac
"#;

const FAKE_WORKERD: &str = r#"#!/usr/bin/env node
const fs = require("node:fs"), http = require("node:http"), path = require("node:path"), crypto = require("node:crypto");
const fake = path.join(__dirname, "../fake");
if (fs.existsSync(path.join(fake, "workerd-crash-once"))) { fs.rmSync(path.join(fake, "workerd-crash-once")); process.exit(1); }
const at = path.join(fake, "cp.json");
const load = () => (fs.existsSync(at) ? JSON.parse(fs.readFileSync(at, "utf8")) : { epoch: 0, devices: [], dead: {}, used: [], phone_only: true });
const save = (s) => fs.writeFileSync(at, JSON.stringify(s, null, 1));
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const log = (line) => fs.appendFileSync(path.join(fake, "requests"), line + "\n");
let s = load();
const epoch = Number(process.env.ALETHIO_PAIRING_EPOCH || 0);
if (epoch > s.epoch) { for (const d of s.devices) if (d.kind !== "node") d.revoked = true; s.dead = {}; s.epoch = epoch; save(s); }
const entries = (process.env.ALETHIO_BOOTSTRAP_CODES || "").split(",").filter(Boolean).map((e) => e.split(":")).map(([id, , , kind]) => ({ id, kind }));
const phoneCodes = () => (fs.existsSync(path.join(fake, "phone-codes")) ? fs.readFileSync(path.join(fake, "phone-codes"), "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")) : []);
const PERMS = { device: ["act", "approve", "grant", "read", "settings"], viewer: ["read"] };
const perms = (kind) => (kind === "desktop" ? (s.phone_only ? ["act", "read"] : ["act", "approve", "grant", "read"]) : PERMS[kind]);
const caller = (q) => { const m = /(?:^|; )alethio_device=([^;]+)/.exec(q.headers.cookie || ""); return m && load().devices.find((d) => d.hash === sha(m[1]) && !d.revoked); };
const send = (r, status, body, headers = {}) => { r.writeHead(status, { "content-type": "application/json", ...headers }); r.end(body === undefined ? "" : JSON.stringify(body)); };
const arg = process.argv.find((a) => a.startsWith("http="));
const server = http.createServer((q, r) => {
  let raw = "";
  q.on("data", (d) => (raw += d));
  q.on("end", () => {
    s = load();
    log(`${q.method} ${q.url} origin=${q.headers.origin || "-"} via=${q.headers["x-fake-proxy"] ? "proxy" : "direct"}`);
    if (q.url === "/healthz") return r.end("ok");
    if (q.url === "/api/pair/state") {
      const paired = fs.existsSync(path.join(fake, "paired")) || s.devices.some((d) => d.kind === "device" && !d.revoked);
      return send(r, 200, { phone: paired ? "paired" : "unpaired", code_expires_at: null });
    }
    if (q.method === "POST" && q.url === "/api/pair/claim") {
      const b = JSON.parse(raw || "{}");
      const id = String(b.code || "").slice(0, 4);
      const boot = entries.some((e) => e.id === id && e.kind === b.kind);
      const known = boot || phoneCodes().some(([c, k]) => c === b.code && k === b.kind);
      const dead = boot && (b.kind === "desktop" || b.kind === "device") && (s.dead[b.kind] || s.devices.some((d) => d.kind === b.kind && !d.revoked));
      if (!known || s.used.includes(b.code) || dead) { log(`claim ${b.kind} refused`); return send(r, 401, { error: "unauthorized" }); }
      const token = crypto.randomBytes(24).toString("base64url");
      const device = `device:01JB4TWKCRQRP9P82N${[...crypto.randomBytes(8)].map((x) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[x % 32]).join("")}`;
      s.used.push(b.code);
      s.devices.push({ id: device, kind: b.kind, name: b.name, hash: sha(token), revoked: false });
      if (boot && (b.kind === "desktop" || b.kind === "device")) s.dead[b.kind] = true;
      save(s);
      log(`claim ${b.kind} ok ${device}`);
      return send(r, 200, { device }, { "set-cookie": `alethio_device=${token}; Path=/; HttpOnly; SameSite=Strict` });
    }
    if (q.url === "/api/me" || q.url === "/api/me/revoke") {
      const d = caller(q);
      if (!d) return send(r, 401, { error: "unauthorized" });
      if (q.method === "POST" && q.url === "/api/me/revoke" && fs.existsSync(path.join(fake, "fail-revoke-once"))) { fs.rmSync(path.join(fake, "fail-revoke-once")); return send(r, 503, { error: "read_only" }); }
      if (q.method === "POST" && q.url === "/api/me/revoke") { const all = load(); all.devices.find((x) => x.id === d.id).revoked = true; save(all); return send(r, 204); }
      return send(r, 200, { device: d.id, name: d.name, scope: d.kind === "viewer" ? "view" : "full", kind: d.kind, permissions: perms(d.kind) });
    }
    send(r, 404, { error: "not_found" });
  });
});
const where = arg.slice(5);
if (/^\d+$/.test(where)) server.listen({ fd: Number(where) });
else server.listen(Number(where.split(":")[1]), "127.0.0.1");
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

pub struct Fixture {
    pub _tmp: tempfile::TempDir,
    pub res: PathBuf,
    pub data: PathBuf,
    /// The secret store every `app()` of this fixture opens: one store across relaunches.
    pub store: Arc<MemoryStore>,
}

impl Fixture {
    pub fn new() -> Self {
        Self::with_store(Residence::CheckedOut)
    }

    pub fn with_store(residence: Residence) -> Self {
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
        Fixture { _tmp: tmp, res, data, store: Arc::new(MemoryStore::new(residence)) }
    }

    pub fn fake(&self, name: &str) -> PathBuf {
        self.res.join("fake").join(name)
    }

    pub fn app(&self) -> Arc<App> {
        let store = self.store.clone();
        self.app_with(Box::new(move || Ok(Box::new(store.clone()) as Box<dyn SecretStore>)))
    }

    pub fn app_with(&self, store: StoreOpener) -> Arc<App> {
        App::new(Options {
            data_root: self.data.clone(),
            resources: self.res.clone(),
            host: HostEnv::read(hostile),
            test_limits: None,
            claude_candidates: vec![self.res.join("no-claude-here")],
            login_shell: None,
            node_name: "test".into(),
            show_setup: false,
            store,
            store_service: "dev.alethio.test".into(),
        })
        .unwrap()
    }

    /// The fake control plane's state: devices with token hashes, used codes, dead bootstraps.
    pub fn cp(&self) -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(self.fake("cp.json")).unwrap_or_else(|_| b"{}".to_vec())).unwrap()
    }

    /// Unrevoked device rows of `kind`.
    pub fn live(&self, kind: &str) -> usize {
        self.cp()["devices"].as_array().map(|d| d.iter().filter(|x| x["kind"] == kind && x["revoked"] == false).count()).unwrap_or(0)
    }

    pub fn requests(&self) -> String {
        std::fs::read_to_string(self.fake("requests")).unwrap_or_default()
    }

    /// A fresh desktop code as the phone's Settings, Pair, Desktop would mint it.
    pub fn phone_desktop_code(&self) -> String {
        let before = std::fs::read_to_string(self.fake("phone-codes")).unwrap_or_default();
        let code = format!("4242-{}", 123456789012 + before.lines().count());
        std::fs::write(self.fake("phone-codes"), format!("{before}{code} desktop\n")).unwrap();
        code
    }
}

/// The shell's environment as a hostile one would be: signing material and noise everywhere.
pub fn hostile(name: &str) -> Option<String> {
    match name {
        "HOME" => Some(std::env::var("HOME").unwrap_or_else(|_| "/root".into())),
        "LANG" => Some("C.UTF-8".into()),
        n if n.starts_with("ALETHIO_") => Some("sealed-secret".into()),
        _ => None,
    }
}

pub fn which(bin: &str) -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|d| d.join(bin)).find(|p| p.is_file()).expect("on PATH")
}

pub fn write_exec(p: &Path, text: &str) {
    std::fs::write(p, text).unwrap();
    std::fs::set_permissions(p, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
}

#[derive(Default)]
pub struct Recorder {
    pub opened: Mutex<Vec<(String, bool)>>,
    pub navigated: Mutex<Vec<String>>,
    pub fail_once: Mutex<bool>,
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

pub fn wait_for(what: &str, within: Duration, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + within;
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub fn state(app: &App) -> RunState {
    serde_json::from_slice(&std::fs::read(app.dirs.state_file()).unwrap()).unwrap()
}

pub fn sidecar(app: &App, name: SidecarName) -> Option<SidecarView> {
    app.status.snapshot().sidecars.get(&name).cloned()
}

pub fn both_healthy(app: &App) -> bool {
    [SidecarName::Workerd, SidecarName::Node].iter().all(|n| sidecar(app, *n).is_some_and(|v| v.state == SidecarState::Healthy))
}

pub fn alive(pid: u32) -> bool {
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid as i32), None).is_ok() && !zombie(pid)
}

pub fn zombie(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| s.rsplit(") ").next().is_some_and(|r| r.starts_with('Z')))
}

pub fn environ_keys(pid: u32) -> Vec<String> {
    let raw = std::fs::read(format!("/proc/{pid}/environ")).unwrap();
    let mut k: Vec<String> = raw.split(|b| *b == 0).filter(|e| !e.is_empty()).map(|e| String::from_utf8_lossy(e).split('=').next().unwrap().to_string()).collect();
    k.sort();
    k
}

pub fn environ(pid: u32) -> String {
    String::from_utf8_lossy(&std::fs::read(format!("/proc/{pid}/environ")).unwrap()).replace('\0', "\n")
}

pub fn cmdline(pid: u32) -> Vec<String> {
    String::from_utf8_lossy(&std::fs::read(format!("/proc/{pid}/cmdline")).unwrap()).split('\0').filter(|s| !s.is_empty()).map(str::to_string).collect()
}

pub fn quit_and_check(app: &App) {
    let pids: Vec<u32> = app.status.snapshot().sidecars.values().filter_map(|v| v.pid).collect();
    assert!(app.quit(), "quit within 15 s");
    for pid in pids {
        assert!(!alive(pid), "pid {pid} survived quit");
    }
    let s = state(app);
    assert!(s.sidecars.iter().all(|v| v.state == SidecarState::Stopped && v.pid.is_none()), "{:?}", s.sidecars);
}

