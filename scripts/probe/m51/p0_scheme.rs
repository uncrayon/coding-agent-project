// P0 of docs/M5.1-PLAN.md §5. scripts/probe/m51-probe.mjs copies this file into the desktop
// crate's examples/, builds it, runs it as the e2e user and removes it again.
//
//   p0_scheme gui       rows 1-6 and 13-15: the cp:// handler, the held listener, the CSP
//   p0_scheme keyring   rows 7 and 8: a Secret Service item created, read, then deleted on stdin
//   p0_scheme nobus     row 9: what opening the store says without a usable bus
//   p0_scheme keychain  row 10 (macOS only, compiled by cargo-zigbuild): the Keychain calls
//
// The gui mode reads $P0_DIR/config.json, writes $P0_DIR/status.json and appends one JSON line per
// handler request to $P0_DIR/handler.log.
use std::io::Write;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const CSP: &str = include_str!("../../../web/csp.txt");

fn fnv(bytes: &[u8]) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for b in bytes {
        h ^= *b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_else(|| "gui".into());
    match mode.as_str() {
        "gui" => gui::run(),
        #[cfg(target_os = "linux")]
        "keyring" => store::keyring(),
        #[cfg(target_os = "linux")]
        "nobus" => store::nobus(),
        #[cfg(target_os = "macos")]
        "keychain" => keychain::round_trip(),
        other => {
            eprintln!("unknown mode {other}");
            std::process::exit(2)
        }
    }
}

fn dir() -> PathBuf {
    PathBuf::from(std::env::var("P0_DIR").expect("P0_DIR"))
}

/// A workerd started with fd 3 a duplicate of the held listener.
fn start_workerd(cfg: &serde_json::Value, listener: &TcpListener, port: u16) -> Child {
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;
    unsafe extern "C" {
        fn dup2(old: i32, new: i32) -> i32;
        fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    }
    let fd = listener.as_raw_fd();
    let s = |k: &str| cfg[k].as_str().unwrap().to_string();
    let mut cmd = Command::new(s("workerd"));
    cmd.args(["serve", &s("capnp"), "-S", "http=3", "-s", "lan=127.0.0.1:0", "-d", &format!("do-disk={}", s("data"))])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("ALETHIO_ORIGINS", format!("http://127.0.0.1:{port}"))
        .env("ALETHIO_BOOTSTRAP_CODES", s("codes_env"))
        .stdout(std::fs::File::create(dir().join("workerd.log")).unwrap())
        .stderr(std::fs::OpenOptions::new().append(true).create(true).open(dir().join("workerd.log")).unwrap());
    unsafe {
        cmd.pre_exec(move || {
            if fd == 3 {
                let flags = fcntl(3, 1);
                if fcntl(3, 2, flags & !1) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            } else if dup2(fd, 3) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    cmd.spawn().expect("workerd")
}

mod gui {
    use super::*;
    use tauri::http::{Request, Response, StatusCode};
    use tauri::ipc::CapabilityBuilder;
    use tauri::{Manager, UriSchemeContext, UriSchemeResponder, WebviewUrl, WebviewWindowBuilder};

    pub struct Shared {
        pub cfg: serde_json::Value,
        pub listener: TcpListener,
        pub port: u16,
        pub cookie: String,
        pub workerd: Mutex<Child>,
        pub client: reqwest::Client,
        pub log: Mutex<std::fs::File>,
    }
    pub static SHARED: OnceLock<Shared> = OnceLock::new();

    fn status(sh: &Shared) {
        let w = sh.workerd.lock().unwrap().id();
        let v = serde_json::json!({ "port": sh.port, "shell_pid": std::process::id(), "workerd_pid": w, "listener_fd": std::os::fd::AsRawFd::as_raw_fd(&sh.listener) });
        std::fs::write(dir().join("status.json"), v.to_string()).unwrap();
    }

    #[tauri::command]
    fn desktop_status() -> &'static str {
        "stub desktop_status"
    }
    #[tauri::command]
    fn set_provider_key() -> &'static str {
        "stub"
    }
    #[tauri::command]
    fn pair_phone() -> &'static str {
        "stub"
    }
    #[tauri::command]
    fn reset_pairing() -> &'static str {
        "stub"
    }
    #[tauri::command]
    fn set_lan() -> &'static str {
        "stub"
    }
    #[tauri::command]
    fn open_main() -> &'static str {
        "stub"
    }

    pub fn run() {
        let cfg: serde_json::Value = serde_json::from_slice(&std::fs::read(dir().join("config.json")).unwrap()).unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let workerd = start_workerd(&cfg, &listener, port);
        let blocking = reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_secs(10)).build().unwrap();
        let base = format!("http://127.0.0.1:{port}");
        let t0 = Instant::now();
        while blocking.get(format!("{base}/api/me")).send().is_err() {
            assert!(t0.elapsed() < Duration::from_secs(20), "workerd did not answer");
            std::thread::sleep(Duration::from_millis(100));
        }
        let claim = blocking
            .post(format!("{base}/api/pair/claim"))
            .header("origin", &base)
            .json(&serde_json::json!({ "code": cfg["device_code"], "kind": "device", "name": "p0" }))
            .send()
            .unwrap();
        assert_eq!(claim.status(), 200, "device claim");
        let cookie = claim.headers().get_all("set-cookie").iter().filter_map(|v| v.to_str().ok()).find_map(|v| v.strip_prefix("alethio_device=")).unwrap();
        let cookie = cookie.split(';').next().unwrap().to_string();
        let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(30)).redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let log = Mutex::new(std::fs::OpenOptions::new().create(true).append(true).open(dir().join("handler.log")).unwrap());
        let sh = SHARED.get_or_init(|| Shared { cfg, listener, port, cookie, workerd: Mutex::new(workerd), client, log });
        status(sh);

        tauri::Builder::default()
            .register_asynchronous_uri_scheme_protocol("cp", |ctx: UriSchemeContext<'_, tauri::Wry>, req: Request<Vec<u8>>, resp: UriSchemeResponder| {
                let label = ctx.webview_label().to_string();
                let app = ctx.app_handle().clone();
                tauri::async_runtime::spawn(async move { resp.respond(handle(&app, &label, req).await) });
            })
            .invoke_handler(tauri::generate_handler![desktop_status, set_provider_key, pair_phone, reset_pairing, set_lan, open_main])
            .setup(|app| {
                let wv = dir().join("webview");
                WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol("cp://localhost/".parse().unwrap()))
                    .title("p0 main")
                    .inner_size(1000.0, 700.0)
                    .data_directory(wv.clone())
                    .on_new_window(|u, _| {
                        eprintln!("p0: new window refused {u}");
                        tauri::webview::NewWindowResponse::Deny
                    })
                    .build()?;
                WebviewWindowBuilder::new(app, "setup", WebviewUrl::App("index.html".into())).title("p0 setup").data_directory(wv.clone()).build()?;
                WebviewWindowBuilder::new(app, "other", WebviewUrl::CustomProtocol("cp://localhost/probe/csp.html".parse().unwrap())).title("p0 other").data_directory(wv).build()?;
                Ok(())
            })
            .run(tauri::generate_context!())
            .expect("tauri");
    }

    fn reply(status: u16, ctype: Option<&str>, body: Vec<u8>, extra: &[(&str, &str)]) -> Response<Vec<u8>> {
        let mut b = Response::builder().status(StatusCode::from_u16(status).unwrap()).header("content-security-policy", CSP.trim()).header("x-content-type-options", "nosniff").header("referrer-policy", "no-referrer");
        if let Some(c) = ctype {
            b = b.header("content-type", c);
        }
        for (k, v) in extra {
            b = b.header(*k, *v);
        }
        b.body(body).unwrap()
    }

    const PAGE: &str = r#"<!doctype html><html><head><meta charset="utf-8"><title>p0</title><script src="/probe/main.js"></script></head><body><p id="p0">p0</p></body></html>"#;
    const CSP_PAGE: &str = r#"<!doctype html><html><head><meta charset="utf-8"><script src="/probe/csp.js"></script></head><body><script>window.__inline_ran = true;</script><img src="/probe/missing.png" onerror="window.__onerror_ran = true"><p>csp</p></body></html>"#;
    const CSP_JS: &str = r#"window.__violations = []; document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(e.violatedDirective)); window.__fetch = null; fetch("cp://localhost/api/me").then((r) => { window.__fetch = r.status; }, (e) => { window.__fetch = "error " + e; });"#;
    const MAIN_JS: &str = r##"
const enc = new TextEncoder();
const fnv = (s) => { let h = 0x811c9dc5; for (const b of enc.encode(s)) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; } return h >>> 0; };
const R = (window.__p0 = { path: location.pathname, done: false });
const internals = () => window.__TAURI_INTERNALS__;
const CMDS = ["desktop_status", "set_provider_key", "pair_phone", "reset_pairing", "set_lan", "open_main", "claim_code", "set_view_only", "retry_credential"];
async function invokeAll() {
  const out = {};
  for (const c of CMDS) {
    if (!internals()) { out[c] = "no_internals"; continue; }
    try { out[c] = "allowed: " + JSON.stringify(await internals().invoke(c, {})); } catch (e) { out[c] = "refused: " + String(e); }
  }
  return out;
}
async function phaseA() {
  const methods = [];
  for (const m of ["GET", "POST", "PUT", "DELETE"]) {
    for (const n of m === "GET" ? [0] : [0, 1, 1000, 65536]) {
      const body = n === 0 ? undefined : JSON.stringify({ p: "xé✓".repeat(Math.ceil(n / 3)).slice(0, n) });
      try {
        const r = await fetch("/probe/echo?m=" + m + "&n=" + n, { method: m, body, headers: body ? { "content-type": "application/json" } : {} });
        const e = await r.json();
        const want = body ?? "";
        methods.push({ m, n, status: r.status, method_seen: e.method, len_ok: e.len === enc.encode(want).length, fnv_ok: e.fnv === fnv(want), label: e.label, origin: e.headers.origin ?? null, content_type_seen: e.headers["content-type"] ?? null });
      } catch (err) { methods.push({ m, n, error: String(err) }); }
    }
  }
  const statuses = [];
  for (const n of [200, 204, 400, 401, 403, 404, 409, 413]) {
    try {
      const r = await fetch("/probe/status/" + n, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      statuses.push({ n, status: r.status, content_type: r.headers.get("content-type"), body: await r.text(), csp: r.headers.get("content-security-policy") !== null });
    } catch (err) { statuses.push({ n, error: String(err) }); }
  }
  const api = {};
  for (const p of ["/api/me", "/api/sessions", "/api/nope"]) { try { const r = await fetch(p); api[p] = { status: r.status, content_type: r.headers.get("content-type") }; } catch (err) { api[p] = { error: String(err) }; } }
  let cookie = {};
  try {
    const r = await fetch("/probe/setcookie");
    cookie = { status: r.status, header_visible: r.headers.get("set-cookie"), document_cookie: document.cookie };
    const e = await (await fetch("/probe/echo?after=setcookie")).json();
    cookie.next_request_cookie = e.headers.cookie ?? null;
  } catch (err) { cookie.error = String(err); }
  R.a = { methods, statuses, api, cookie, invoke: await invokeAll(), internals: !!internals(), secure_context: window.isSecureContext, origin: location.origin };
  R.done = true;
}
window.p0grant = async (mode) => { const g = await (await fetch("/probe/grant?" + mode)).json(); let r; try { r = "allowed: " + JSON.stringify(await internals().invoke("desktop_status", {})); } catch (e) { r = "refused: " + String(e); } return { grant: g, invoke: r }; };
window.p0poll = async (node, rounds) => {
  const created = await fetch("/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_request_id: "p0-" + Date.now(), prompt: "p0 poll", node, harness: "claude-code", model: "deepseek-flash", repo: { provider: "node_local", node, name: "scratch" } }) });
  const c = await created.json();
  if (!c.session) return { error: "create " + created.status + " " + JSON.stringify(c) };
  const uri = "/api/sessions/" + c.session.slice(8);
  let last = 0, events = 0;
  const t0 = performance.now();
  while (performance.now() - t0 < 30000) {
    const page = await (await fetch(uri + "/events?after=" + last + "&limit=500")).json();
    const evs = page.events ?? page;
    if (evs.length) { last = evs[evs.length - 1].seq; events += evs.length; }
    if (events >= 300 && evs.length === 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const rounds_ms = [];
  for (let i = 0; i < rounds; i++) {
    const s = performance.now();
    const [p, l] = await Promise.all([fetch(uri + "/events?after=" + last + "&limit=500").then((r) => r.json()), fetch("/api/sessions").then((r) => r.json())]);
    if (!Array.isArray(l)) return { error: "list " + JSON.stringify(l).slice(0, 200) };
    rounds_ms.push(performance.now() - s);
  }
  const full_ms = [];
  for (let i = 0; i < 20; i++) { const s = performance.now(); const p = await (await fetch(uri + "/events?after=0&limit=500")).json(); full_ms.push(performance.now() - s); }
  const big = "y".repeat(1 << 20);
  const e = await (await fetch("/probe/echo?big=1", { method: "POST", body: big, headers: { "content-type": "application/json" } })).json();
  const down = new Uint8Array(await (await fetch("/probe/big")).arrayBuffer());
  let pattern = down.length === 1 << 20; for (let i = 0; pattern && i < down.length; i++) pattern = down[i] === i % 251;
  return { session: c.session, events, last, rounds_ms, full_ms, big_up: e.len === big.length && e.fnv === fnv(big), big_down: pattern };
};
window.p0reload = () => { history.pushState({}, "", "/sessions/x"); location.reload(); };
window.p0me = async () => { const r = await fetch("/api/me"); return { status: r.status, body: await r.text() }; };
if (location.pathname === "/") phaseA(); else R.done = true;
"##;

    async fn handle(app: &tauri::AppHandle, label: &str, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
        let sh = SHARED.get().unwrap();
        let path = req.uri().path().to_string();
        let query = req.uri().query().unwrap_or("").to_string();
        let headers: serde_json::Map<String, serde_json::Value> = req.headers().iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("?").into())).collect();
        let entry = serde_json::json!({ "label": label, "method": req.method().as_str(), "path": path, "query": query, "len": req.body().len(), "fnv": fnv(req.body()), "headers": headers });
        writeln!(sh.log.lock().unwrap(), "{entry}").ok();
        if path.starts_with("/api/") {
            return forward(sh, req).await;
        }
        match path.as_str() {
            "/probe/echo" => reply(200, Some("application/json"), entry.to_string().into_bytes(), &[]),
            "/probe/setcookie" => reply(200, Some("application/json"), b"{}".to_vec(), &[("set-cookie", "p0probe=visible; Path=/"), ("set-cookie", "p0probe_http=hidden; Path=/; HttpOnly; SameSite=Strict")]),
            "/probe/big" => reply(200, Some("application/octet-stream"), (0..(1u32 << 20)).map(|i| (i % 251) as u8).collect(), &[]),
            "/probe/main.js" => reply(200, Some("text/javascript"), MAIN_JS.as_bytes().to_vec(), &[]),
            "/probe/csp.js" => reply(200, Some("text/javascript"), CSP_JS.as_bytes().to_vec(), &[]),
            "/probe/csp.html" => reply(200, Some("text/html"), CSP_PAGE.as_bytes().to_vec(), &[]),
            "/probe/restart-workerd" => {
                let mut w = sh.workerd.lock().unwrap();
                let old = w.id();
                let exited = w.try_wait().ok().flatten().map(|s| s.to_string());
                *w = start_workerd(&sh.cfg, &sh.listener, sh.port);
                drop(w);
                status(sh);
                reply(200, Some("application/json"), serde_json::json!({ "old": old, "old_exit": exited }).to_string().into_bytes(), &[])
            }
            "/probe/grant" => {
                let cap = if query == "remote" {
                    CapabilityBuilder::new("p0-remote").remote("cp://localhost/*".into()).local(false).window("main").permission("allow-desktop-status")
                } else {
                    CapabilityBuilder::new("p0-local").window("main").permission("allow-desktop-status")
                };
                let r = app.add_capability(cap).map_err(|e| e.to_string());
                reply(200, Some("application/json"), serde_json::json!({ "added": r.is_ok(), "error": r.err() }).to_string().into_bytes(), &[])
            }
            p if p.starts_with("/probe/status/") => {
                let n: u16 = p["/probe/status/".len()..].parse().unwrap();
                if n == 204 { reply(204, None, vec![], &[]) } else { reply(n, Some("application/json; charset=utf-8"), format!("{{\"status\":{n}}}").into_bytes(), &[]) }
            }
            _ if req.method() == "GET" => reply(200, Some("text/html"), PAGE.as_bytes().to_vec(), &[]),
            _ => reply(404, Some("application/json"), b"{\"error\":\"not_found\"}".to_vec(), &[]),
        }
    }

    async fn forward(sh: &Shared, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
        let url = format!("http://127.0.0.1:{}{}", sh.port, req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/"));
        let method = reqwest::Method::from_bytes(req.method().as_str().as_bytes()).unwrap();
        let mut r = sh.client.request(method, url).header("origin", format!("http://127.0.0.1:{}", sh.port)).header("cookie", format!("alethio_device={}", sh.cookie));
        for h in ["accept", "content-type", "if-none-match"] {
            if let Some(v) = req.headers().get(h) {
                r = r.header(h, v.as_bytes());
            }
        }
        match r.body(req.into_body()).send().await {
            Ok(up) => {
                let status = up.status().as_u16();
                let ctype = up.headers().get("content-type").and_then(|v| v.to_str().ok()).map(str::to_string);
                let body = up.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
                reply(status, ctype.as_deref(), body, &[])
            }
            Err(e) => reply(502, Some("application/json"), serde_json::json!({ "error": "upstream", "detail": e.to_string() }).to_string().into_bytes(), &[]),
        }
    }
}

#[cfg(target_os = "linux")]
mod store {
    use super::*;
    use dbus_secret_service::{EncryptionType, SecretService};
    use std::io::BufRead;
    use std::collections::HashMap;

    const ATTRS: [(&str, &str); 2] = [("service", "dev.alethio.p0"), ("account", "desktop:p0")];

    /// The plan's `open()`: no autolaunch, and a 3 s bound on connecting.
    pub fn open() -> Result<(), String> {
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() {
            return Err("no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS is not set)".into());
        }
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let r = SecretService::connect(EncryptionType::Plain).and_then(|ss| ss.get_default_collection().and_then(|c| c.is_locked()).map(|locked| locked)).map_err(|e| e.to_string());
            tx.send(r).ok();
        });
        match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(false)) => Ok(()),
            Ok(Ok(true)) => Err("the Secret Service's default collection is locked".into()),
            Ok(Err(e)) => Err(format!("Secret Service: {e}")),
            Err(_) => Err("the Secret Service did not answer within 3 s".into()),
        }
    }

    pub fn nobus() {
        let t0 = Instant::now();
        let guarded = open();
        let ms = t0.elapsed().as_millis();
        let (tx, rx) = std::sync::mpsc::channel();
        let t1 = Instant::now();
        std::thread::spawn(move || {
            tx.send(SecretService::connect(EncryptionType::Plain).map(|_| ()).map_err(|e| e.to_string())).ok();
        });
        let raw = match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(r) => r.map(|_| "connected".to_string()),
            Err(_) => Err("no answer in 3 s".into()),
        };
        println!("{}", serde_json::json!({ "open": format!("{guarded:?}"), "open_ms": ms, "raw_connect": format!("{raw:?}"), "raw_ms": t1.elapsed().as_millis() }));
    }

    pub fn keyring() {
        let t0 = Instant::now();
        let opened = open();
        println!("{}", serde_json::json!({ "step": "open", "ok": opened.is_ok(), "detail": opened.err(), "ms": t0.elapsed().as_millis() }));
        let ss = SecretService::connect(EncryptionType::Plain).unwrap();
        let c = ss.get_default_collection().unwrap();
        let label = c.get_label().unwrap_or_default();
        c.create_item("p0 desktop credential", HashMap::from(ATTRS), b"p0-secret-value", true, "text/plain").unwrap();
        let found = ss.search_items(HashMap::from(ATTRS)).unwrap();
        let item = found.unlocked.first().expect("unlocked item");
        let same = item.get_secret().unwrap() == b"p0-secret-value";
        println!("{}", serde_json::json!({ "step": "created", "collection": label, "unlocked": found.unlocked.len(), "locked": found.locked.len(), "secret_matches": same }));
        let mut line = String::new();
        std::io::stdin().lock().read_line(&mut line).unwrap();
        item.delete().unwrap();
        let after = ss.search_items(HashMap::from(ATTRS)).unwrap();
        println!("{}", serde_json::json!({ "step": "deleted", "unlocked": after.unlocked.len(), "locked": after.locked.len() }));
        std::io::stdout().flush().ok();
        line.clear();
        std::io::stdin().lock().read_line(&mut line).ok();
    }
}

#[cfg(target_os = "macos")]
mod keychain {
    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

    pub fn round_trip() {
        set_generic_password("dev.alethio.p0", "desktop:p0", b"p0-secret-value").unwrap();
        assert_eq!(get_generic_password("dev.alethio.p0", "desktop:p0").unwrap(), b"p0-secret-value");
        delete_generic_password("dev.alethio.p0", "desktop:p0").unwrap();
        assert!(get_generic_password("dev.alethio.p0", "desktop:p0").is_err());
        println!("keychain round trip ok");
    }
}
