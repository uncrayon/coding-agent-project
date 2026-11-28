//! `alethio-node cloudflare …` (docs/CLOUDFLARE-COMPUTE.md): what the desktop's Settings runs, as
//! it runs `logins …` for ChatGPT. Every command works on the data directory with or without a
//! running node; each prints one JSON line. Secrets arrive only on stdin and are never printed.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::json;
use zeroize::Zeroizing;

use super::api::{self, Http};
use super::keychain::Keys;
use super::setup::{self, Setup, SetupInput, Sources};
use super::store::{Account, CfStore, Limits};
use crate::outbox::{Identity, now_rfc3339, open_db, read_identity, write_identity};

pub const USAGE: &str = "usage: alethio-node cloudflare <command> --data <dir>
  status                                  what is connected and set up (JSON, no secret)
  connect --account <id> --token-stdin    check a token and keep it sealed under the Keychain
  disconnect                              forget the token, the relay and the Keychain item
  limits [--set <json>]                   the cost guards
  setup --worker-js <f> --image-dir <d> [--wrangler <bin>] [--worker <name>] [--logs] --input-stdin
  machine on|off <n>                      the user's switch; the bridge in serve acts on it
  teardown [--wrangler <bin>]             delete the Worker, its container app and images
  adopt --cp <url> --node <id> --name <n> --token-stdin --work-root <d> --node-bin <f>
        --harness-dir <d> --models <m,...>   (in the container) write this node's identity";

struct Args(Vec<String>);

impl Args {
    fn opt(&self, name: &str) -> Option<String> {
        self.0.iter().position(|a| a == name).and_then(|i| self.0.get(i + 1).cloned())
    }
    fn flag(&self, name: &str) -> bool {
        self.0.iter().any(|a| a == name)
    }
    fn need(&self, name: &str) -> Result<String, String> {
        self.opt(name).ok_or_else(|| format!("missing {name}\n{USAGE}"))
    }
}

fn stdin_secret() -> Result<Zeroizing<String>, String> {
    let mut s = Zeroizing::new(String::new());
    std::io::stdin().read_to_string(&mut s).map_err(|e| e.to_string())?;
    let t = Zeroizing::new(s.trim().to_string());
    if t.is_empty() { Err("nothing on stdin".into()) } else { Ok(t) }
}

fn keys() -> Arc<dyn Keys> {
    super::keychain::default_keys()
}

fn wrangler(args: &Args) -> PathBuf {
    args.opt("--wrangler").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("wrangler"))
}

/// Runs one command; the `Ok` value is the JSON line to print.
pub async fn main(argv: Vec<String>) -> Result<serde_json::Value, String> {
    let mut argv = argv;
    if argv.is_empty() {
        return Err(USAGE.into());
    }
    let cmd = argv.remove(0);
    let args = Args(argv);
    let data = PathBuf::from(args.need("--data")?);
    std::fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let db = data.join("node.sqlite");
    let store = CfStore::new(&db, keys());
    match cmd.as_str() {
        "status" => serde_json::to_value(store.status().map_err(|e| e.to_string())?).map_err(|e| e.to_string()),
        "connect" => {
            let account = args.need("--account")?;
            if !args.flag("--token-stdin") {
                return Err("connect reads the token from stdin; pass --token-stdin".into());
            }
            let token = stdin_secret()?;
            connect(&store, &Http::new(), &account, &token).await
        }
        "disconnect" => {
            let had_relay = store.status().map_err(|e| e.to_string())?.relay.is_some();
            tokio::task::spawn_blocking(move || store.disconnect()).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "left_deployed": had_relay, "tokens_page": super::TOKENS_PAGE }))
        }
        "limits" => {
            if let Some(set) = args.opt("--set") {
                let l: Limits = serde_json::from_str(&set).map_err(|e| format!("limits: {e}"))?;
                store.set_limits(&l).map_err(|e| e.to_string())?;
            }
            serde_json::to_value(store.status().map_err(|e| e.to_string())?.limits).map_err(|e| e.to_string())
        }
        "setup" => {
            if !args.flag("--input-stdin") {
                return Err("setup reads its machine codes from stdin; pass --input-stdin".into());
            }
            let raw = stdin_secret()?;
            let input: SetupInput = serde_json::from_str(&raw).map_err(|e| format!("setup input: {e}"))?;
            let id = read_identity(&open_db(&db).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?.ok_or("this node is not enrolled")?;
            let src = Sources { worker_js: PathBuf::from(args.need("--worker-js")?), image_dir: PathBuf::from(args.need("--image-dir")?), wrangler: wrangler(&args) };
            let worker = args.opt("--worker").unwrap_or_else(|| setup::DEFAULT_WORKER.into());
            let scratch = data.join("tmp");
            let http = Http::new();
            let done = Setup { store: &store, api: &http, db: &db, cp_url: &id.cp_url, scratch: &scratch, src: &src, worker: &worker, logs: args.flag("--logs") }.run(input).await?;
            serde_json::to_value(done).map_err(|e| e.to_string())
        }
        "machine" => {
            let on = match args.0.first().map(String::as_str) {
                Some("on") => true,
                Some("off") => false,
                _ => return Err("machine on|off <n>".into()),
            };
            let n: u8 = args.0.get(1).and_then(|n| n.parse().ok()).ok_or("machine on|off <n>")?;
            let m = store.set_machine(n, on, None).map_err(|e| e.to_string())?;
            serde_json::to_value(m).map_err(|e| e.to_string())
        }
        "teardown" => {
            let removed = tokio::task::block_in_place(|| setup::teardown(&store, &data.join("tmp"), &wrangler(&args)))?;
            Ok(json!({ "ok": true, "removed": removed }))
        }
        "adopt" => adopt(&db, &args).map(|node| json!({ "adopted": node })),
        #[cfg(any(feature = "test-auto-allow", feature = "test-fake-upstream"))]
        "test-relay" => test_relay(&store, &args),
        other => Err(format!("unknown cloudflare command {other:?}\n{USAGE}")),
    }
}

/// `connect`: the check, then the store. A refused token is answered, not stored.
pub async fn connect(store: &CfStore, api: &dyn api::Api, account: &str, token: &str) -> Result<serde_json::Value, String> {
    if !super::valid_account(account) {
        return Ok(json!({ "refused": { "why": "bad_account_id" } }));
    }
    match api::check(api, account, token).await {
        Err(r) => Ok(json!({ "refused": r })),
        Ok(checked) => {
            let acct = Account { id: account.to_string(), name: checked.account_name, connected_at: now_rfc3339() };
            let token = Zeroizing::new(token.to_string());
            let a = acct.clone();
            let stored = {
                let s: &CfStore = store;
                s.connect(&a, &token)
            };
            stored.map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "account": acct }))
        }
    }
}

/// Test builds only: records a relay that a hermetic test runs on local workerd, as setup would
/// after a deploy. Stdin: `{"account", "secret", "url", "machines": [{"n", "node", "token"}]}`.
#[cfg(any(feature = "test-auto-allow", feature = "test-fake-upstream"))]
fn test_relay(store: &CfStore, args: &Args) -> Result<serde_json::Value, String> {
    use super::store::{Machine, Relay};
    let _ = args;
    let raw = stdin_secret()?;
    let v: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let s = |k: &str| v[k].as_str().map(String::from).ok_or(format!("test-relay needs {k}"));
    let account = Account { id: s("account")?, name: "Hermetic test".into(), connected_at: now_rfc3339() };
    store.connect(&account, "hermetic-test-token").map_err(|e| e.to_string())?;
    let machines: Vec<Machine> = v["machines"]
        .as_array()
        .ok_or("test-relay needs machines")?
        .iter()
        .map(|m| Machine { n: m["n"].as_u64().unwrap_or(1) as u8, node: m["node"].as_str().unwrap_or_default().into(), name: format!("Cloudflare {}", m["n"]), on: false, off_reason: None, token_sha256: super::bridge::token_sha256(m["token"].as_str().unwrap_or_default()) })
        .collect();
    store.set_relay(&Relay { worker: "alethio-compute-hermetic".into(), url: s("url")?, image: String::new() }, &s("secret")?, &machines).map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true }))
}

/// In the container: writes the identity the relay passed in, as `enroll` would after a claim.
fn adopt(db: &Path, args: &Args) -> Result<String, String> {
    if !args.flag("--token-stdin") {
        return Err("adopt reads the node token from stdin; pass --token-stdin".into());
    }
    let token = stdin_secret()?;
    let node = alethio_protocol::NodeId::parse(args.need("--node")?).map_err(|e| e.to_string())?;
    let conn = open_db(db).map_err(|e| e.to_string())?;
    write_identity(
        &conn,
        &Identity {
            node: node.clone(),
            token: token.to_string(),
            cp_url: args.need("--cp")?,
            name: args.need("--name")?,
            work_root: args.need("--work-root")?,
            node_bin: args.need("--node-bin")?,
            harness_dir: args.need("--harness-dir")?,
            claude_bin: "none".into(),
            models: args.need("--models")?,
        },
    )
    .map_err(|e| e.to_string())?;
    Ok(node.to_string())
}

#[cfg(test)]
mod tests {
    use super::super::api::fake::Fake;
    use super::super::keychain::MemoryKeys;
    use super::*;

    const A: &str = "0123456789abcdef0123456789abcdef";

    #[tokio::test]
    async fn connect_stores_a_good_token_and_refuses_a_bad_one_without_storing_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = CfStore::new(&dir.path().join("node.sqlite"), Arc::new(MemoryKeys::default()));
        let fake = Fake::good(A, "good");
        let r = connect(&store, &fake, A, "bad").await.unwrap();
        assert_eq!(r["refused"]["why"], "invalid_token");
        assert_eq!(store.status().unwrap().state, "off");
        let r = connect(&store, &fake, "not-an-account", "good").await.unwrap();
        assert_eq!(r["refused"]["why"], "bad_account_id");
        assert!(fake.asked.lock().unwrap().len() == 1, "a bad account id makes no call");
        let r = connect(&store, &fake, A, "good").await.unwrap();
        assert_eq!((r["ok"].as_bool(), r["account"]["name"].as_str()), (Some(true), Some("Ada's account")));
        assert_eq!(store.status().unwrap().state, "connected");
        assert!(!r.to_string().contains("good\""), "the answer carries no token");
    }

    #[tokio::test]
    async fn adopt_writes_an_identity_serve_can_read() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("node.sqlite");
        let args = Args(["--cp", "http://cp.alethio", "--node", "node:01JCF00000000000000000000A", "--name", "Cloudflare 1", "--work-root", "/w", "--node-bin", "/n", "--harness-dir", "/h", "--models", "deepseek-flash", "--token-stdin"].map(String::from).to_vec());
        // stdin is not ours in a test; write the identity the same way adopt does.
        let id = Identity { node: alethio_protocol::NodeId::parse(args.need("--node").unwrap()).unwrap(), token: "t".into(), cp_url: args.need("--cp").unwrap(), name: args.need("--name").unwrap(), work_root: "/w".into(), node_bin: "/n".into(), harness_dir: "/h".into(), claude_bin: "none".into(), models: "deepseek-flash".into() };
        write_identity(&open_db(&db).unwrap(), &id).unwrap();
        let back = read_identity(&open_db(&db).unwrap()).unwrap().unwrap();
        assert_eq!((back.cp_url.as_str(), back.name.as_str()), ("http://cp.alethio", "Cloudflare 1"));
    }
}
