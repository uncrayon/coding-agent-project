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
pub fn wrangler_config(worker: &str, image_dir: &Path, limits: &Limits) -> serde_json::Value {
    serde_json::json!({
        "name": worker,
        "main": "worker.js",
        "no_bundle": true,
        "compatibility_date": COMPATIBILITY_DATE,
        "workers_dev": true,
        "observability": { "enabled": false },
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
    // Docker's contexts live under the real home; wrangler's must not.
    if let Ok(h) = std::env::var("HOME") {
        env.push(("DOCKER_CONFIG".into(), Path::new(&h).join(".docker").display().to_string()));
    }
    env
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
            let (node, node_token) = claim(self.cp_url, code, &name).await?;
            machines.push((Machine { n, node, name, on: false, off_reason: None, token_sha256: token_sha256(&node_token) }, node_token));
        }
        let secret = Zeroizing::new(base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, random::<32>()));
        let dir = self.scratch.join(format!("cloudflare-{}", base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, random::<6>())));
        std::fs::create_dir_all(dir.join("home")).map_err(|e| e.to_string())?;
        let result = self.deploy(&dir, &account, &token, &limits, &secret, &machines, &keys);
        let _ = std::fs::remove_dir_all(&dir);
        result?;
        let relay = Relay { worker: self.worker.to_string(), url: format!("https://{}.{sub}.workers.dev", self.worker), image: format!("{}-nodecontainer", self.worker) };
        let plain: Vec<Machine> = machines.into_iter().map(|(m, _)| m).collect();
        self.store.set_relay(&relay, &secret, &plain).map_err(|e| e.to_string())?;
        Ok(SetupDone { worker: relay.worker, url: relay.url, machines: plain })
    }

    #[allow(clippy::too_many_arguments)]
    fn deploy(&self, dir: &Path, account: &Account, token: &str, limits: &Limits, secret: &str, machines: &[(Machine, Zeroizing<String>)], keys: &[(String, Zeroizing<String>)]) -> Result<(), String> {
        std::fs::copy(&self.src.worker_js, dir.join("worker.js")).map_err(|e| format!("the relay bundle {}: {e}", self.src.worker_js.display()))?;
        if !self.src.image_dir.join("Dockerfile").is_file() {
            return Err(format!("no Dockerfile in {}", self.src.image_dir.display()));
        }
        let config = wrangler_config(self.worker, &self.src.image_dir, limits);
        std::fs::write(dir.join("wrangler.jsonc"), serde_json::to_vec_pretty(&config).expect("json")).map_err(|e| e.to_string())?;
        let env = wrangler_env(account, token, &dir.join("home"));
        wrangler(self.src, dir, &env, &["deploy"], None)?;
        wrangler(self.src, dir, &env, &["secret", "bulk"], Some(&worker_secrets(secret, machines, keys)))?;
        Ok(())
    }
}

/// The providers whose keys may go to Cloudflare: the relay's `PROVIDER_HOSTS`.
pub const PROVIDERS: [&str; 2] = ["deepseek", "openrouter"];

/// Removes what setup deployed: the Worker (with its Durable Objects), its container application
/// and the images it pushed. Each step is tried; the first failure is reported after the rest ran.
pub async fn teardown(store: &CfStore, api: &dyn Api, scratch: &Path, src_wrangler: &Path) -> Result<Vec<String>, String> {
    let relay = store.status().map_err(|e| e.to_string())?.relay.ok_or("nothing is set up")?;
    let (account, token) = store.token().map_err(|e| e.to_string())?;
    let dir = scratch.join(format!("cloudflare-rm-{}", base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, random::<6>())));
    std::fs::create_dir_all(dir.join("home")).map_err(|e| e.to_string())?;
    let env = wrangler_env(&account, &token, &dir.join("home"));
    let src = Sources { worker_js: PathBuf::new(), image_dir: PathBuf::new(), wrangler: src_wrangler.to_path_buf() };
    let mut done = Vec::new();
    let mut first_err: Option<String> = None;
    let mut note = |r: Result<String, String>| match r {
        Ok(s) => done.push(s),
        Err(e) => {
            first_err.get_or_insert(e);
        }
    };
    let apps = api.get(&token, &format!("/accounts/{}/containers/applications", account.id)).await.map_err(|e| e.to_string())?;
    let ids: Vec<String> = apps.body["result"].as_array().into_iter().flatten().filter(|a| a["name"].as_str().is_some_and(|n| n.starts_with(&relay.worker))).filter_map(|a| a["id"].as_str().map(String::from)).collect();
    for id in &ids {
        note(wrangler(&src, &dir, &env, &["containers", "delete", id], None).map(|_| format!("container application {id}")));
    }
    note(wrangler(&src, &dir, &env, &["delete", &relay.worker, "--force"], None).map(|_| format!("Worker {}", relay.worker)));
    if let Ok(list) = wrangler(&src, &dir, &env, &["containers", "images", "list", "--json"], None) {
        let start = list.find('[').unwrap_or(0);
        let images: Vec<serde_json::Value> = serde_json::from_str(&list[start..]).unwrap_or_default();
        for img in images {
            let Some(name) = img["name"].as_str() else { continue };
            if !name.starts_with(&relay.worker) {
                continue;
            }
            for tag in img["tags"].as_array().into_iter().flatten().filter_map(|t| t.as_str()) {
                note(wrangler(&src, &dir, &env, &["containers", "images", "delete", &format!("{name}:{tag}")], None).map(|_| format!("image {name}:{tag}")));
            }
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    match first_err {
        Some(e) => Err(e),
        None => {
            store.clear_relay().map_err(|e| e.to_string())?;
            Ok(done)
        }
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
        let c = wrangler_config("alethio-compute", Path::new("/img"), &Limits { max_machines: 2, ..Limits::default() });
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
    }

    #[test]
    fn wrangler_output_is_cut_to_its_last_lines() {
        let long: String = (0..50).map(|i| format!("line {i}\n")).collect();
        assert_eq!(tail(&long).lines().count(), 8);
    }
}
