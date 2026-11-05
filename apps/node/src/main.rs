//! `alethio-node`: `enroll` claims a node pairing code, `serve` runs the node link and the
//! harness supervisor. `run-once` (feature `test-auto-allow` only) runs one session with no
//! control plane and every approval allowed, for `smoke-acp.sh`.

use std::io::Read as _;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use alethio_node::connector::{self, JobHandler, Link};
use alethio_node::launch::{HarnessPaths, harness_infos};
use alethio_node::outbox::{Identity, Result, Store, open_db, read_identity, write_identity};
use alethio_node::supervisor::{self, Config, Policy, Supervisor};
use alethio_protocol::*;
use futures::FutureExt;

const USAGE: &str = "usage:
  alethio-node enroll --cp <url> --data <dir> --work-root <dir> (--code-stdin | --code <code>)
                      [--name <name>] [--models <m1,m2>] [--node-bin <path>] [--claude-bin <path>] [--harness-dir <dir>]
  alethio-node serve --data <dir>";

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

async fn serve(args: Args) -> Result<ExitCode> {
    let data = private_dir(Path::new(&args.need("--data")?))?;
    let id = read_identity(&open_db(&data.join("node.sqlite"))?)?.ok_or("not enrolled; run alethio-node enroll first")?;
    let store = Arc::new(Store::open(&data.join("node.sqlite"), id.node.clone())?);
    let work_root = PathBuf::from(&id.work_root);
    supervisor::recover(&store, &work_root)?;
    let paths = HarnessPaths { node_bin: id.node_bin.into(), harness_dir: id.harness_dir.into(), claude_bin: id.claude_bin.into() };
    let models: Vec<String> = id.models.split(',').map(str::to_string).collect();
    let capabilities = NodeCapabilities { os: format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH), harnesses: harness_infos(&paths, &models) };
    let sup = Supervisor::new(store.clone(), Config { data_dir: data, work_root, paths, policy: Policy::AskUser });
    let jobs: JobHandler = Arc::new(move |session, _seq, job| {
        let sup = sup.clone();
        async move { sup.handle_job(session, job).await }.boxed()
    });
    let link = Link { cp_url: id.cp_url, token: id.token, name: id.name, version: env!("CARGO_PKG_VERSION").into(), capabilities, ping_every: Duration::from_secs(15) };
    eprintln!("serve: node {} connecting", store.node());
    let connector::Stop::Fatal(code) = connector::run(store, link, jobs).await;
    eprintln!("serve: stopped, control plane closed with {code}");
    Ok(ExitCode::from(2))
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
    let sup = Supervisor::new(store, Config { data_dir: data.clone(), work_root, paths, policy: Policy::AutoAllow });
    let repo = RepoRef::NodeLocal { node, name: "scratch".into() };
    let handle = sup.start(session.clone(), args.need("--prompt")?, HarnessId::parse("claude-code")?, model, repo)?.ok_or("session existed")?;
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
        #[cfg(feature = "test-auto-allow")]
        "run-once" => run_once(args).await.map(|_| ExitCode::SUCCESS),
        other => Err(format!("unknown command {other:?}\n{USAGE}").into()),
    };
    result.unwrap_or_else(|e| {
        eprintln!("alethio-node: {e}");
        ExitCode::FAILURE
    })
}
