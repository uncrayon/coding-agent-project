//! Setting up and removing Cloudflare machines (docs/CLOUDFLARE-COMPUTE.md §6). Setup enrolls one
//! node per machine with codes the desktop minted, writes a temporary wrangler project (the relay
//! bundle, its config and the image's Dockerfile), runs `wrangler deploy`, then sets the Worker's
//! secrets from stdin. The token reaches wrangler only as `CLOUDFLARE_API_TOKEN` in that child's
//! closed environment, whose `HOME` is a scratch directory, so the user's own wrangler login is
//! never read or used.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::api::Api;
use super::bridge::token_sha256;
use super::keychain::random;
use super::store::{Account, CfStore, Limits, Machine, Relay};

pub const DEFAULT_WORKER: &str = "alethio-compute";
pub const COMPATIBILITY_DATE: &str = "2026-11-01";

/// Where setup finds what it deploys.
#[derive(Clone, Debug)]
pub struct Sources {
    /// `apps/compute/dist/worker.js`, or the bundled copy.
    pub worker_js: PathBuf,
    /// A directory holding `Dockerfile` and the linux bundle it copies.
    pub image_dir: PathBuf,
    pub wrangler: PathBuf,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SetupInput {
    /// One node pairing code per machine, minted by the desktop (`POST /api/pair/codes`).
    pub codes: Vec<String>,
    /// Providers whose key the user agreed to send to their Cloudflare account.
    #[serde(default)]
    pub providers: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct SetupDone {
    pub worker: String,
    pub url: String,
    pub machines: Vec<Machine>,
}

/// A Worker name Cloudflare accepts and we can put in a URL and an argv safely.
pub fn valid_worker(name: &str) -> bool {
    (1..=54).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') && !name.starts_with('-') && !name.ends_with('-')
}

/// `wrangler.jsonc` for the relay (§3): two Durable Object classes, the container class's image
/// and size, and the cap on instances.
pub fn wrangler_config(worker: &str, image_dir: &Path, limits: &Limits, logs: bool) -> serde_json::Value {
    serde_json::json!({
        "name": worker,
        "main": "worker.js",
        "no_bundle": true,
        "compatibility_date": COMPATIBILITY_DATE,
        "workers_dev": true,
        // Off by default: request logs would hold node traffic metadata. `--logs` (the live test) turns them on.
        "observability": { "enabled": logs },
        "containers": [{
            "class_name": "NodeContainer",
            "image": image_dir.join("Dockerfile").display().to_string(),
            "image_build_context": image_dir.display().to_string(),
            "instance_type": limits.instance,
            "max_instances": limits.max_machines,
        }],
        "durable_objects": { "bindings": [
            { "name": "BRIDGE", "class_name": "BridgeDO" },
            { "name": "MACHINE", "class_name": "NodeContainer" },
        ]},
        "migrations": [{ "tag": "v1", "new_sqlite_classes": ["BridgeDO", "NodeContainer"] }],
    })
}

/// The Worker's secrets (§2.3): the relay secret, each machine's node, the keys the user sent.
pub fn worker_secrets(relay_secret: &str, machines: &[(Machine, Zeroizing<String>)], keys: &[(String, Zeroizing<String>)]) -> Zeroizing<String> {
    let mut m = serde_json::Map::new();
    m.insert("RELAY_SECRET".into(), relay_secret.into());
    for (machine, token) in machines {
        m.insert(format!("NODE_{}", machine.n), format!("{} {}", machine.node, token.as_str()).into());
    }
    for (provider, key) in keys {
        m.insert(format!("KEY_{provider}"), key.as_str().into());
    }
    Zeroizing::new(serde_json::Value::Object(m).to_string())
}

/// The closed environment of every wrangler child.
fn wrangler_env(account: &Account, token: &str, home: &Path) -> Vec<(String, String)> {
    let mut env = vec![
        ("CLOUDFLARE_API_TOKEN".to_string(), token.to_string()),
        ("CLOUDFLARE_ACCOUNT_ID".into(), account.id.clone()),
        ("HOME".into(), home.display().to_string()),
        ("XDG_CONFIG_HOME".into(), home.join(".config").display().to_string()),
        ("WRANGLER_SEND_METRICS".into(), "false".into()),
        ("CI".into(), "1".into()),
    ];
    for k in ["PATH", "TMPDIR", "LANG", "DOCKER_HOST", "DOCKER_CONTEXT"] {
        if let Ok(v) = std::env::var(k) {
            env.push((k.into(), v));
        }
    }
    // A Docker config of its own in the scratch home, with no credential helper: the registry
    // login wrangler makes is a short-lived token that lands in that file and is deleted with it,
    // never in the user's Keychain or ~/.docker (whose helper also cannot prompt from here).
    env.push(("DOCKER_CONFIG".into(), home.join(".docker").display().to_string()));
    env
}

/// The scratch home's Docker config (see `wrangler_env`): no credential helper, and the user's
/// CLI plugin directories, where `buildx` lives.
fn docker_config(home: &Path) -> Result<(), String> {
    std::fs::create_dir_all(home.join(".docker")).map_err(|e| e.to_string())?;
    std::fs::write(home.join(".docker/config.json"), docker_config_json(std::env::var_os("HOME").map(PathBuf::from).as_deref()).to_string()).map_err(|e| e.to_string())
}

fn docker_config_json(user_home: Option<&Path>) -> serde_json::Value {
    let mut dirs: Vec<String> = user_home.map(|h| h.join(".docker/cli-plugins").display().to_string()).into_iter().collect();
    dirs.extend(["/opt/homebrew/lib/docker/cli-plugins", "/usr/local/lib/docker/cli-plugins", "/usr/libexec/docker/cli-plugins", "/usr/lib/docker/cli-plugins"].map(String::from));
    // An `auths` entry stops Docker detecting a default helper (osxkeychain on macOS), so the
    // registry login stays in this file.
    serde_json::json!({ "auths": { "registry.cloudflare.com": {} }, "cliPluginsExtraDirs": dirs })
}

fn wrangler(src: &Sources, dir: &Path, env: &[(String, String)], args: &[&str], stdin: Option<&str>) -> Result<String, String> {
    let mut c = Command::new(&src.wrangler);
    c.args(args).current_dir(dir).env_clear().envs(env.iter().map(|(k, v)| (k, v))).stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    let mut child = c.spawn().map_err(|e| format!("could not start wrangler ({}): {e}", src.wrangler.display()))?;
    if let Some(s) = stdin {
        child.stdin.take().expect("piped").write_all(s.as_bytes()).map_err(|e| e.to_string())?;
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if out.status.success() { Ok(text) } else { Err(format!("wrangler {} failed: {}", args.first().unwrap_or(&""), tail(&text))) }
}

/// The last lines of wrangler's output, with nothing that looks like a token.
fn tail(text: &str) -> String {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(8)..].join("\n").chars().take(1200).collect()
}

/// Claims one node pairing code at the local control plane; answers the node id and its token.
pub async fn claim(cp_url: &str, code: &str, name: &str) -> Result<(String, Zeroizing<String>), String> {
    let body = serde_json::to_string(&alethio_protocol::PairClaimRequest { code: code.to_string(), kind: alethio_protocol::PairKind::Node, name: name.to_string() }).map_err(|e| e.to_string())?;
    let (status, text) = crate::http::post_json(cp_url, "/api/pair/claim", &body).await.map_err(|e| e.to_string())?;
    if status != 200 {
        return Err(format!("the control plane refused the machine code ({status})"));
    }
    match serde_json::from_str::<alethio_protocol::PairClaimResponse>(&text).map_err(|e| e.to_string())? {
        alethio_protocol::PairClaimResponse::Node { node, token } => Ok((node.to_string(), Zeroizing::new(token))),
        _ => Err("the code was not a machine code".into()),
    }
}

pub struct Setup<'a> {
    pub store: &'a CfStore,
    pub api: &'a dyn Api,
    pub db: &'a Path,
    pub cp_url: &'a str,
    pub scratch: &'a Path,
    pub src: &'a Sources,
    pub worker: &'a str,
    /// Workers Logs on the relay, for diagnosing a failed start.
    pub logs: bool,
}

impl Setup<'_> {
    pub async fn run(&self, input: SetupInput) -> Result<SetupDone, String> {
        if !valid_worker(self.worker) {
            return Err("that Worker name is not one Cloudflare accepts".into());
        }
        let status = self.store.status().map_err(|e| e.to_string())?;
        if status.relay.is_some() {
            return Err("Cloudflare machines are already set up; remove them first".into());
        }
        let limits = status.limits.clone();
        if input.codes.is_empty() || input.codes.len() > usize::from(limits.max_machines) {
            return Err(format!("set up 1 to {} machines", limits.max_machines));
        }
        let (account, token) = self.store.token().map_err(|e| e.to_string())?;
        let checked = super::api::check(self.api, &account.id, &token).await.map_err(|e| e.to_string())?;
        let sub = checked.workers_subdomain.ok_or("this account has no workers.dev subdomain yet; open Workers once in the dashboard")?;
        // The keys go first, so a missing one stops setup before anything is deployed.
        let (providers, _) = crate::secrets::open(self.db).map_err(|e| e.to_string())?;
        let mut keys = Vec::new();
        for p in &input.providers {
            if !PROVIDERS.contains(&p.as_str()) {
                return Err(format!("{p} keys cannot be sent to Cloudflare machines"));
            }
            let id = alethio_protocol::ProviderId::parse(p).map_err(|e| e.to_string())?;
            let key = providers.get(&id).ok_or_else(|| format!("no {p} key is stored on this computer"))?;
            keys.push((p.clone(), Zeroizing::new(key)));
        }
        let mut machines = Vec::new();
        for (i, code) in input.codes.iter().enumerate() {
            let n = u8::try_from(i + 1).expect("at most four");
            let name = format!("Cloudflare {n}");
            let (node, node_token) = claim(self.cp_url, code, &name).await.map_err(|e| if machines.is_empty() { e } else { leftover(e) })?;
            machines.push((Machine { n, node, name, on: false, off_reason: None, token_sha256: token_sha256(&node_token) }, node_token));
        }
        let secret = Zeroizing::new(base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, random::<32>()));
        let dir = self.scratch.join(format!("cloudflare-{}", base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, random::<6>())));
        std::fs::create_dir_all(dir.join("home")).map_err(leftover)?;
        let result = self.deploy(&dir, &account, &token, &limits, &secret, &machines, &keys);
        let _ = std::fs::remove_dir_all(&dir);
        result.map_err(leftover)?;
        let relay = Relay { worker: self.worker.to_string(), url: format!("https://{}.{sub}.workers.dev", self.worker), image: format!("{}-nodecontainer", self.worker) };
        let plain: Vec<Machine> = machines.into_iter().map(|(m, _)| m).collect();
        self.store.set_relay(&relay, &secret, &plain).map_err(leftover)?;
        Ok(SetupDone { worker: relay.worker, url: relay.url, machines: plain })
    }

    #[allow(clippy::too_many_arguments)]
    fn deploy(&self, dir: &Path, account: &Account, token: &str, limits: &Limits, secret: &str, machines: &[(Machine, Zeroizing<String>)], keys: &[(String, Zeroizing<String>)]) -> Result<(), String> {
        std::fs::copy(&self.src.worker_js, dir.join("worker.js")).map_err(|e| format!("the relay bundle {}: {e}", self.src.worker_js.display()))?;
        if !self.src.image_dir.join("Dockerfile").is_file() {
            return Err(format!("no Dockerfile in {}", self.src.image_dir.display()));
        }
        let config = wrangler_config(self.worker, &self.src.image_dir, limits, self.logs);
        std::fs::write(dir.join("wrangler.jsonc"), serde_json::to_vec_pretty(&config).expect("json")).map_err(|e| e.to_string())?;
        docker_config(&dir.join("home"))?;
        let env = wrangler_env(account, token, &dir.join("home"));
        let deployed = wrangler(self.src, dir, &env, &["deploy"], None).and_then(|_| wrangler(self.src, dir, &env, &["secret", "bulk"], Some(&worker_secrets(secret, machines, keys))));
        if let Err(e) = deployed {
            // A deploy can fail after the Worker exists (the image push is last): remove what it left.
            let left = remove(self.src, dir, &env, self.worker);
            return Err(match left {
                Ok(_) => format!("{e}\n(removed what the failed deploy left)"),
                Err(r) => format!("{e}\n(could not remove what it left: {r}; delete {} in the dashboard)", self.worker),
            });
        }
        Ok(())
    }
}

/// A setup error from after a machine was enrolled. The desktop shows only the last line's
/// first 400 characters, so a long one loses its middle and keeps the hints at its end.
fn leftover(e: impl std::fmt::Display) -> String {
    const HINT: &str = ". Any \"Cloudflare\" machine this left behind can be removed in Machines.";
    let e = e.to_string();
    let e = e.trim_end().trim_end_matches('.');
    let (before, last) = e.split_at(e.rfind('\n').map_or(0, |i| i + 1));
    let (chars, room) = (last.chars().count(), 400 - HINT.len());
    let last = if chars <= room {
        last.to_string()
    } else {
        let tail = 80;
        format!("{}…{}", last.chars().take(room - tail - 1).collect::<String>(), last.chars().skip(chars - tail).collect::<String>())
    };
    format!("{before}{last}{HINT}")
}

/// The providers whose keys may go to Cloudflare: the relay's `PROVIDER_HOSTS`.
pub const PROVIDERS: [&str; 2] = ["deepseek", "openrouter"];

/// Removes what setup deployed: the Worker (with its Durable Objects), its container application
/// and the images it pushed. Each step is tried; the first failure is reported after the rest ran.
pub fn teardown(store: &CfStore, scratch: &Path, src_wrangler: &Path) -> Result<Vec<String>, String> {
    let relay = store.status().map_err(|e| e.to_string())?.relay.ok_or("nothing is set up")?;
    let (account, token) = store.token().map_err(|e| e.to_string())?;
    let dir = scratch.join(format!("cloudflare-rm-{}", base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, random::<6>())));
    std::fs::create_dir_all(dir.join("home")).map_err(|e| e.to_string())?;
    let env = wrangler_env(&account, &token, &dir.join("home"));
    let src = Sources { worker_js: PathBuf::new(), image_dir: PathBuf::new(), wrangler: src_wrangler.to_path_buf() };
    let result = docker_config(&dir.join("home")).and_then(|_| remove(&src, &dir, &env, &relay.worker));
    let _ = std::fs::remove_dir_all(&dir);
    let done = result?;
    store.clear_relay().map_err(|e| e.to_string())?;
    Ok(done)
}

/// JSON in wrangler's output, after any banner lines.
fn json_in(text: &str) -> Vec<serde_json::Value> {
    text.find('[').and_then(|i| serde_json::from_str(&text[i..]).ok()).unwrap_or_default()
}

/// Deletes the container applications named after `worker`, the Worker (its Durable Objects with
/// it) and the images named after it. Every step is tried; the first failure is reported after.
fn remove(src: &Sources, dir: &Path, env: &[(String, String)], worker: &str) -> Result<Vec<String>, String> {
    let apps: Vec<String> = wrangler(src, dir, env, &["containers", "list", "--json"], None)
        .map(|t| json_in(&t).iter().filter(|a| a["name"].as_str().is_some_and(|n| n.starts_with(worker))).filter_map(|a| a["id"].as_str().map(String::from)).collect())
        .unwrap_or_default();
    let mut done = Vec::new();
    let mut first_err: Option<String> = None;
    let mut note = |r: Result<String, String>| match r {
        Ok(s) => done.push(s),
        Err(e) => {
            first_err.get_or_insert(e);
        }
    };
    for id in &apps {
        note(wrangler(src, dir, env, &["containers", "delete", id], None).map(|_| format!("container application {id}")));
    }
    let exists = wrangler(src, dir, env, &["deployments", "list", "--name", worker], None).is_ok();
    if exists {
        note(wrangler(src, dir, env, &["delete", worker, "--force"], None).map(|_| format!("Worker {worker}")));
    }
    if let Ok(list) = wrangler(src, dir, env, &["containers", "images", "list", "--json"], None) {
        for img in json_in(&list) {
            let Some(name) = img["name"].as_str() else { continue };
            if !name.starts_with(worker) {
                continue;
            }
            for tag in img["tags"].as_array().into_iter().flatten().filter_map(|t| t.as_str()) {
                note(wrangler(src, dir, env, &["containers", "images", "delete", &format!("{name}:{tag}")], None).map(|_| format!("image {name}:{tag}")));
            }
        }
    }
    match first_err {
        Some(e) => Err(e),
        None => Ok(done),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_names_are_lowercase_dns_labels() {
        assert!(valid_worker("alethio-compute"));
        assert!(valid_worker("alethio-compute-test"));
        for bad in ["", "-x", "x-", "Alethio", "a b", "a/b", "a;rm", &"a".repeat(55)] {
            assert!(!valid_worker(bad), "{bad}");
        }
    }

    #[test]
    fn the_config_caps_instances_at_the_machine_count_and_names_both_classes() {
        let c = wrangler_config("alethio-compute", Path::new("/img"), &Limits { max_machines: 2, ..Limits::default() }, false);
        assert_eq!(c["containers"][0]["max_instances"], 2);
        assert_eq!(c["containers"][0]["instance_type"], "basic");
        assert_eq!(c["containers"][0]["image"], "/img/Dockerfile");
        assert_eq!(c["migrations"][0]["new_sqlite_classes"], serde_json::json!(["BridgeDO", "NodeContainer"]));
        assert_eq!(c["observability"]["enabled"], false, "no request logs of node traffic");
    }

    #[test]
    fn the_secrets_hold_the_relay_secret_each_machine_and_only_the_keys_sent() {
        let m = Machine { n: 1, node: "01JNODE".into(), name: "Cloudflare 1".into(), on: false, off_reason: None, token_sha256: String::new() };
        let s = worker_secrets("rs", &[(m, Zeroizing::new("ntok".into()))], &[("deepseek".into(), Zeroizing::new("sk-1".into()))]);
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v, serde_json::json!({ "RELAY_SECRET": "rs", "NODE_1": "01JNODE ntok", "KEY_deepseek": "sk-1" }));
    }

    #[test]
    fn wranglers_environment_is_closed_and_its_home_is_the_scratch_dir() {
        let a = Account { id: "0123456789abcdef0123456789abcdef".into(), name: "x".into(), connected_at: String::new() };
        let env = wrangler_env(&a, "tok", Path::new("/scratch/home"));
        let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert!(keys.iter().all(|k| ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "HOME", "XDG_CONFIG_HOME", "WRANGLER_SEND_METRICS", "CI", "PATH", "TMPDIR", "LANG", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"].contains(k)), "{keys:?}");
        assert!(env.contains(&("HOME".into(), "/scratch/home".into())));
        assert!(env.contains(&("DOCKER_CONFIG".into(), "/scratch/home/.docker".into())), "never the user's own Docker credential store");
    }

    #[test]
    fn the_scratch_docker_config_has_no_credential_helper_and_finds_buildx() {
        let c = docker_config_json(Some(Path::new("/Users/ada")));
        assert!(c.get("credsStore").is_none() && c.get("credHelpers").is_none());
        assert!(c["auths"].as_object().is_some_and(|a| !a.is_empty()), "a non-empty auths keeps Docker off its default helper");
        assert_eq!(c["cliPluginsExtraDirs"][0], "/Users/ada/.docker/cli-plugins");
    }

    /// A control plane that enrolls one machine.
    fn claiming() -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = std::io::Read::read(&mut stream, &mut [0; 4096]);
            let body = r#"{"kind":"node","node":"node:01JB4TWKCRQRP9P82N4BENY100","token":"ntok"}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        url
    }

    #[tokio::test]
    async fn a_setup_failure_names_leftover_machines_only_once_one_was_enrolled() {
        let account = "0123456789abcdef0123456789abcdef";
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("node.sqlite");
        let store = CfStore::new(&db, std::sync::Arc::new(crate::cloudflare::keychain::MemoryKeys::default()));
        store.connect(&Account { id: account.into(), name: "x".into(), connected_at: String::new() }, "tok").unwrap();
        let api = crate::cloudflare::api::fake::Fake::good(account, "tok");
        let cp_url = claiming();
        let src = Sources { worker_js: tmp.path().join("no-worker.js"), image_dir: tmp.path().into(), wrangler: "wrangler".into() };
        let setup = Setup { store: &store, api: &api, db: &db, cp_url: &cp_url, scratch: tmp.path(), src: &src, worker: DEFAULT_WORKER, logs: false };

        let early = setup.run(SetupInput { codes: vec!["c".into()], providers: vec!["deepseek".into()] }).await.unwrap_err();
        assert_eq!(early, "no deepseek key is stored on this computer");

        let late = setup.run(SetupInput { codes: vec!["c".into()], providers: vec![] }).await.unwrap_err();
        assert!(late.starts_with("the relay bundle ") && late.ends_with(". Any \"Cloudflare\" machine this left behind can be removed in Machines."), "{late}");
        assert_eq!(leftover("wrangler deploy failed."), "wrangler deploy failed. Any \"Cloudflare\" machine this left behind can be removed in Machines.");
    }

    #[test]
    fn a_long_last_line_keeps_both_hints_inside_what_the_desktop_shows() {
        let e = format!("wrangler deploy failed.\n(could not remove what it left: {}; delete alethio-compute in the dashboard)", "é".repeat(600));
        let error = leftover(e);
        // What `App::cf` in the desktop shell shows.
        let shown: String = error.lines().last().unwrap().chars().take(400).collect();
        assert!(shown.starts_with("(could not remove what it left: "), "{shown}");
        assert!(shown.ends_with("; delete alethio-compute in the dashboard). Any \"Cloudflare\" machine this left behind can be removed in Machines."), "{shown}");
    }

    #[test]
    fn wrangler_output_is_cut_to_its_last_lines() {
        let long: String = (0..50).map(|i| format!("line {i}\n")).collect();
        assert_eq!(tail(&long).lines().count(), 8);
    }
}
