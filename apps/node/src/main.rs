//! `alethio-node`: `enroll` claims a node pairing code, `serve` runs the node link, the
//! harness supervisor and the loopback gateway and hub. `secrets`, `mcp` and `harnesses` are
//! the node's local-user commands. `guard` runs one program and kills its group when its parent dies; `guard --self-test` is the
//! sandbox self-test's probe, run by the node under the profile. `run-once` (feature `test-auto-allow` only) runs one session
//! with no control plane and every approval allowed, for `smoke-acp.sh`.

use std::io::Read as _;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use alethio_node::connector::{self, JobHandler, Link};
use alethio_node::gateway::plan::PlanConfig;
use alethio_node::gateway::{Gateway, GatewayProfile, PlanDeps, TestLimits, pricing::PriceTable};
use alethio_node::hub::Hub;
use alethio_node::hub::trust::{TrustTable, launch_sha256};
use alethio_node::launch::probe::{ProbeSchedule, Prober};
use alethio_node::launch::{HarnessPaths, ProxyEnv};
use alethio_node::logins::chatgpt::{BrokerStore, ChatgptBroker, Keychain};
use alethio_node::logins::{Logins, Sandboxing, SignOutOpts};
use alethio_node::peer::PeerSupport;
use alethio_node::outbox::{Identity, Result, Store, open_db, read_identity, write_identity};
use alethio_node::supervisor::{self, Config, Local, Policy, Supervisor};
use alethio_node::test_hooks::{TestHooks, gateway_profile, plan_config, refuse_to_start};
use alethio_node::tokens::Tokens;
use alethio_node::{local_http, secrets};
use alethio_protocol::login_policy::login_policy;
use alethio_protocol::*;
use futures::FutureExt;

mod features;

const USAGE: &str = "usage:
  alethio-node enroll --cp <url> --data <dir> --work-root <dir> (--code-stdin | --code <code>)
                      [--name <name>] [--models <m1,m2>] [--node-bin <path>] [--claude-bin <path>] [--harness-dir <dir>]
  alethio-node serve --data <dir> [--local-port <n>] [--harness-proxy-env keep|drop]
                     [--gateway-test-limits max_calls=<n>,max_output_tokens=<n>]
                     [--max-live-sessions <n>] [--unsafe-trust-peer-pid <pid>] [--container-image <ref>]
                     [--cp-failover-ms <n>] [--features mirror] [--mirror-allow-file]
                     [--claude-bin <path|none>] [--node-bin <path>] [--harness-dir <dir>] [--probe-timeouts <ms,…>] [--status-lines]
  alethio-node secrets set <provider/<id> | mcp/<server>/<VAR> | a2a/<agent>/token> --stdin --data <dir>
  alethio-node secrets list --data <dir>
  alethio-node secrets providers --data <dir>
  alethio-node secrets delete provider/<id> --data <dir>
  alethio-node identity --data <dir>
  alethio-node mcp list --data <dir>
  alethio-node mcp trust <server> <launch_sha256> --data <dir>
  alethio-node harnesses --data <dir>
  alethio-node dolt install --from-image <ref> --data <dir>
  alethio-node endpoints set <cp> <url> --data <dir>
  alethio-node endpoints list --data <dir>
  alethio-node repo push <repo> --dir <git dir> [--trunk main] --data <dir>
  alethio-node repo clone <repo> <dest> --data <dir>
  alethio-node logins status [--json] --data <dir>
  alethio-node logins check [chatgpt|claude] --data <dir>
  alethio-node logins chatgpt sign-in --consent-background-use --data <dir>
  alethio-node logins chatgpt cancel --data <dir>
  alethio-node logins chatgpt sign-out [--forget-registration] [--without-revoking] [--offline] --data <dir>
  alethio-node logins claude sign-in|sign-out --data <dir>
  alethio-node logins stop-unsandboxed --data <dir>
  alethio-node cloudflare <status|connect|disconnect|limits|setup|machine|teardown|adopt> --data <dir>
  alethio-node guard --parent <pid> --grace-ms <n> [--keep-fd <n>] -- <program> <args…>
  alethio-node guard --self-test --node-pid <pid> --user-home <dir> --canary <file> --outside <file> --socket <path> --session-home <dir>";

struct Args(Vec<String>);

impl Args {
    fn opt(&self, name: &str) -> Option<String> {
        self.0.iter().position(|a| a == name).and_then(|i| self.0.get(i + 1).cloned())
    }
    fn flag(&self, name: &str) -> bool {
        self.0.iter().any(|a| a == name)
    }
    fn need(&self, name: &str) -> Result<String> {
        self.opt(name).ok_or_else(|| format!("missing {name}\n{USAGE}").into())
    }
}

fn on_path(bin: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join(bin)).find(|f| f.is_file()))
}

fn default_harness_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("harness")
}

fn private_dir(p: &Path) -> Result<PathBuf> {
    std::fs::create_dir_all(p)?;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o700))?;
    Ok(std::fs::canonicalize(p)?)
}

fn paths_from(args: &Args) -> Result<HarnessPaths> {
    let resolve = |flag: &str, bin: &str| -> Result<PathBuf> {
        args.opt(flag).map(PathBuf::from).or_else(|| on_path(bin)).ok_or_else(|| format!("{bin} not found; pass {flag}").into())
    };
    Ok(HarnessPaths {
        node_bin: resolve("--node-bin", "node")?,
        claude_bin: resolve("--claude-bin", "claude")?,
        harness_dir: args.opt("--harness-dir").map(PathBuf::from).unwrap_or_else(default_harness_dir),
    })
}

async fn enroll(args: Args) -> Result<()> {
    let cp = args.need("--cp")?;
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let work_root = private_dir(Path::new(&args.need("--work-root")?))?;
    let code = if args.flag("--code-stdin") {
        let mut s = String::new();
        std::io::stdin().read_to_string(&mut s)?;
        s.trim().to_string()
    } else {
        args.need("--code")?
    };
    let name = args.opt("--name").unwrap_or_else(|| "laptop".into());
    let paths = paths_from(&args)?;
    let body = serde_json::to_string(&PairClaimRequest { code, kind: PairKind::Node, name: name.clone() })?;
    let (status, text) = alethio_node::http::post_json(&cp, "/api/pair/claim", &body).await?;
    if status != 200 {
        return Err(format!("pair claim returned {status}: {text}").into());
    }
    let PairClaimResponse::Node { node, token } = parse_json::<PairClaimResponse>(&text)? else {
        return Err("pair claim did not return a node".into());
    };
    let conn = open_db(&data.join("node.sqlite"))?;
    write_identity(
        &conn,
        &Identity {
            node: node.clone(),
            token,
            cp_url: cp,
            name,
            work_root: work_root.display().to_string(),
            node_bin: paths.node_bin.display().to_string(),
            harness_dir: paths.harness_dir.display().to_string(),
            claude_bin: paths.claude_bin.display().to_string(),
            models: args.opt("--models").unwrap_or_else(|| "deepseek-flash".into()),
        },
    )?;
    println!("ENROLLED {node}");
    Ok(())
}

/// The gateway, the hub and the loopback server they share.
/// `peer_ok` false (the peer self-test failed) makes every session token's peer `Unknown`, so the
/// loopback server refuses them all, as it must when it cannot tell who connected.
async fn local_services(args: &Args, data: &Path, store: &Arc<Store>, profile: GatewayProfile, git: Option<alethio_node::gitproxy::GitUpstream>, peer_ok: bool, admin: Option<local_http::Admin>) -> Result<Local> {
    let db = data.join("node.sqlite");
    let (providers, mcp) = secrets::open(&db)?;
    let limits = args.opt("--gateway-test-limits").map(|s| s.parse::<TestLimits>()).transpose()?;
    let proxy_env = match args.opt("--harness-proxy-env").as_deref() {
        None | Some("keep") => ProxyEnv::Keep,
        Some("drop") => ProxyEnv::Drop,
        Some(other) => return Err(format!("--harness-proxy-env takes keep or drop, not {other:?}").into()),
    };
    for v in secrets::all_values(&db) {
        store.redactor.add(&v);
    }
    secrets::watch(&db, store.redactor.clone(), Duration::from_millis(500));
    let tokens = Arc::new(Tokens::new(store.redactor.clone()));
    let gateway = Gateway::new(store.clone(), profile, PriceTable::bundled(), providers, limits, tokens.clone());
    let hub = Hub::new(store.clone(), mcp, TrustTable::new(&db));
    let port: u16 = args.opt("--local-port").map(|p| p.parse()).transpose()?.unwrap_or(0);
    let trusted_pid: Option<i32> = args.opt("--unsafe-trust-peer-pid").map(|p| p.parse()).transpose()?;
    if let Some(pid) = trusted_pid {
        eprintln!("WARN unsafe-trust-peer-pid {pid}: that process may present any session's token");
    }
    let groups_store = store.clone();
    let peers = local_http::PeerCheck {
        groups: Arc::new(move || {
            if !peer_ok {
                return vec![];
            }
            let rows = groups_store.sessions_in_states(&["starting", "running", "idle"]).unwrap_or_default();
            alethio_node::peer::live_leaders(rows)
        }),
        trusted_pid,
    };
    let server = local_http::bind_node(port, tokens.clone(), gateway.clone(), hub.clone(), Some(peers), git, admin).await?;
    eprintln!("serve: loopback gateway and hub on {}", server.addr);
    Ok(Local { tokens, gateway, hub, url: format!("http://{}", server.addr), proxy_env })
}

/// The sandbox every launch takes while a login is on (M5.2 §1.9), or why the node has none.
#[cfg(target_os = "macos")]
fn node_sandbox(data: &Path, work_root: &Path, harness_dir: &Path) -> Sandboxing {
    use alethio_node::process::sandbox::{NodeDirs, Sandbox, SandboxData};
    let built = (|| {
        let sandbox_data = SandboxData::bundled();
        let node_dirs = NodeDirs::from_env(&sandbox_data, data, work_root, harness_dir, None)?;
        let exe = std::env::current_exe().map_err(|e| format!("this executable: {e}"))?;
        Ok(Arc::new(Sandbox::new(sandbox_data, node_dirs, exe)))
    })();
    Sandboxing::Present(built)
}

#[cfg(not(target_os = "macos"))]
fn node_sandbox(data: &Path, work_root: &Path, harness_dir: &Path) -> Sandboxing {
    let _ = (data, work_root, harness_dir);
    Sandboxing::Absent
}

/// `<data>/node.lock` (M5.2 §1.6), held for the node's life, taken before `node.sqlite` opens.
/// Once the loopback server binds, it also holds that server's port for the `logins` commands.
fn lock_data_dir(data: &Path) -> Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    let f = std::fs::OpenOptions::new().create(true).read(true).write(true).truncate(false).mode(0o600).open(data.join("node.lock"))?;
    match f.try_lock() {
        Ok(()) => {
            f.set_len(0)?;
            Ok(f)
        }
        Err(std::fs::TryLockError::WouldBlock) => Err("another node runs on this data dir".into()),
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
    }
}

async fn serve(args: Args) -> Result<ExitCode> {
    let hooks = TestHooks::parse(&args.0, |k| std::env::var(k).ok())?;
    if refuse_to_start(&hooks) {
        return Err("a test-only switch is set without the fake OpenAI issuer; refusing to start".into());
    }
    let plan: &'static PlanConfig = Box::leak(Box::new(plan_config(&hooks)?));
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let mut lock = lock_data_dir(&data)?;
    eprintln!("serve: temp dir {}", std::env::temp_dir().display());
    let id = read_identity(&open_db(&data.join("node.sqlite"))?)?.ok_or("not enrolled; run alethio-node enroll first")?;
    let store = Arc::new(Store::open(&data.join("node.sqlite"), id.node.clone())?);
    store.redactor.apply_test_hooks(&hooks);
    if let Some(line) = alethio_node::redact::planted(&hooks) {
        eprintln!("{line}");
    }
    let work_root = PathBuf::from(&id.work_root);
    supervisor::recover(&store, &work_root)?;
    let mut paths = HarnessPaths { node_bin: id.node_bin.into(), harness_dir: id.harness_dir.into(), claude_bin: id.claude_bin.into() };
    for (flag, slot) in [("--node-bin", &mut paths.node_bin), ("--claude-bin", &mut paths.claude_bin), ("--harness-dir", &mut paths.harness_dir)] {
        if let Some(v) = args.opt(flag) {
            *slot = v.into();
        }
    }
    let broker = Arc::new(ChatgptBroker::new(BrokerStore { dir: data.clone() }, Box::new(Keychain::grant()), plan, store.redactor.clone(), hooks.openai()));
    broker.start().await;
    let sandbox = node_sandbox(&data, &work_root, &paths.harness_dir);
    match &sandbox {
        Sandboxing::Present(Ok(s)) => match s.self_test().await {
            alethio_node::process::sandbox::SandboxHealth::Ok => eprintln!("serve: sandbox self-test ok"),
            alethio_node::process::sandbox::SandboxHealth::Failed(why) => eprintln!("serve: sandbox self-test failed: {why}"),
        },
        Sandboxing::Present(Err(why)) => eprintln!("serve: no sandbox: {why}"),
        Sandboxing::Absent => eprintln!("serve: no sandbox on this OS"),
    }
    let claude_bin = (paths.claude_bin != Path::new("none")).then(|| paths.claude_bin.clone());
    let claude = alethio_node::logins::claude::ClaudeLogin::new(claude_bin, &|k| std::env::var(k).ok(), &data.join("run"), Box::new(alethio_node::logins::claude::open_terminal));
    let logins = Logins::new(broker.clone(), claude, sandbox.clone(), &data.join("node.sqlite"), plan);
    let current_cp: Arc<std::sync::Mutex<String>> = Arc::new(std::sync::Mutex::new(id.cp_url.clone()));
    let upstream = alethio_node::gitproxy::GitUpstream { current: current_cp.clone(), node_token: id.token.clone() };
    if args.flag("--status-lines") {
        alethio_node::status::enable();
    }
    let peer = peer_support().await;
    alethio_node::status::emit(&NodeStatusLine::Peer {
        verified: peer == PeerSupport::Verified,
        detail: match &peer {
            PeerSupport::Verified => None,
            PeerSupport::Unavailable(r) => Some(r.clone()),
        },
    });
    match &peer {
        PeerSupport::Verified => eprintln!("serve: peer binding verified"),
        PeerSupport::Unavailable(reason) => eprintln!("serve: peer binding unavailable: {reason}; every session token is refused, agents and leases are off"),
    }
    let admin = local_http::Admin { node_token: id.token.clone(), logins: logins.clone() };
    // A Cloudflare machine sends model calls through its relay, which adds the key (docs/CLOUDFLARE-COMPUTE.md §3).
    let profile = if args.opt("--features").is_some_and(|f| f.split(',').any(|x| x == "cloudflare_compute")) { gateway_profile(&hooks)?.over_relay() } else { gateway_profile(&hooks)? };
    let local = local_services(&args, &data, &store, profile, Some(upstream.clone()), peer == PeerSupport::Verified, Some(admin)).await?;
    std::io::Write::write_all(&mut lock, local.url.rsplit(':').next().unwrap_or_default().as_bytes())?;
    let tmp = private_dir(&data.join("tmp"))?;
    let sched = match args.opt("--probe-timeouts") {
        Some(t) => ProbeSchedule::default().with_timeouts(&t)?,
        None => ProbeSchedule::default(),
    };
    let (work_root_for_providers, harness_dir_for_providers) = (work_root.clone(), paths.harness_dir.clone());
    let gateway_models = local.gateway.models();
    // A provider key set by `secrets set` while serving (the desktop's setup window) changes which
    // models are available; the connector reports it like a harness transition.
    let (models_tx, models_rx) = tokio::sync::watch::channel(gateway_models.clone());
    let gateway = local.gateway.clone();
    tokio::spawn(async move {
        while !models_tx.is_closed() {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            let now = gateway.models();
            models_tx.send_if_modified(|m| *m != now && { *m = now; true });
        }
    });
    let model_ids: Vec<String> = gateway_models.iter().map(|m| m.id.clone()).collect();
    let missing = missing_harnesses(&paths);
    let (harnesses, harness_updates) = if peer == PeerSupport::Verified {
        let prober = Prober::start(paths.clone(), &model_ids, sched.clone(), &tmp, &missing);
        prober.hold(sched.hello_hold).await;
        (prober.infos(), Some(prober.subscribe()))
    } else {
        let mut hs = Prober::installed(&paths, &model_ids, &tmp, &missing);
        features::gate_harnesses(&peer, &mut hs);
        (hs, None)
    };
    for h in &harnesses {
        eprintln!("serve: harness {} {:?} {}", h.id, h.state, h.detail.as_deref().unwrap_or(""));
    }
    alethio_node::status::emit(&NodeStatusLine::Harnesses { harnesses: harnesses.clone() });
    if let Some(mut rx) = harness_updates.clone() {
        tokio::spawn(async move {
            while rx.changed().await.is_ok() {
                let harnesses = rx.borrow_and_update().clone();
                alethio_node::status::emit(&NodeStatusLine::Harnesses { harnesses });
            }
        });
    }
    let max_live: usize = args.opt("--max-live-sessions").map(|n| n.parse()).transpose()?.unwrap_or(supervisor::MAX_LIVE_SESSIONS);
    let flags: Vec<String> = args.opt("--features").map(|f| f.split(',').map(str::to_string).collect()).unwrap_or_default();
    let mirror_enabled = flags.iter().any(|x| x == "mirror");
    let features = Some(features::advertised(&peer, &flags.iter().map(String::as_str).collect::<Vec<_>>()));
    let mut capabilities = NodeCapabilities {
        os: format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        harnesses,
        gateway: GatewayInfo { models: gateway_models },
        features,
        max_live_sessions: Some(max_live as u64),
        workspaces: None,
    };
    let coord = alethio_node::coord::CoordClient::new();
    local.hub.connect(coord.clone(), secrets::A2aSecrets::new(&data.join("node.sqlite")));
    coord.set_leases(local.gateway.leases());
    store.redactor.add(&id.token);
    let local_url = local.url.clone();
    let plan_gateway = local.gateway.clone();
    let sup = Supervisor::new(store.clone(), Config { data_dir: data.clone(), work_root, paths, policy: Policy::AskUser, local });
    sup.set_max_live(max_live);
    sup.set_turn_grace_s(plan.after_turn_grace_s);
    plan_gateway.set_plan(PlanDeps { broker, plan, turns: sup.clone() });
    let sessions: std::sync::Weak<dyn alethio_node::logins::LoginSessions> = Arc::downgrade(&sup) as _;
    logins.attach(sessions);
    let sandbox = match sandbox {
        Sandboxing::Present(s) => s,
        Sandboxing::Absent => Err("no sandbox on this OS".into()),
    };
    sup.set_confine(supervisor::Confine { logins: logins.clone(), sandbox, no_sandbox: hooks.no_sandbox, env_capture: hooks.env_capture_leaf.clone() });
    let dolt = alethio_node::workspace::dolt::DoltProvider::new(&work_root_for_providers, store.node().clone(), &data.join("bin/dolt"));
    let repo = Arc::new(alethio_node::workspace::repo::RepoProvider::new(&work_root_for_providers, store.node().clone(), upstream, &local_url, store.redactor.clone()));
    sup.add_providers(vec![Arc::new(dolt), repo.clone()]);
    if let Some(image) = args.opt("--container-image") {
        let provider = alethio_node::workspace::container::ContainerProvider::new(&work_root_for_providers, store.node().clone(), &image, &harness_dir_for_providers);
        match provider.recover(&store) {
            Ok(removed) => removed.iter().for_each(|n| eprintln!("serve: removed container {n} of an ended session")),
            Err(e) => eprintln!("serve: container recover: {e}"),
        }
        sup.add_providers(vec![Arc::new(provider)]);
    }
    capabilities.workspaces = Some(sup.providers().probe_all());
    let mirror = mirror_enabled.then(|| alethio_node::gitproxy::Mirror {
        current: current_cp.clone(),
        node_token: id.token.clone(),
        db: data.join("node.sqlite"),
        allow_file: args.flag("--mirror-allow-file"),
    });
    let mirror = mirror.map(Arc::new);
    let jobs: JobHandler = Arc::new(move |session, _seq, job| {
        let sup = sup.clone();
        let mirror = mirror.clone();
        async move {
            match (job, mirror) {
                (Job::MirrorPush { repo, url, git_ref, commit }, Some(m)) => match m.push(&repo, &url, &git_ref, &commit).await {
                    Ok(()) => JobResult::Ok,
                    Err(reason) => JobResult::Failed { reason },
                },
                (job, _) => sup.handle_job(session, job).await,
            }
        }
        .boxed()
    });
    let cps = Arc::new(alethio_node::cps::CpUrls::open(&data.join("node.sqlite"), &id.cp_url)?);
    let mut opts = connector::Opts::new(Some(cps));
    opts.current = current_cp;
    opts.harnesses = harness_updates;
    opts.models = Some(models_rx);
    opts.logins = Some(logins);
    let report_repush = |pushed: Vec<(String, std::result::Result<PushedRef, String>)>| {
        for (ulid, r) in pushed {
            match r {
                Ok(p) => eprintln!("serve: re-pushed {} at {}", p.git_ref, p.commit),
                Err(e) => eprintln!("serve: re-push of alethio/{ulid} failed: {e}"),
            }
        }
    };
    let (moved_repo, repush_store) = (repo.clone(), store.clone());
    opts.on_moved = Some(Arc::new(move |reason| {
        if reason == MovedReason::Force {
            let (repo, store) = (moved_repo.clone(), repush_store.clone());
            tokio::task::spawn_blocking(move || report_repush(repo.repush_live(&store)));
        }
    }));
    let repush_store = store.clone();
    opts.on_welcome = Some(Arc::new(move || {
        let (repo, store) = (repo.clone(), repush_store.clone());
        tokio::task::spawn_blocking(move || report_repush(repo.repush_failed(&store)));
    }));
    if let Some(ms) = args.opt("--cp-failover-ms") {
        opts.failover = Duration::from_millis(ms.parse()?);
    }
    if !flags.iter().any(|f| f == "cloudflare_compute") {
        // Optional Cloudflare compute: idle (one status read per tick) until a machine is on.
        let (keys, kind) = cloudflare_keys();
        eprintln!("serve: cloudflare key store {kind}");
        let cf = Arc::new(alethio_node::cloudflare::store::CfStore::new(&data.join("node.sqlite"), keys));
        tokio::spawn(alethio_node::cloudflare::bridge::run(cf, id.cp_url.clone(), alethio_node::connector::proxy::process_env()));
    }
    let link = Link { coord: Some(coord), cp_url: id.cp_url, token: id.token, name: id.name, version: env!("CARGO_PKG_VERSION").into(), capabilities, ping_every: Duration::from_secs(15) };
    eprintln!("serve: node {} connecting", store.node());
    let connector::Stop::Fatal(code) = connector::run_with(store, link, jobs, opts).await;
    // Only macOS has a guard to stop the harness groups once this process is gone.
    tokio::task::spawn_blocking(|| alethio_node::process::kill_all(Duration::from_secs(2))).await?;
    match code {
        4001 => eprintln!("serve: the control plane refused this machine's token (it was probably removed). To add it again, run alethio-node enroll with a new code."),
        _ => eprintln!("serve: stopped, control plane closed with {code}"),
    }
    // Returning would drop the runtime, which waits for a push that is still retrying, after
    // `node.lock` is released.
    std::process::exit(2)
}

fn identity_cmd(args: Args) -> Result<()> {
    let db = Path::new(&args.need("--data")?).join("node.sqlite");
    match db.is_file().then(|| open_db(&db).and_then(|c| read_identity(&c))).transpose()?.flatten() {
        Some(id) => println!("IDENTITY {} cp={} name={}", id.node, id.cp_url, id.name),
        None => println!("NOT_ENROLLED"),
    }
    Ok(())
}

fn secrets_cmd(args: Args) -> Result<()> {
    let data = private_dir(Path::new(&args.need("--data")?))?;
    if args.0.first().map(String::as_str) == Some("providers") {
        println!("{}", serde_json::to_string(&secrets::providers(&data.join("node.sqlite"))?)?);
        return Ok(());
    }
    if args.0.first().map(String::as_str) == Some("delete") {
        let provider = args.0.get(1).and_then(|name| name.strip_prefix("provider/")).ok_or("secrets delete requires provider/<id>")?;
        let provider = alethio_protocol::ProviderId::parse(provider)?;
        secrets::delete_provider(&data.join("node.sqlite"), &provider)?;
        println!("SECRET provider/{provider} deleted");
        return Ok(());
    }
    if args.0.first().map(String::as_str) == Some("list") {
        for name in secrets::names(&data.join("node.sqlite")) {
            println!("SECRET {name}");
        }
        return Ok(());
    }
    let (Some("set"), Some(name)) = (args.0.first().map(String::as_str), args.0.get(1)) else {
        return Err(format!("usage: alethio-node secrets set <name> --stdin --data <dir>\n{USAGE}").into());
    };
    if !args.flag("--stdin") {
        return Err("secrets set reads the value from stdin; pass --stdin".into());
    }
    let mut value = String::new();
    std::io::stdin().read_to_string(&mut value)?;
    secrets::set(&data.join("node.sqlite"), name, value.trim_end_matches(['\n', '\r']))?;
    println!("SECRET {name} set");
    Ok(())
}

fn mcp_cmd(args: Args) -> Result<()> {
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let db = data.join("node.sqlite");
    let trust = TrustTable::new(&db);
    match args.0.first().map(String::as_str) {
        Some("trust") => {
            let (Some(server), Some(sha)) = (args.0.get(1), args.0.get(2)) else { return Err("usage: alethio-node mcp trust <server> <sha256>".into()) };
            trust.trust(&McpServerName::parse(server.clone())?, sha)?;
            println!("TRUSTED {server} {sha}");
        }
        Some("list") => {
            let conn = open_db(&db)?;
            let text: Option<String> = conn.query_row("SELECT snapshot FROM last_registry WHERE id = 1", [], |r| r.get(0)).ok();
            let Some(text) = text else {
                println!("no registry snapshot seen yet");
                return Ok(());
            };
            let snapshot: RegistrySnapshot = parse_json(&text)?;
            for item in &snapshot.items {
                if let (RegistryItem::McpServer { name, .. }, Some(sha)) = (item, launch_sha256(item)) {
                    if trust.is_trusted(name, &sha) { println!("{name} trusted {sha}") } else { println!("{name} untrusted {sha}") }
                }
            }
        }
        _ => return Err(format!("usage: alethio-node mcp list|trust\n{USAGE}").into()),
    }
    Ok(())
}

async fn harnesses_cmd(args: Args) -> Result<()> {
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let paths = match read_identity(&open_db(&data.join("node.sqlite"))?)? {
        Some(id) => HarnessPaths { node_bin: id.node_bin.into(), harness_dir: id.harness_dir.into(), claude_bin: id.claude_bin.into() },
        None => paths_from(&args)?,
    };
    let models: Vec<String> = GatewayProfile::bundled().models.iter().map(|m| m.id.clone()).collect();
    let once = ProbeSchedule { timeouts: vec![Duration::from_secs(30)], backoff: vec![], max_attempts: 1, hello_hold: Duration::ZERO };
    let tmp = private_dir(&data.join("tmp"))?;
    for h in Prober::start(paths.clone(), &models, once, &tmp, &missing_harnesses(&paths)).settled().await {
        let efforts: Vec<&str> = h.efforts.iter().map(|e| e.as_str()).collect();
        let state = serde_json::to_value(h.state)?;
        let approval = serde_json::to_value(h.approval_model)?;
        println!(
            "HARNESS {} state={} version={} adapter={} approval={} efforts={}{}",
            h.id,
            state.as_str().unwrap_or(""),
            h.version,
            h.adapter_version,
            approval.as_str().unwrap_or(""),
            efforts.join(","),
            h.detail.map(|d| format!(" detail={d:?}")).unwrap_or_default()
        );
    }
    Ok(())
}

fn repo_cmd(args: Args) -> Result<()> {
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let id = read_identity(&open_db(&data.join("node.sqlite"))?)?.ok_or("not enrolled; run alethio-node enroll first")?;
    let up = alethio_node::gitproxy::GitUpstream { current: Arc::new(std::sync::Mutex::new(id.cp_url.clone())), node_token: id.token.clone() };
    let git = alethio_node::workspace::Git::new();
    let p0 = (alethio_node::p0::PACK_MAX_BYTES, alethio_node::p0::OBJECT_MAX_BYTES);
    match (args.0.first().map(String::as_str), args.0.get(1)) {
        (Some("push"), Some(repo)) => {
            let repo = RepoName::parse(repo.clone())?;
            let dir = PathBuf::from(args.need("--dir")?);
            let trunk = args.opt("--trunk").unwrap_or_else(|| "main".into());
            for r in alethio_node::workspace::repo::import(&git, &up, &repo, &dir, &trunk, p0.0, p0.1)? {
                println!("PUSHED {r}");
            }
        }
        (Some("clone"), Some(repo)) => {
            let repo = RepoName::parse(repo.clone())?;
            let dest = args.0.get(2).filter(|d| !d.starts_with("--")).ok_or("usage: alethio-node repo clone <repo> <dest> --data <dir>")?;
            alethio_node::workspace::repo::clone(&git, &up, &repo, Path::new(dest))?;
            println!("CLONED {repo} {dest}");
        }
        _ => return Err(format!("usage: alethio-node repo push|clone\n{USAGE}").into()),
    }
    Ok(())
}

fn endpoints_cmd(args: Args) -> Result<()> {
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let db = data.join("node.sqlite");
    let id = read_identity(&open_db(&db)?)?.ok_or("not enrolled; run alethio-node enroll first")?;
    let cps = alethio_node::cps::CpUrls::open(&db, &id.cp_url)?;
    match (args.0.first().map(String::as_str), args.0.get(1), args.0.get(2)) {
        (Some("set"), Some(cp), Some(url)) if !cp.starts_with("--") && !url.starts_with("--") => {
            connector::connect_url(url)?;
            cps.set(&CpId::parse(cp.clone())?, url);
            println!("ENDPOINT {cp} {url}");
        }
        (Some("list"), ..) => {
            for (cp, url, source) in cps.rows() {
                println!("ENDPOINT {cp} {url} source={source}");
            }
        }
        _ => return Err(format!("usage: alethio-node endpoints set <cp> <url> | list --data <dir>\n{USAGE}").into()),
    }
    Ok(())
}

/// The running node's admin routes (M5.2 §1.6), found through `node.lock`: held means a node runs
/// and the file names its loopback port once the server is bound.
struct NodeAdmin {
    base: String,
    token: String,
    http: reqwest::Client,
}

impl NodeAdmin {
    async fn find(data: &Path) -> Result<NodeAdmin> {
        let lock = std::fs::File::open(data.join("node.lock")).map_err(|_| "node not running")?;
        match lock.try_lock() {
            Ok(()) => return Err("node not running".into()),
            Err(std::fs::TryLockError::WouldBlock) => {}
            Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
        }
        let t = std::time::Instant::now();
        let port: u16 = loop {
            if let Ok(p) = std::fs::read_to_string(data.join("node.lock")).unwrap_or_default().trim().parse() {
                break p;
            }
            if t.elapsed() > Duration::from_secs(10) {
                return Err("the node is starting; try again".into());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        let token = read_identity(&open_db(&data.join("node.sqlite"))?)?.ok_or("not enrolled")?.token;
        let http = reqwest::Client::builder().no_proxy().connect_timeout(Duration::from_secs(5)).build()?;
        Ok(NodeAdmin { base: format!("http://127.0.0.1:{port}"), token, http })
    }

    async fn call(&self, method: reqwest::Method, path: &str, body: serde_json::Value) -> Result<reqwest::Response> {
        let r = self.http.request(method, format!("{}{path}", self.base)).bearer_auth(&self.token).json(&body).send().await?;
        match r.status().as_u16() {
            200 | 409 => Ok(r),
            s => Err(format!("{path} answered {s}: {}", r.text().await.unwrap_or_default()).into()),
        }
    }
}

/// Prints a sign-out's outcome; a failed or unproven revocation also prints its label.
fn print_sign_out(outcome: &SetLoginOutcome) -> Result<ExitCode> {
    println!("{}", serde_json::to_string(outcome)?);
    Ok(match outcome {
        SetLoginOutcome::Ok { revoke_failed } => {
            if *revoke_failed {
                let label = login_policy().labels.get(&LoginProvider::Openai).and_then(|l| l.get("revoke_failed")).and_then(|v| v.as_str()).unwrap_or_default();
                eprintln!("{label}");
            }
            ExitCode::SUCCESS
        }
        SetLoginOutcome::Refused { why } => {
            eprintln!("alethio-node: sign-out refused: {}", alethio_node::logins::refusal_name(*why));
            ExitCode::FAILURE
        }
    })
}

/// `logins chatgpt sign-out --offline`: the node is down, so this command takes its lock and
/// runs the same sign-out on the broker itself.
async fn offline_sign_out(args: &Args, data: &Path, o: SignOutOpts) -> Result<ExitCode> {
    let _lock = lock_data_dir(data).map_err(|e| format!("sign-out --offline refused: {e}"))?;
    let hooks = TestHooks::parse(&args.0, |k| std::env::var(k).ok())?;
    if refuse_to_start(&hooks) {
        return Err("a test-only switch is set without the fake OpenAI issuer; refusing to start".into());
    }
    let plan: &'static PlanConfig = Box::leak(Box::new(plan_config(&hooks)?));
    let broker = Arc::new(ChatgptBroker::new(BrokerStore { dir: data.to_path_buf() }, Box::new(Keychain::grant()), plan, Arc::default(), hooks.openai()));
    broker.start().await;
    let logins = Logins::new(broker, alethio_node::logins::claude::ClaudeLogin::absent(), Sandboxing::Absent, &data.join("node.sqlite"), plan);
    let mut outcome = alethio_node::logins::sign_out_outcome(logins.chatgpt_sign_out(o).await);
    if let SetLoginOutcome::Ok { revoke_failed } = &mut outcome {
        *revoke_failed |= logins.status().logins.iter().any(|l| l.detail == Some(LoginDetail::RevokeFailed));
    }
    print_sign_out(&outcome)
}

async fn logins_cmd(args: Args) -> Result<ExitCode> {
    use futures::StreamExt as _;
    use reqwest::Method;
    let data = PathBuf::from(args.need("--data")?);
    let words: Vec<&str> = args.0.iter().take_while(|a| !a.starts_with("--")).map(String::as_str).collect();
    let opts = SignOutOpts { forget_registration: args.flag("--forget-registration"), without_revoking: args.flag("--without-revoking") };
    if words == ["chatgpt", "sign-out"] && args.flag("--offline") {
        return offline_sign_out(&args, &data, opts).await;
    }
    let node = NodeAdmin::find(&data).await?;
    let none = serde_json::json!({});
    match words.as_slice() {
        ["status"] => {
            let status: serde_json::Value = node.call(Method::GET, "/admin/logins/status", none).await?.json().await?;
            if args.flag("--json") {
                println!("{status}");
            } else {
                for l in status["logins"].as_array().into_iter().flatten() {
                    println!("LOGIN {} state={} storage={} off={}", l["provider"].as_str().unwrap_or(""), l["state"].as_str().unwrap_or(""), status["storage"].as_str().unwrap_or(""), l["off"]);
                }
            }
        }
        ["check"] | ["check", "chatgpt"] => println!("{}", node.call(Method::POST, "/admin/logins/chatgpt/check", none).await?.text().await?),
        ["check", "claude"] => println!("{}", node.call(Method::POST, "/admin/logins/claude/check", none).await?.text().await?),
        ["claude", "sign-in"] => {
            let r = node.call(Method::POST, "/admin/logins/claude/sign-in", none).await?;
            let refused = r.status() == 409;
            println!("{}", r.text().await?);
            return Ok(if refused { ExitCode::FAILURE } else { ExitCode::SUCCESS });
        }
        ["claude", "sign-out"] => {
            let outcome: SetLoginOutcome = parse_json(&node.call(Method::POST, "/admin/logins/claude/sign-out", none).await?.text().await?)?;
            return print_sign_out(&outcome);
        }
        ["chatgpt", "cancel"] => {
            node.call(Method::POST, "/admin/logins/chatgpt/cancel", none).await?;
        }
        ["stop-unsandboxed"] => println!("{}", node.call(Method::POST, "/admin/logins/stop-unsandboxed", none).await?.text().await?),
        ["chatgpt", "sign-out"] => {
            let outcome: SetLoginOutcome = parse_json(&node.call(Method::POST, "/admin/logins/chatgpt/sign-out", serde_json::to_value(opts)?).await?.text().await?)?;
            return print_sign_out(&outcome);
        }
        ["chatgpt", "sign-in"] => {
            let body = serde_json::json!({ "consent_background_use": args.flag("--consent-background-use") });
            let r = node.call(Method::POST, "/admin/logins/chatgpt/sign-in", body).await?;
            if r.status() == 409 {
                let refused: serde_json::Value = r.json().await?;
                println!("{refused}");
                eprintln!("alethio-node: chatgpt sign-in refused: {}", refused["refused"].as_str().unwrap_or(""));
                return Ok(ExitCode::FAILURE);
            }
            let (mut stream, mut pending, mut last) = (r.bytes_stream(), Vec::new(), String::new());
            while let Some(chunk) = stream.next().await {
                pending.extend_from_slice(&chunk?);
                while let Some(i) = pending.iter().position(|b| *b == b'\n') {
                    let line: Vec<u8> = pending.drain(..=i).collect();
                    last = String::from_utf8_lossy(&line).trim().to_string();
                    println!("{last}");
                }
            }
            let done = serde_json::from_str::<serde_json::Value>(&last).is_ok_and(|v| v["step"] == "done");
            return Ok(if done { ExitCode::SUCCESS } else { ExitCode::FAILURE });
        }
        _ => return Err(format!("usage: alethio-node logins status|check [chatgpt|claude]|chatgpt sign-in|cancel|sign-out|claude sign-in|sign-out|stop-unsandboxed\n{USAGE}").into()),
    }
    Ok(ExitCode::SUCCESS)
}

fn dolt_cmd(args: Args) -> Result<()> {
    if args.0.first().map(String::as_str) != Some("install") {
        return Err(format!("usage: alethio-node dolt install --from-image <ref> --data <dir>\n{USAGE}").into());
    }
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let image = args.need("--from-image")?;
    let docker = alethio_node::workspace::container::docker_bin();
    let bin = alethio_node::workspace::dolt::install(&docker, &image, &data, alethio_node::p0::DOLT_SHA256)?;
    println!("DOLT installed {} sha256 {}", bin.display(), alethio_node::p0::DOLT_SHA256);
    Ok(())
}

#[cfg(feature = "test-auto-allow")]
async fn run_once(args: Args) -> Result<()> {
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let work_root = private_dir(Path::new(&args.need("--work-root")?))?;
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate()))?;
    let store = Arc::new(Store::open(&data.join("node.sqlite"), node.clone())?);
    let paths = paths_from(&args)?;
    let model = args.opt("--model").unwrap_or_else(|| "deepseek-flash".into());
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate()))?;
    let local = local_services(&args, &data, &store, GatewayProfile::bundled(), None, true, None).await?;
    let registry = match args.opt("--registry") {
        Some(f) => parse_json::<RegistrySnapshot>(&std::fs::read_to_string(f)?)?,
        None => RegistrySnapshot::empty(),
    };
    let effort = args.opt("--effort").map(|e| serde_json::from_value::<Effort>(serde_json::Value::String(e))).transpose()?;
    let harness = HarnessId::parse(args.opt("--harness").unwrap_or_else(|| "claude-code".into()))?;
    let sup = Supervisor::new(store, Config { data_dir: data.clone(), work_root, paths, policy: Policy::AutoAllow, local });
    let repo = RepoRef::NodeLocal { node, name: args.opt("--repo").unwrap_or_else(|| "scratch".into()) };
    let start = supervisor::Start { prompt: args.need("--prompt")?, harness, model, effort, repo, registry, agent: None, source: ModelSource::Gateway };
    let handle = sup.start(session.clone(), start)?.ok_or("session existed")?;
    let report = handle.await?;
    println!("RUN session={session}");
    println!("RUN data={}", data.display());
    println!("RUN worktree={}", report.worktree.display());
    println!("RUN mode={}", report.mode.as_deref().unwrap_or("unset"));
    println!("RUN state={} stop_reason={}", report.state, report.stop_reason.as_deref().unwrap_or("none"));
    Ok(())
}

/// Harnesses the paths rule out whatever the harness tree holds: `--claude-bin none`.
fn missing_harnesses(paths: &HarnessPaths) -> Vec<(&'static str, String)> {
    if paths.claude_bin == Path::new("none") { vec![("claude-code", "Claude Code CLI not found".into())] } else { vec![] }
}

/// The peer self-test (§1.7). Builds with `test-auto-allow` let `ALETHIO_TEST_PEER_SELF_TEST=fail`
/// force a failure, which can only take capabilities away.
async fn peer_support() -> PeerSupport {
    #[cfg(feature = "test-auto-allow")]
    if std::env::var("ALETHIO_TEST_PEER_SELF_TEST").as_deref() == Ok("fail") {
        return PeerSupport::Unavailable("forced by ALETHIO_TEST_PEER_SELF_TEST".into());
    }
    tokio::task::spawn_blocking(alethio_node::peer::self_test).await.unwrap_or_else(|e| PeerSupport::Unavailable(format!("self-test panicked: {e}")))
}

/// The Cloudflare key's store (docs/CLOUDFLARE-COMPUTE.md §2.3) and the name `serve` logs: its
/// own item in the login keychain.
#[cfg(not(any(test, feature = "test-auto-allow", feature = "test-fake-upstream")))]
fn cloudflare_keys() -> (Arc<dyn alethio_node::cloudflare::keychain::Keys>, &'static str) {
    (Arc::new(Keychain::cloudflare()), "keychain")
}

/// A test build's Cloudflare key store, never the login keychain: the key file a hermetic e2e
/// names in `ALETHIO_TEST_CF_KEY_FILE`, or else a key in memory.
#[cfg(any(test, feature = "test-auto-allow", feature = "test-fake-upstream"))]
fn cloudflare_keys() -> (Arc<dyn alethio_node::cloudflare::keychain::Keys>, &'static str) {
    #[cfg(any(feature = "test-auto-allow", feature = "test-fake-upstream"))]
    if let Some(f) = std::env::var_os("ALETHIO_TEST_CF_KEY_FILE") {
        return (Arc::new(alethio_node::cloudflare::keychain::FileKeys(f.into())), "key file");
    }
    (Arc::new(alethio_node::cloudflare::keychain::MemoryKeys::default()), "memory")
}

/// `serve` until the link stops for good, or SIGTERM: then every live harness group is killed,
/// waited for up to 2 s, and the node exits 0.
async fn serve_until_term(args: Args) -> Result<ExitCode> {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        r = serve(args) => r,
        _ = term.recv() => {
            let killed = tokio::task::spawn_blocking(|| alethio_node::process::kill_all(Duration::from_secs(2))).await.unwrap_or_default();
            eprintln!("serve: SIGTERM, killed {} harness group(s), exiting", killed.len());
            std::process::exit(0)
        }
    }
}

fn main() -> ExitCode {
    let os_argv: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    // Before any runtime opens a descriptor: the self-test checks it holds none above 2.
    if os_argv.len() >= 2 && os_argv[0] == "guard" && os_argv[1] == "--self-test" {
        use alethio_node::process::sandbox;
        let code = match sandbox::SelfTestArgs::parse(&os_argv[2..]) {
            Ok(a) => sandbox::run_probe(&a),
            Err(e) => {
                eprintln!("alethio-node: {e}");
                alethio_node::process::guard::EXIT_GUARD_FAILED
            }
        };
        return ExitCode::from(code);
    }
    if os_argv.first().is_some_and(|c| c == "serve")
        && let Some(i) = os_argv.iter().position(|a| a == "--data")
        && let Some(data) = os_argv.get(i + 1)
    {
        match private_dir(&Path::new(data).join("tmp")) {
            // SAFETY: no other thread exists yet; the runtime is built below.
            Ok(tmp) => unsafe { std::env::set_var("TMPDIR", tmp) },
            Err(e) => {
                eprintln!("alethio-node: {e}");
                return ExitCode::FAILURE;
            }
        }
    }
    match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt.block_on(async_main(os_argv)),
        Err(e) => {
            eprintln!("alethio-node: {e}");
            ExitCode::FAILURE
        }
    }
}

async fn async_main(mut os_argv: Vec<std::ffi::OsString>) -> ExitCode {
    if os_argv.first().is_some_and(|c| c == "guard") {
        use alethio_node::process::guard;
        let code = match guard::GuardArgs::parse(os_argv.split_off(1)) {
            Ok(a) => guard::run(a).await,
            Err(e) => {
                eprintln!("alethio-node: {e}\n{USAGE}");
                guard::EXIT_GUARD_FAILED
            }
        };
        std::process::exit(code.into());
    }
    let mut argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.is_empty() {
        eprintln!("{USAGE}");
        return ExitCode::from(64);
    }
    let cmd = argv.remove(0);
    let args = Args(argv);
    let result = match cmd.as_str() {
        "enroll" => enroll(args).await.map(|_| ExitCode::SUCCESS),
        "serve" => serve_until_term(args).await,
        "secrets" => secrets_cmd(args).map(|_| ExitCode::SUCCESS),
        "identity" => identity_cmd(args).map(|_| ExitCode::SUCCESS),
        "mcp" => mcp_cmd(args).map(|_| ExitCode::SUCCESS),
        "harnesses" => harnesses_cmd(args).await.map(|_| ExitCode::SUCCESS),
        "dolt" => dolt_cmd(args).map(|_| ExitCode::SUCCESS),
        "endpoints" => endpoints_cmd(args).map(|_| ExitCode::SUCCESS),
        "repo" => repo_cmd(args).map(|_| ExitCode::SUCCESS),
        "logins" => logins_cmd(args).await,
        "cloudflare" => alethio_node::cloudflare::cli::main(args.0, cloudflare_keys().0).await.map(|v| {
            println!("{v}");
            ExitCode::SUCCESS
        }).map_err(Into::into),
        #[cfg(feature = "test-auto-allow")]
        "run-once" => run_once(args).await.map(|_| ExitCode::SUCCESS),
        other => Err(format!("unknown command {other:?}\n{USAGE}").into()),
    };
    result.unwrap_or_else(|e| {
        eprintln!("alethio-node: {e}");
        ExitCode::FAILURE
    })
}
