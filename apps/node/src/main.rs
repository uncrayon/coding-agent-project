//! `alethio-node`: `enroll` claims a node pairing code, `serve` runs the node link, the
//! harness supervisor and the loopback gateway and hub. `secrets`, `mcp` and `harnesses` are
//! the node's local-user commands. `run-once` (feature `test-auto-allow` only) runs one session
//! with no control plane and every approval allowed, for `smoke-acp.sh`.

use std::io::Read as _;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use alethio_node::connector::{self, JobHandler, Link};
use alethio_node::gateway::{Gateway, GatewayProfile, TestLimits, pricing::PriceTable};
use alethio_node::hub::Hub;
use alethio_node::hub::trust::{TrustTable, launch_sha256};
use alethio_node::launch::{HarnessPaths, ProxyEnv, harness_infos};
use alethio_node::outbox::{Identity, Result, Store, open_db, read_identity, write_identity};
use alethio_node::supervisor::{self, Config, Local, Policy, Supervisor};
use alethio_node::tokens::Tokens;
use alethio_node::{local_http, secrets};
use alethio_protocol::*;
use futures::FutureExt;

const USAGE: &str = "usage:
  alethio-node enroll --cp <url> --data <dir> --work-root <dir> (--code-stdin | --code <code>)
                      [--name <name>] [--models <m1,m2>] [--node-bin <path>] [--claude-bin <path>] [--harness-dir <dir>]
  alethio-node serve --data <dir> [--local-port <n>] [--harness-proxy-env keep|drop]
                     [--gateway-test-limits max_calls=<n>,max_output_tokens=<n>]
                     [--max-live-sessions <n>] [--unsafe-trust-peer-pid <pid>] [--container-image <ref>]
                     [--cp-failover-ms <n>] [--features mirror] [--mirror-allow-file]
  alethio-node secrets set <provider/<id> | mcp/<server>/<VAR> | a2a/<agent>/token> --stdin --data <dir>
  alethio-node mcp list --data <dir>
  alethio-node mcp trust <server> <launch_sha256> --data <dir>
  alethio-node harnesses --data <dir>
  alethio-node dolt install --from-image <ref> --data <dir>
  alethio-node endpoints set <cp> <url> --data <dir>
  alethio-node endpoints list --data <dir>
  alethio-node repo push <repo> --dir <git dir> [--trunk main] --data <dir>
  alethio-node repo clone <repo> <dest> --data <dir>";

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
async fn local_services(args: &Args, data: &Path, store: &Arc<Store>, git: Option<alethio_node::gitproxy::GitUpstream>) -> Result<Local> {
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
    let gateway = Gateway::new(store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, limits, tokens.clone());
    let hub = Hub::new(store.clone(), mcp, TrustTable::new(&db));
    let port: u16 = args.opt("--local-port").map(|p| p.parse()).transpose()?.unwrap_or(0);
    let trusted_pid: Option<i32> = args.opt("--unsafe-trust-peer-pid").map(|p| p.parse()).transpose()?;
    if let Some(pid) = trusted_pid {
        eprintln!("WARN unsafe-trust-peer-pid {pid}: that process may present any session's token");
    }
    let groups_store = store.clone();
    let peers = local_http::PeerCheck {
        groups: Arc::new(move || {
            groups_store
                .sessions_in_states(&["starting", "running", "idle"])
                .unwrap_or_default()
                .into_iter()
                .filter_map(|r| Some((SessionId::parse(r.session).ok()?, r.adapter_pgid? as i32)))
                .collect()
        }),
        trusted_pid,
    };
    let server = local_http::bind_with_git(port, tokens.clone(), gateway.clone(), hub.clone(), Some(peers), git).await?;
    eprintln!("serve: loopback gateway and hub on {}", server.addr);
    Ok(Local { tokens, gateway, hub, url: format!("http://{}", server.addr), proxy_env })
}

async fn serve(args: Args) -> Result<ExitCode> {
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let id = read_identity(&open_db(&data.join("node.sqlite"))?)?.ok_or("not enrolled; run alethio-node enroll first")?;
    let store = Arc::new(Store::open(&data.join("node.sqlite"), id.node.clone())?);
    let work_root = PathBuf::from(&id.work_root);
    supervisor::recover(&store, &work_root)?;
    let current_cp: Arc<std::sync::Mutex<String>> = Arc::new(std::sync::Mutex::new(id.cp_url.clone()));
    let upstream = alethio_node::gitproxy::GitUpstream { current: current_cp.clone(), node_token: id.token.clone() };
    let local = local_services(&args, &data, &store, Some(upstream.clone())).await?;
    let paths = HarnessPaths { node_bin: id.node_bin.into(), harness_dir: id.harness_dir.into(), claude_bin: id.claude_bin.into() };
    let (work_root_for_providers, harness_dir_for_providers) = (work_root.clone(), paths.harness_dir.clone());
    let gateway_models = local.gateway.models();
    let model_ids: Vec<String> = gateway_models.iter().map(|m| m.id.clone()).collect();
    let harnesses = harness_infos(&paths, &model_ids).await;
    for h in &harnesses {
        eprintln!("serve: harness {} {:?} {}", h.id, h.state, h.detail.as_deref().unwrap_or(""));
    }
    let max_live: usize = args.opt("--max-live-sessions").map(|n| n.parse()).transpose()?.unwrap_or(supervisor::MAX_LIVE_SESSIONS);
    // Peer binding reads /proc, so only a Linux node runs trees (M3 §3).
    let mirror_enabled = args.opt("--features").is_some_and(|f| f.split(',').any(|x| x == "mirror"));
    let mut features: Option<Vec<String>> = cfg!(target_os = "linux").then(|| ["agents", "endpoints", "leases"].map(String::from).to_vec());
    if mirror_enabled {
        features.get_or_insert_with(Vec::new).push("mirror".into());
    }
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
    let sup = Supervisor::new(store.clone(), Config { data_dir: data.clone(), work_root, paths, policy: Policy::AskUser, local });
    sup.set_max_live(max_live);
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
    let repush_store = store.clone();
    opts.on_moved = Some(Arc::new(move |reason| {
        if reason == MovedReason::Force {
            let (repo, store) = (repo.clone(), repush_store.clone());
            tokio::task::spawn_blocking(move || {
                for (ulid, r) in repo.repush_live(&store) {
                    match r {
                        Ok(p) => eprintln!("serve: re-pushed {} at {}", p.git_ref, p.commit),
                        Err(e) => eprintln!("serve: re-push of alethio/{ulid} failed: {e}"),
                    }
                }
            });
        }
    }));
    if let Some(ms) = args.opt("--cp-failover-ms") {
        opts.failover = Duration::from_millis(ms.parse()?);
    }
    let link = Link { coord: Some(coord), cp_url: id.cp_url, token: id.token, name: id.name, version: env!("CARGO_PKG_VERSION").into(), capabilities, ping_every: Duration::from_secs(15) };
    eprintln!("serve: node {} connecting", store.node());
    let connector::Stop::Fatal(code) = connector::run_with(store, link, jobs, opts).await;
    eprintln!("serve: stopped, control plane closed with {code}");
    Ok(ExitCode::from(2))
}

fn secrets_cmd(args: Args) -> Result<()> {
    let data = private_dir(Path::new(&args.need("--data")?))?;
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
    for h in harness_infos(&paths, &models).await {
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
    let local = local_services(&args, &data, &store, None).await?;
    let registry = match args.opt("--registry") {
        Some(f) => parse_json::<RegistrySnapshot>(&std::fs::read_to_string(f)?)?,
        None => RegistrySnapshot::empty(),
    };
    let effort = args.opt("--effort").map(|e| serde_json::from_value::<Effort>(serde_json::Value::String(e))).transpose()?;
    let harness = HarnessId::parse(args.opt("--harness").unwrap_or_else(|| "claude-code".into()))?;
    let sup = Supervisor::new(store, Config { data_dir: data.clone(), work_root: work_root.clone(), paths, policy: Policy::AutoAllow, local });
    let repo = match args.opt("--dolt-db") {
        Some(db) => {
            sup.add_providers(vec![Arc::new(alethio_node::workspace::dolt::DoltProvider::new(&work_root, node.clone(), &data.join("bin/dolt")))]);
            RepoRef::Dolt { node, db: DoltDb::parse(db)? }
        }
        None => RepoRef::NodeLocal { node, name: args.opt("--repo").unwrap_or_else(|| "scratch".into()) },
    };
    let start = supervisor::Start { prompt: args.need("--prompt")?, harness, model, effort, repo, registry, agent: None };
    let handle = sup.start(session.clone(), start)?.ok_or("session existed")?;
    let report = handle.await?;
    println!("RUN session={session}");
    println!("RUN data={}", data.display());
    println!("RUN worktree={}", report.worktree.display());
    println!("RUN mode={}", report.mode.as_deref().unwrap_or("unset"));
    println!("RUN state={} stop_reason={}", report.state, report.stop_reason.as_deref().unwrap_or("none"));
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let mut argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.is_empty() {
        eprintln!("{USAGE}");
        return ExitCode::from(64);
    }
    let cmd = argv.remove(0);
    let args = Args(argv);
    let result = match cmd.as_str() {
        "enroll" => enroll(args).await.map(|_| ExitCode::SUCCESS),
        "serve" => serve(args).await,
        "secrets" => secrets_cmd(args).map(|_| ExitCode::SUCCESS),
        "mcp" => mcp_cmd(args).map(|_| ExitCode::SUCCESS),
        "harnesses" => harnesses_cmd(args).await.map(|_| ExitCode::SUCCESS),
        "dolt" => dolt_cmd(args).map(|_| ExitCode::SUCCESS),
        "endpoints" => endpoints_cmd(args).map(|_| ExitCode::SUCCESS),
        "repo" => repo_cmd(args).map(|_| ExitCode::SUCCESS),
        #[cfg(feature = "test-auto-allow")]
        "run-once" => run_once(args).await.map(|_| ExitCode::SUCCESS),
        other => Err(format!("unknown command {other:?}\n{USAGE}").into()),
    };
    result.unwrap_or_else(|e| {
        eprintln!("alethio-node: {e}");
        ExitCode::FAILURE
    })
}
