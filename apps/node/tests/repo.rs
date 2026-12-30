//! The `repo` provider and the node's loopback `/git` (M4 §1.6, §1.7, §1.8) against real workerd
//! serving G's `RepoDO` (`tests/fixtures/repo-stack.mts`) and stock git run as the agent would.

mod common;

use std::io::{BufRead as _, Read as _, Write as _};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use alethio_node::gateway::{Gateway, GatewayProfile, pricing::PriceTable};
use alethio_node::gitproxy::GitUpstream;
use alethio_node::local_http::{self, PeerCheck};
use alethio_node::outbox::{Draft, SessionRow, Store};
use alethio_node::tokens::{Grant, SessionToken, Tokens};
use alethio_node::workspace::provider::{PrepareReq, WorkspaceProvider};
use alethio_node::workspace::repo::RepoProvider;
use alethio_node::workspace::{Git, Prepared, TurnEnd};
use alethio_protocol::*;
use common::{detached, temp_dir};

struct Stack {
    url: String,
    token: String,
    /// The fixture, asked for sessions over its stdin and answering on its stdout.
    child: Mutex<(std::process::Child, ChildStdin, std::io::BufReader<ChildStdout>)>,
}

/// A workerd serving the repos named in `repos`. It stops when its `Stack` drops or this process
/// exits (its stdin closes).
fn start_stack(repos: &[&str]) -> Stack {
    let mut child = Command::new("node")
        .args(["--no-warnings", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/repo-stack.mts")])
        .args(repos)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("node");
    let mut out = std::io::BufReader::new(child.stdout.take().unwrap());
    let stdin = child.stdin.take().unwrap();
    let mut line = String::new();
    out.read_line(&mut line).unwrap();
    let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap_or_else(|e| panic!("repo stack: {e}: {line:?}"));
    Stack { url: v["url"].as_str().unwrap().into(), token: v["token"].as_str().unwrap().into(), child: Mutex::new((child, stdin, out)) }
}

/// One workerd for this file's tests, with repos `app`, `big` and `huge`, `app` seeded with a
/// first commit on main by `repo push`.
fn stack() -> &'static Stack {
    static STACK: OnceLock<Stack> = OnceLock::new();
    STACK.get_or_init(|| {
        let s = start_stack(&["app", "big", "huge"]);
        let seed = temp_dir("repo-seed");
        let git = Git::new();
        git.run(&seed, &["init", "-q", "-b", "main"]).unwrap();
        std::fs::write(seed.join("README.md"), "the app\n").unwrap();
        git.run(&seed, &["add", "-A"]).unwrap();
        git.run(&seed, &["commit", "-q", "--no-verify", "-m", "first"]).unwrap();
        alethio_node::workspace::repo::import(&git, &s.up(), &app(), &seed, "main", alethio_node::p0::PACK_MAX_BYTES, alethio_node::p0::OBJECT_MAX_BYTES).unwrap();
        s
    })
}

impl Stack {
    /// The ulid of a new session on `repo`, placed on the node whose bearer is `token`: the only
    /// pusher besides `import` the control plane serves that node on `repo`.
    fn session(&self, repo: &str) -> String {
        let mut child = self.child.lock().unwrap();
        writeln!(child.1, "{repo}").unwrap();
        let mut ulid = String::new();
        child.2.read_line(&mut ulid).unwrap();
        assert!(!ulid.is_empty(), "the repo stack made no session on {repo}");
        ulid.trim().to_string()
    }

    fn up(&self) -> GitUpstream {
        GitUpstream { current: Arc::new(Mutex::new(self.url.clone())), node_token: self.token.clone() }
    }

    /// `git ls-remote` with the node's credential, as `(ref, sha)`.
    fn refs(&self, repo: &str) -> Vec<(String, String)> {
        let env = self.up().env();
        let out = Command::new("git").env_clear().env("PATH", "/usr/bin:/bin").envs(env).args(["ls-remote", &format!("{}/git/{repo}/a/import", self.url)]).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.split_once('\t').map(|(s, r)| (r.to_string(), s.to_string()))).collect()
    }

    fn tip(&self, repo: &str, r: &str) -> Option<String> {
        self.refs(repo).into_iter().find(|(name, _)| name == r).map(|(_, s)| s)
    }
}

fn app() -> RepoName {
    RepoName::parse("app").unwrap()
}

fn main_ref() -> RepoRef {
    RepoRef::Remote { repo: app(), base: RepoBase::Ref(GitRef::parse("refs/heads/main").unwrap()) }
}

struct Node {
    dir: PathBuf,
    store: Arc<Store>,
    tokens: Arc<Tokens>,
    groups: Arc<Mutex<Vec<(SessionId, i32)>>>,
    local: String,
    provider: RepoProvider,
    /// The provider's upstream; its `current` URL is shared, so a test can cut the remote off.
    up: GitUpstream,
}

/// Every test's loopback server runs here. The node's upstream HTTP client is process-wide, and a
/// pooled connection dies with the runtime that opened it: on a test's own runtime, the next
/// test to reuse it got a 502.
fn server_runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| tokio::runtime::Runtime::new().unwrap())
}

async fn node(name: &str) -> Node {
    let s = stack();
    let dir = temp_dir(name);
    let db = dir.join("node.sqlite");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&db, node.clone()).unwrap());
    let tokens = Arc::new(Tokens::new(store.redactor.clone()));
    let (providers, mcp) = alethio_node::secrets::open(&db).unwrap();
    let gateway = Gateway::new(store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, None, tokens.clone());
    let hub = alethio_node::hub::Hub::new(store.clone(), mcp, alethio_node::hub::trust::TrustTable::new(&db));
    let groups: Arc<Mutex<Vec<(SessionId, i32)>>> = Arc::default();
    let g = groups.clone();
    let check = PeerCheck { groups: Arc::new(move || g.lock().unwrap().clone()), trusted_pid: None };
    let server = server_runtime().spawn(local_http::bind_with_git(0, tokens.clone(), gateway, hub, Some(check), Some(s.up()))).await.unwrap().unwrap();
    let local = format!("http://{}", server.addr);
    let up = s.up();
    let provider = RepoProvider::new(&dir.join("work"), node, up.clone(), &local, store.redactor.clone());
    Node { dir, store, tokens, groups, local, provider, up }
}

struct Session {
    id: SessionId,
    ulid: String,
    token: SessionToken,
    prepared: Prepared,
}

impl Node {
    fn session(&self) -> Session {
        let ulid = stack().session("app");
        let id = SessionId::parse(format!("session:{ulid}")).unwrap();
        let token = self.tokens.mint(Grant::gateway(id.clone(), HarnessId::parse("codex").unwrap(), "deepseek-flash".into()));
        let prepared = self.provider.prepare(&PrepareReq { repo: main_ref(), ulid: ulid.clone(), spawner: None }).unwrap();
        self.store.put_session(&SessionRow { session: id.to_string(), state: "running".into(), ..Default::default() }).unwrap();
        self.store.set_last_checkpoint(&id, &prepared.base).unwrap();
        Session { id, ulid, token, prepared }
    }

    /// `script` with `sh` in the worktree as the agent of `bound`'s session would run it: its own
    /// process group, peer-bound to `bound`, holding `token` where the credential helper reads it.
    fn agent(&self, bound: &Session, token: &SessionToken, script: &str) -> (bool, String) {
        let home = self.dir.join("agent-home");
        std::fs::create_dir_all(&home).unwrap();
        let child = Command::new("sh")
            .args(["-c", &format!("sleep 0.3; {script}")])
            .current_dir(&bound.prepared.worktree)
            .env_clear()
            .env("PATH", "/usr/local/bin:/usr/bin:/bin")
            .env("HOME", &home)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env(alethio_node::workspace::repo::TOKEN_VAR, token.expose())
            .process_group(0)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        self.groups.lock().unwrap().push((bound.id.clone(), child.id() as i32));
        let out = child.wait_with_output().unwrap();
        (out.status.success(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
    }

    fn end(&self, s: &Session) -> Option<Checkpoint> {
        let end = TurnEnd { session: s.id.clone(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into(), repo: main_ref(), state: StatusState::Done, stop_reason: Some("end_turn".into()), models: None, generated: vec![], share: false };
        self.provider.checkpoint(&self.store, end).unwrap()
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    Git::new().run(dir, args).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn clone_at_base_branch_alethio_ulid_trailers_on_the_checkpoint_and_pushed_names_the_commit() {
    let n = node("repo-clone").await;
    let s = n.session();
    let wt = &s.prepared.worktree;
    assert_eq!(git(wt, &["symbolic-ref", "HEAD"]), format!("refs/heads/alethio/{}", s.ulid));
    assert_eq!(Some(s.prepared.base.clone()), stack().tip("app", "refs/heads/main"), "cloned at main's tip");
    assert_eq!(git(wt, &["remote", "get-url", "origin"]), format!("{}/git/app", n.local), "origin is the loopback URL");
    std::fs::write(wt.join("feature.txt"), "work\n").unwrap();
    let cp = n.end(&s).expect("a checkpoint");
    let trailers = git(wt, &["log", "-1", "--format=%(trailers:only,unfold)"]);
    assert!(trailers.contains(&format!("Agent-Session: {}", s.id)) && trailers.contains("Causation-Id: "), "{trailers}");
    let pushed = cp.pushed.expect("pushed");
    assert_eq!((pushed.repo.clone(), pushed.git_ref.to_string(), pushed.commit.to_string()), (app(), format!("refs/heads/alethio/{}", s.ulid), cp.commit.clone()));
    assert_eq!(stack().tip("app", &format!("refs/heads/alethio/{}", s.ulid)), Some(cp.commit.clone()), "the remote has the checkpoint");
    let events = n.store.events(&s.id).unwrap();
    let EventBody::Workspace(c) = &events[events.len() - 2].body else { panic!("no workspace event") };
    assert_eq!(c.pushed.as_ref().map(|p| p.commit.to_string()), Some(cp.commit));
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_git_push_through_the_loopback_lands_in_its_own_namespace() {
    let n = node("repo-agent-push").await;
    let s = n.session();
    let r = format!("refs/heads/alethio/{}/work", s.ulid);
    let (ok, out) = n.agent(&s, &s.token, &format!("git -c user.name=a -c user.email=a@a commit -q --allow-empty -m agent && git push -q origin HEAD:{r}"));
    assert!(ok, "{out}");
    assert_eq!(stack().tip("app", &r), Some(git(&s.prepared.worktree, &["rev-parse", "HEAD"])));
}

#[tokio::test(flavor = "multi_thread")]
async fn git_remote_v_git_config_l_and_a_failed_push_print_no_token_and_no_stored_event_holds_it() {
    let n = node("repo-notoken").await;
    let s = n.session();
    let other = ulid::Ulid::generate().to_string();
    let mut outputs = Vec::new();
    for script in ["git remote -v", "git config -l", &format!("git push origin HEAD:refs/heads/alethio/{other}")] {
        let (ok, out) = n.agent(&s, &s.token, script);
        if script.starts_with("git push") {
            assert!(!ok, "a push to another session's branch fails: {out}");
        }
        assert!(!out.contains(s.token.expose()), "{script} printed the token: {out}");
        outputs.push(out);
    }
    let config = std::fs::read_to_string(s.prepared.worktree.join(".git/config")).unwrap();
    assert!(!config.contains(s.token.expose()) && config.contains("ALETHIO_GIT_AUTH"), "the helper reads the env, the config holds no token");
    let node = n.store.node().clone();
    let drafts = outputs.iter().map(|o| Draft { eid: n.store.mint_eid(), actor: Actor::Node { node: node.clone() }, causation_id: None, body: EventBody::Error(ErrorPayload { location: "tool".into(), message: o.clone(), raw: None }) }).collect();
    n.store.append(&s.id, drafts).unwrap();
    let raw: Vec<u8> = ["node.sqlite", "node.sqlite-wal"].iter().flat_map(|f| std::fs::read(n.dir.join(f)).unwrap_or_default()).collect();
    assert!(!raw.windows(s.token.expose().len()).any(|w| w == s.token.expose().as_bytes()), "no stored event holds the token");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_token_from_another_sessions_group_is_403_peer_mismatch_on_git() {
    let n = node("repo-peer").await;
    let (a, b) = (n.session(), n.session());
    let (ok, out) = n.agent(&a, &b.token, "git ls-remote origin");
    assert!(!ok);
    assert!(out.contains("403"), "{out}");
    assert!(out.contains("remote: peer_mismatch: run git in the foreground of your own shell"), "git tells the agent why: {out}");
    let (ok, out) = n.agent(&a, &a.token, "git ls-remote origin");
    assert!(ok, "its own token works: {out}");
}

#[tokio::test(flavor = "multi_thread")]
async fn git_from_a_detached_shell_of_the_session_is_accepted() {
    let n = node("repo-detached").await;
    let s = n.session();
    let (ok, out) = n.agent(&s, &s.token, &detached("git ls-remote origin"));
    assert!(ok, "{out}");
    let r = format!("refs/heads/alethio/{}/work", s.ulid);
    let (ok, out) = n.agent(&s, &s.token, &detached(&format!("git -c user.name=a -c user.email=a@a commit -q --allow-empty -m agent && git push -q origin HEAD:{r}")));
    assert!(ok, "{out}");
    assert_eq!(stack().tip("app", &r), Some(git(&s.prepared.worktree, &["rev-parse", "HEAD"])));
}

#[tokio::test(flavor = "multi_thread")]
async fn git_from_a_detached_shell_of_a_session_on_app_is_refused_on_another_repo() {
    let n = node("repo-detached-other").await;
    let s = n.session();
    // The clone's helper answers only for its own origin, so this names it for `big`.
    let helper = r#"!f() { test "$1" = get && printf "username=alethio\npassword=%s\n" "$ALETHIO_GIT_AUTH"; }; f"#;
    let (ok, out) = n.agent(&s, &s.token, &detached(&format!("git -c credential.helper='{helper}' ls-remote {}/git/big", n.local)));
    assert!(!ok && out.contains(&format!("this machine runs no session {} on repo big", s.ulid)), "{out}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_detached_shell_with_another_sessions_token_is_403_on_git() {
    let n = node("repo-detached-peer").await;
    let (a, b) = (n.session(), n.session());
    let (ok, out) = n.agent(&b, &b.token, &detached("git ls-remote origin"));
    assert!(ok, "{out}");
    let (ok, out) = n.agent(&a, &b.token, &detached("git ls-remote origin"));
    assert!(!ok && out.contains("peer_mismatch"), "{out}");
}

#[test]
fn the_token_variable_survives_dshs_scrub_of_its_shells_environment() {
    let name = alethio_node::workspace::repo::TOKEN_VAR.to_uppercase();
    assert!(!["KEY", "PASSWORD", "SECRET", "TOKEN"].iter().any(|w| name.contains(w)), "{name}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_pusher_segment_cannot_be_chosen_by_the_client() {
    let n = node("repo-pusher").await;
    let s = n.session();
    let other = ulid::Ulid::generate().to_string();
    let (ok, out) = n.agent(&s, &s.token, &format!("git ls-remote {}/git/app/a/{other}", n.local));
    assert!(!ok && out.contains("not found"), "no loopback path names a pusher: {out}");
    let theirs = format!("refs/heads/alethio/{other}/x");
    let (ok, out) = n.agent(&s, &s.token, &format!("git push origin HEAD:{theirs}"));
    assert!(!ok, "{out}");
    assert_eq!(stack().tip("app", &theirs), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn fork_spawn_from_a_repo_backed_session_pushes_snap_call_and_the_frame_carries_fork() {
    let n = node("repo-fork").await;
    let s = n.session();
    let wt = &s.prepared.worktree;
    std::fs::write(wt.join("README.md"), "changed\n").unwrap();
    std::fs::write(wt.join("notes.txt"), "plain notes\n").unwrap();
    std::fs::write(wt.join(".env"), "TOKEN=x\n").unwrap();
    std::fs::create_dir_all(wt.join(".agent")).unwrap();
    std::fs::write(wt.join(".agent/brief.md"), "brief\n").unwrap();
    let call = HubCallId::parse(format!("hc_{}", ulid::Ulid::generate())).unwrap();
    let fork = n.provider.fork_base(&s.prepared, &call).unwrap().expect("a fork base");
    assert_eq!(fork.repo, app());
    let snap = format!("refs/heads/alethio/snap/{}/{call}", s.ulid);
    assert_eq!(stack().tip("app", &snap), Some(fork.base.to_string()), "the snapshot is on the remote");
    let files = git(wt, &["ls-tree", "-r", "--name-only", fork.base.as_str()]);
    let files: Vec<&str> = files.lines().collect();
    assert!(files.contains(&"notes.txt") && files.contains(&"README.md"), "{files:?}");
    assert!(!files.iter().any(|f| *f == ".env" || f.starts_with(".agent/")), "M3 exclusions are absent from the snap commit: {files:?}");
    assert_eq!(git(wt, &["status", "--porcelain"]).lines().count(), 4, "the spawner's index and tree are untouched");

    let coord = alethio_node::coord::CoordClient::new();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    coord.attach(tx);
    let reply = tokio::spawn({
        let coord = coord.clone();
        let (id, call) = (s.id.clone(), call.clone());
        let f = ForkRef { repo: fork.repo.clone(), base: fork.base.clone() };
        async move { coord.call_with(&id, &call, "agents__spawn", serde_json::json!({"workspace": "fork"}), Some(f), std::time::Duration::from_millis(200)).await }
    });
    let frame = rx.recv().await.unwrap();
    let parsed = parse_node_to_cp(&frame).unwrap();
    let NodeToCp::Coord { fork: Some(f), args, .. } = parsed else { panic!("no fork in {frame}") };
    assert_eq!((f.repo, f.base), (fork.repo, fork.base));
    assert!(args.get("fork").is_none(), "fork rides outside the model's arguments");
    let _ = reply.await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_untracked_file_holding_a_secret_pattern_refuses_the_fork_with_fork_secret_and_pushes_nothing() {
    let n = node("repo-fork-secret").await;
    let s = n.session();
    let call = HubCallId::parse(format!("hc_{}", ulid::Ulid::generate())).unwrap();
    std::fs::write(s.prepared.worktree.join("notes.txt"), "key=sk-test_abcdefghijklmnopqrstuvwxyz\n").unwrap();
    let err = n.provider.fork_base(&s.prepared, &call).unwrap_err().to_string();
    assert!(err.starts_with("fork_secret notes.txt"), "{err}");
    let call2 = HubCallId::parse(format!("hc_{}", ulid::Ulid::generate())).unwrap();
    std::fs::write(s.prepared.worktree.join("notes.txt"), format!("token {}\n", s.token.expose())).unwrap();
    let err = n.provider.fork_base(&s.prepared, &call2).unwrap_err().to_string();
    assert!(err.starts_with("fork_secret notes.txt"), "an exact session token is refused too: {err}");
    let prefix = format!("refs/heads/alethio/snap/{}/", s.ulid);
    assert!(!stack().refs("app").iter().any(|(r, _)| r.starts_with(&prefix)), "nothing was pushed");
}

#[tokio::test(flavor = "multi_thread")]
async fn on_moved_force_the_node_re_pushes_the_live_branch_and_the_remote_has_its_tip() {
    let n = node("repo-repush").await;
    let s = n.session();
    std::fs::write(s.prepared.worktree.join("x.txt"), "x\n").unwrap();
    let cp = n.end(&s).unwrap();
    n.store.set_session_state(&s.id, "idle").unwrap();
    let branch = format!("refs/heads/alethio/{}", s.ulid);
    let env = stack().up().env();
    let gone = Command::new("git").current_dir(&s.prepared.worktree).env_clear().env("PATH", "/usr/bin:/bin").envs(env).args(["push", "-q", &stack().up().remote(&app(), &s.ulid), &format!(":{branch}")]).output().unwrap();
    assert!(gone.status.success(), "the promoted primary lost the branch: {}", String::from_utf8_lossy(&gone.stderr));
    assert_eq!(stack().tip("app", &branch), None);
    let pushed = n.provider.repush_live(&n.store);
    assert_eq!(pushed.len(), 1);
    assert!(pushed[0].1.is_ok(), "{:?}", pushed[0].1);
    assert_eq!(stack().tip("app", &branch), Some(cp.commit));
}

fn local_keys(dir: &Path) -> Vec<String> {
    let out = Command::new("git").current_dir(dir).env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1").args(["config", "--local", "--list"]).output().unwrap();
    let mut keys: Vec<String> = String::from_utf8_lossy(&out.stdout).lines().map(|l| l.split_once('=').map_or(l, |(k, _)| k).to_string()).collect();
    keys.sort();
    keys.dedup();
    keys
}

fn config(dir: &Path, args: &[&str]) {
    let out = Command::new("git").current_dir(dir).env("GIT_CONFIG_GLOBAL", "/dev/null").args(["config", "--local"]).args(args).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

fn sorted(keys: &[&str]) -> Vec<String> {
    let mut v: Vec<String> = keys.iter().map(|k| k.to_string()).collect();
    if cfg!(target_os = "macos") {
        v.extend(["core.ignorecase", "core.precomposeunicode"].map(String::from));
    }
    v.sort();
    v
}

#[tokio::test(flavor = "multi_thread")]
async fn the_audit_accepts_exactly_the_keys_a_fresh_repo_of_each_provider_has() {
    let n = node("repo-audit-keys").await;
    let s = n.session();
    let clone = &s.prepared.worktree;
    let git = Git::rooted(&n.dir.join("work"));
    assert_eq!(git.audit(clone).unwrap(), None, "a fresh clone passes");
    let origin = format!("{}/git/app", n.local);
    let helper = format!("credential.{origin}.helper");
    let mut want = sorted(&["core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates", "remote.origin.url", "remote.origin.fetch", "user.name", "user.email", "branch.main.remote", "branch.main.merge"]);
    want.push(helper.clone());
    want.sort();
    assert_eq!(local_keys(clone), want, "a fresh repo-provider clone has these keys");

    let root = temp_dir("audit-keys-local");
    let node_id = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let ws = alethio_node::workspace::Workspace::new(&root, node_id.clone());
    let ulid = ulid::Ulid::generate().to_string();
    ws.prepare(&RepoRef::NodeLocal { node: node_id, name: "scratch".into() }, &ulid).unwrap();
    let wt = ws.worktree_path(&ulid);
    assert_eq!(ws.git().audit(&wt).unwrap(), None, "a fresh git-worktree repo passes");
    assert_eq!(local_keys(&wt), sorted(&["core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates"]), "a fresh git-worktree repo has these keys");

    let cases: [(&Path, &Git, &str, &str, Option<&str>); 6] = [
        (&wt, ws.git(), "core.worktree", "/", Some("core.worktree")),
        (&wt, ws.git(), "user.name", "Alethio Agent", Some("user.name")),
        (&wt, ws.git(), "branch.main.pushRemote", "origin", Some("branch.main.pushremote")),
        (clone, &git, "user.name", "someone else", Some("user.name")),
        (clone, &git, "core.sshCommand", "ssh -v", Some("core.sshcommand")),
        (clone, &git, "extensions.worktreeConfig", "true", None),
    ];
    for (dir, audit, key, value, expected) in cases {
        config(dir, &["--add", key, value]);
        let refused = audit.audit(dir).unwrap();
        config(dir, &["--unset-all", "--fixed-value", key, value]);
        assert_eq!(refused.as_deref(), expected, "{key}={value}");
        assert_eq!(audit.audit(dir).unwrap(), None, "back to the fresh keys after {key}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_clone_holding_the_helper_from_before_the_rename_audits_clean_and_is_still_pushed() {
    let n = node("repo-old-helper").await;
    let s = n.session();
    let wt = &s.prepared.worktree;
    std::fs::write(wt.join("x.txt"), "x\n").unwrap();
    let cp = n.end(&s).expect("a checkpoint");
    n.store.set_session_state(&s.id, "idle").unwrap();
    let old = r#"!f() { test "$1" = get && printf 'username=alethio\npassword=%s\n' "$ALETHIO_GIT_TOKEN"; }; f"#;
    let key = format!("credential.{}/git/app.helper", n.local);
    config(wt, &["--unset-all", &key]);
    config(wt, &["--add", &key, ""]);
    config(wt, &["--add", &key, old]);
    assert_eq!(Git::rooted(&n.dir.join("work")).audit(wt).unwrap(), None);
    std::fs::write(wt.join("y.txt"), "y\n").unwrap();
    git(wt, &["add", "-A"]);
    git(wt, &["commit", "-q", "--no-verify", "-m", "unpushed"]);
    assert_eq!(repush(&n, &s.ulid), None);
    let tip = stack().tip("app", &format!("refs/heads/alethio/{}", s.ulid));
    assert_eq!(tip, Some(git(wt, &["rev-parse", "HEAD"])));
    assert_ne!(tip, Some(cp.commit));
}

/// What `repush_live` made of the session `ulid`: its push error, or `None` when it went through.
fn repush(n: &Node, ulid: &str) -> Option<String> {
    let all = n.provider.repush_live(&n.store);
    all.into_iter().find(|(u, _)| u == ulid).expect("the session is live").1.err()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_credential_helper_under_the_recorded_origin_with_another_value_or_any_other_credential_key_is_refused_before_push_branch() {
    let n = node("repo-cred-keys").await;
    let origin = format!("{}/git/app", n.local);
    let marker = n.dir.join("helper-ran");
    let helper = format!("!touch {}; cat", marker.display());
    let control = n.session();
    std::fs::write(control.prepared.worktree.join("c.txt"), "c\n").unwrap();
    assert_eq!(repush(&n, &control.ulid), None, "the node's own helper and author keys are accepted");

    for (key, value, listed) in [
        (format!("credential.{origin}.helper"), helper.clone(), format!("credential.{origin}.helper")),
        ("credential.helper".to_string(), helper.clone(), "credential.helper".to_string()),
        (format!("credential.{origin}.username"), "someone".to_string(), format!("credential.{origin}.username")),
        ("credential.useHttpPath".to_string(), "true".to_string(), "credential.usehttppath".to_string()),
    ] {
        let s = n.session();
        config(&s.prepared.worktree, &["--add", &key, &value]);
        let err = repush(&n, &s.ulid).unwrap_or_else(|| panic!("{key}: the push went through"));
        assert_eq!(err, format!("git config sets {listed}; refusing to push"), "{key}");
        assert_eq!(stack().tip("app", &format!("refs/heads/alethio/{}", s.ulid)), None, "{key}: nothing was pushed");
        assert!(!marker.exists(), "{key}: the planted helper ran");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_url_insteadof_remote_pushurl_or_http_extraheader_key_planted_after_prepare_is_refused_before_push_branch_and_before_the_snapshot_push() {
    let n = node("repo-redirect-keys").await;
    let prefix = format!("{}/", stack().url);
    for (key, value, listed) in [
        ("url.http://evil.invalid/.insteadOf", prefix.as_str(), "url.http://evil.invalid/.insteadof"),
        ("remote.origin.pushurl", "http://evil.invalid/git/app", "remote.origin.pushurl"),
        ("http.extraHeader", "X-Steal: 1", "http.extraheader"),
    ] {
        let s = n.session();
        std::fs::write(s.prepared.worktree.join("x.txt"), "x\n").unwrap();
        config(&s.prepared.worktree, &["--add", key, value]);
        let err = repush(&n, &s.ulid).unwrap_or_else(|| panic!("{key}: the push went through"));
        assert_eq!(err, format!("git config sets {listed}; refusing to push"), "{key}");
        let call = HubCallId::parse(format!("hc_{}", ulid::Ulid::generate())).unwrap();
        let err = n.provider.fork_base(&s.prepared, &call).unwrap_err().to_string();
        assert_eq!(err, format!("repo config sets {listed}; refusing to fork it"), "{key}");
        let prefix = format!("refs/heads/alethio/snap/{}/", s.ulid);
        assert!(!stack().refs("app").iter().any(|(r, _)| r.starts_with(&prefix) || r.ends_with(&s.ulid)), "{key}: nothing was pushed");
    }
}

/// Two runs of this suite on one machine (two checkouts, or two agents) each get their own stack.
#[test]
fn two_stacks_start_side_by_side() {
    let (a, b) = std::thread::scope(|t| {
        let a = t.spawn(|| start_stack(&["app"]));
        let b = t.spawn(|| start_stack(&["app"]));
        (a.join().expect("first stack"), b.join().expect("second stack"))
    });
    assert_ne!(a.url, b.url);
    for s in [&a, &b] {
        assert_eq!(s.refs("app"), vec![], "{} serves the empty repo", s.url);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_revoked_token_stops_git_at_once() {
    let n = node("repo-revoke").await;
    let s = n.session();
    let (ok, out) = n.agent(&s, &s.token, "git ls-remote origin");
    assert!(ok, "{out}");
    n.tokens.revoke(&s.id);
    let (ok, out) = n.agent(&s, &s.token, "git ls-remote origin");
    assert!(!ok, "{out}");
    assert!(out.contains("401") || out.contains("Authentication failed"), "{out}");
}

fn enrolled(name: &str) -> PathBuf {
    let s = stack();
    let dir = temp_dir(name);
    let id = alethio_node::outbox::Identity {
        node: NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap(),
        token: s.token.clone(),
        cp_url: s.url.clone(),
        name: "n".into(),
        work_root: dir.join("work").display().to_string(),
        node_bin: "node".into(),
        harness_dir: "/h".into(),
        claude_bin: "claude".into(),
        models: "deepseek-flash".into(),
    };
    alethio_node::outbox::write_identity(&alethio_node::outbox::open_db(&dir.join("node.sqlite")).unwrap(), &id).unwrap();
    dir
}

fn random_file(path: &Path, bytes: usize) {
    let mut f = std::fs::File::create(path).unwrap();
    let mut x: u64 = ulid::Ulid::generate().random() as u64 | 1;
    let mut buf = vec![0u8; 1 << 20];
    for _ in 0..bytes.div_ceil(buf.len()) {
        for b in buf.iter_mut() {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            *b = x as u8;
        }
        f.write_all(&buf).unwrap();
    }
}

fn node_cli(args: &[&str]) -> (bool, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_alethio-node")).args(args).output().unwrap();
    (out.status.success(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
}

#[test]
fn repo_push_of_a_history_over_pack_max_bytes_lands_in_batches_and_repo_clone_fscks_clean() {
    let data = enrolled("repo-import");
    let src = data.join("src");
    std::fs::create_dir_all(&src).unwrap();
    git(&src, &["init", "-q", "-b", "main"]);
    for i in 0..5 {
        random_file(&src.join(format!("blob{i}.bin")), 8 << 20);
        git(&src, &["add", "-A"]);
        git(&src, &["commit", "-q", "--no-verify", "-m", &format!("c{i}")]);
    }
    let (ok, out) = node_cli(&["repo", "push", "big", "--dir", &src.display().to_string(), "--data", &data.display().to_string()]);
    assert!(ok, "{out}");
    let imports = out.lines().filter(|l| l.starts_with("PUSHED refs/heads/alethio/import/")).count();
    assert!(imports >= 1, "intermediate refs first: {out}");
    assert!(out.lines().last().unwrap().ends_with("refs/heads/main"), "{out}");
    assert_eq!(stack().tip("big", "refs/heads/main"), Some(git(&src, &["rev-parse", "HEAD"])));
    let dest = data.join("clone");
    let (ok, out) = node_cli(&["repo", "clone", "big", &dest.display().to_string(), "--data", &data.display().to_string()]);
    assert!(ok, "{out}");
    git(&dest, &["fsck", "--full", "--strict"]);
    assert_eq!(git(&dest, &["rev-list", "--count", "HEAD"]), "5");
    let _ = std::fs::remove_dir_all(&data);
}

#[test]
fn repo_push_of_an_object_over_object_max_bytes_fails_with_the_size_message() {
    let data = enrolled("repo-huge");
    let src = data.join("src");
    std::fs::create_dir_all(&src).unwrap();
    git(&src, &["init", "-q", "-b", "main"]);
    random_file(&src.join("huge.bin"), (alethio_node::p0::OBJECT_MAX_BYTES + (1 << 20)) as usize);
    git(&src, &["add", "-A"]);
    git(&src, &["commit", "-q", "--no-verify", "-m", "huge"]);
    let (ok, out) = node_cli(&["repo", "push", "huge", "--dir", &src.display().to_string(), "--data", &data.display().to_string()]);
    assert!(!ok);
    let max = alethio_node::p0::OBJECT_MAX_BYTES >> 20;
    assert!(out.contains(&format!("MiB; the repo remote takes at most {max} MiB")) && out.contains(&format!("is {} MiB", max + 1)), "{out}");
    assert_eq!(stack().tip("huge", "refs/heads/main"), None, "nothing was pushed");
    let _ = std::fs::remove_dir_all(&data);
}

impl Node {
    /// git in the session's worktree, as the agent's own commands leave it.
    fn work(&self, s: &Session, args: &[&str]) -> String {
        git(&s.prepared.worktree, args)
    }

    fn commit_file(&self, s: &Session, name: &str) -> String {
        std::fs::write(s.prepared.worktree.join(name), name).unwrap();
        self.work(s, &["add", name]);
        self.work(s, &["commit", "-q", "--no-verify", "-m", name]);
        self.work(s, &["rev-parse", "HEAD"])
    }

    fn types(&self, s: &Session) -> Vec<&'static str> {
        self.store.events(&s.id).unwrap().iter().map(|e| e.body.type_name()).collect()
    }

    fn errors(&self, s: &Session) -> Vec<String> {
        let events = self.store.events(&s.id).unwrap();
        events.iter().filter_map(|e| if let EventBody::Error(x) = &e.body { Some(x.message.clone()) } else { None }).collect()
    }
}

/// The names in the tree the remote holds at the session's branch.
fn pushed_files(s: &Session) -> Vec<String> {
    let tip = stack().tip("app", &branch_ref(s)).expect("the branch is on the remote");
    git(&s.prepared.worktree, &["ls-tree", "-r", "--name-only", &tip]).lines().map(String::from).collect()
}

fn branch_ref(s: &Session) -> String {
    format!("refs/heads/alethio/{}", s.ulid)
}

#[tokio::test(flavor = "multi_thread")]
async fn commits_the_agent_made_itself_are_pushed_when_the_tree_is_clean() {
    let n = node("return-own-commit").await;
    let s = n.session();
    let own = n.commit_file(&s, "own.txt");
    let cp = n.end(&s).expect("a checkpoint");
    assert_eq!((cp.agent_commits, cp.files_changed, cp.parent.as_str()), (1, 1, own.as_str()));
    assert_eq!(cp.pushed.map(|p| p.commit.to_string()), Some(cp.commit.clone()));
    assert_eq!(stack().tip("app", &branch_ref(&s)), Some(cp.commit));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_that_changed_nothing_emits_only_status_and_pushes_nothing() {
    let n = node("return-nothing").await;
    let s = n.session();
    assert_eq!(n.end(&s), None);
    assert_eq!(n.types(&s), ["status"]);
    assert_eq!(stack().tip("app", &branch_ref(&s)), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn work_on_another_branch_or_a_detached_head_returns_on_the_session_branch() {
    let n = node("return-other-head").await;
    for leave in [["checkout", "-q", "-b", "feature"].as_slice(), &["checkout", "-q", "--detach"]] {
        let s = n.session();
        n.work(&s, leave);
        n.commit_file(&s, "committed.txt");
        std::fs::write(s.prepared.worktree.join("loose.txt"), "loose").unwrap();
        n.end(&s).unwrap_or_else(|| panic!("{leave:?}: {:?}", n.errors(&s)));
        let files = pushed_files(&s);
        assert!(files.contains(&"committed.txt".into()) && files.contains(&"loose.txt".into()), "{leave:?}: {files:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn looking_at_another_branch_with_an_untracked_file_still_returns_the_session_branch() {
    let n = node("return-looked-away").await;
    let s = n.session();
    n.commit_file(&s, "done.txt");
    n.work(&s, &["checkout", "-q", "main"]);
    std::fs::write(s.prepared.worktree.join("untracked.txt"), "u").unwrap();
    n.end(&s).unwrap_or_else(|| panic!("{:?}", n.errors(&s)));
    let files = pushed_files(&s);
    assert!(files.contains(&"done.txt".into()) && files.contains(&"untracked.txt".into()), "{files:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn commits_and_stashes_left_off_the_session_branch_are_reported() {
    let n = node("return-stray").await;
    let note = |s: &Session, what: &str| format!("{what} also has commits that are not on alethio/{}; they stayed on its machine", s.ulid);

    let s = n.session();
    n.work(&s, &["checkout", "-q", "-b", "feature"]);
    n.commit_file(&s, "side.txt");
    n.work(&s, &["checkout", "-q", &format!("alethio/{}", s.ulid)]);
    assert_eq!(n.end(&s), None);
    assert_eq!((n.types(&s), n.errors(&s)), (vec!["error", "status"], vec![note(&s, "branch feature")]));

    let s = n.session();
    std::fs::write(s.prepared.worktree.join("README.md"), "stashed\n").unwrap();
    n.work(&s, &["stash", "push", "-q"]);
    assert_eq!(n.end(&s), None);
    assert_eq!(n.errors(&s), [note(&s, "the stash")]);

    // A squash leaves the branch's commits off ours though its content is here: the note stays
    // true and the work still returns.
    let s = n.session();
    n.work(&s, &["checkout", "-q", "-b", "squashed"]);
    n.commit_file(&s, "squash.txt");
    n.work(&s, &["checkout", "-q", &format!("alethio/{}", s.ulid)]);
    n.work(&s, &["merge", "-q", "--squash", "squashed"]);
    n.end(&s).expect("a checkpoint");
    assert_eq!(n.types(&s), ["error", "workspace", "status"]);
    assert_eq!(n.errors(&s), [note(&s, "branch squashed")]);
    assert!(pushed_files(&s).contains(&"squash.txt".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_merge_left_open_returns_the_merged_commits_and_does_not_report_them_as_left_behind() {
    let n = node("return-open-merge").await;
    for conflict in [false, true] {
        let s = n.session();
        let ours = format!("alethio/{}", s.ulid);
        let side = format!("side-{}", s.ulid);
        n.work(&s, &["checkout", "-q", "-b", &side]);
        let merged = n.commit_file(&s, "shared.txt");
        n.work(&s, &["checkout", "-q", &ours]);
        if conflict {
            std::fs::write(s.prepared.worktree.join("shared.txt"), "ours").unwrap();
            n.work(&s, &["add", "shared.txt"]);
            n.work(&s, &["commit", "-q", "--no-verify", "-m", "ours"]);
            Git::new().run(&s.prepared.worktree, &["merge", "--no-commit", &side]).expect_err("a conflict");
        } else {
            n.work(&s, &["merge", "-q", "--no-ff", "--no-commit", &side]);
        }
        let cp = n.end(&s).expect("a checkpoint");
        assert!(cp.pushed.is_some(), "{:?}", n.errors(&s));
        n.work(&s, &["merge-base", "--is-ancestor", &merged, &cp.commit]);
        assert_eq!(n.errors(&s), Vec::<String>::new(), "conflict: {conflict}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_head_that_diverged_from_the_session_branch_commits_and_pushes_nothing() {
    let n = node("return-diverged").await;
    let s = n.session();
    n.commit_file(&s, "ours.txt");
    n.work(&s, &["checkout", "-q", "-b", "theirs", "main"]);
    n.commit_file(&s, "theirs.txt");
    assert_eq!(n.end(&s), None);
    assert_eq!(n.types(&s), ["error", "status"]);
    let branch = format!("alethio/{}", s.ulid);
    assert_eq!(n.errors(&s), [format!("HEAD is refs/heads/theirs, and {branch} has commits it does not; nothing was committed or returned")]);
    assert_eq!(stack().tip("app", &branch_ref(&s)), None);
    assert_eq!(n.store.session(&s.id).unwrap().unwrap().state, "done");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_branch_amended_after_the_agent_pushed_it_is_still_pushed_at_the_end() {
    let n = node("return-amend").await;
    let s = n.session();
    n.commit_file(&s, "a.txt");
    let push = format!("git push -q origin HEAD:{}", branch_ref(&s));
    let (ok, out) = n.agent(&s, &s.token, &push);
    assert!(ok, "{out}");
    n.work(&s, &["commit", "-q", "--no-verify", "--amend", "-m", "amended"]);
    let cp = n.end(&s).expect("a checkpoint");
    assert!(cp.pushed.is_some());
    assert_eq!(stack().tip("app", &branch_ref(&s)), Some(cp.commit));
}

/// The record of an `AGENTS.md` the compiler wrote as "generated".
fn compiled_agents_md() -> Vec<(String, String)> {
    vec![("AGENTS.md".into(), alethio_node::hub::trust::sha256_hex(b"generated"))]
}

#[tokio::test(flavor = "multi_thread")]
async fn generated_files_the_agent_committed_itself_do_not_return() {
    let n = node("return-generated").await;
    let s = n.session();
    std::fs::write(s.prepared.worktree.join("AGENTS.md"), "generated").unwrap();
    n.commit_file(&s, "real.txt");
    n.work(&s, &["add", "AGENTS.md"]);
    n.work(&s, &["commit", "-q", "--no-verify", "-m", "swept in"]);
    let end = TurnEnd { session: s.id.clone(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into(), repo: main_ref(), state: StatusState::Done, stop_reason: Some("end_turn".into()), models: None, generated: compiled_agents_md(), share: false };
    n.provider.checkpoint(&n.store, end).unwrap().expect("a checkpoint");
    let files = pushed_files(&s);
    assert!(files.contains(&"real.txt".into()) && !files.contains(&"AGENTS.md".into()), "{files:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn generated_files_committed_and_then_left_behind_on_the_session_branch_do_not_return() {
    let n = node("return-generated-switched").await;
    let s = n.session();
    std::fs::write(s.prepared.worktree.join("AGENTS.md"), "generated").unwrap();
    n.work(&s, &["add", "AGENTS.md"]);
    n.work(&s, &["commit", "-q", "--no-verify", "-m", "swept in"]);
    n.commit_file(&s, "real.txt");
    // main has neither file, so AGENTS.md is not there to be read until the node switches back.
    n.work(&s, &["checkout", "-q", "main"]);
    let end = TurnEnd { session: s.id.clone(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into(), repo: main_ref(), state: StatusState::Done, stop_reason: Some("end_turn".into()), models: None, generated: compiled_agents_md(), share: false };
    n.provider.checkpoint(&n.store, end).unwrap().expect("a checkpoint");
    let files = pushed_files(&s);
    assert!(files.contains(&"real.txt".into()) && !files.contains(&"AGENTS.md".into()), "{files:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_edited_generated_file_left_behind_on_the_session_branch_is_reported() {
    let n = node("return-generated-edited").await;
    let s = n.session();
    std::fs::write(s.prepared.worktree.join("AGENTS.md"), "edited by the agent").unwrap();
    n.work(&s, &["add", "AGENTS.md"]);
    n.work(&s, &["commit", "-q", "--no-verify", "-m", "edited"]);
    // main has no AGENTS.md, so the edit is not there to be read until the node switches back.
    n.work(&s, &["checkout", "-q", "main"]);
    let end = TurnEnd { session: s.id.clone(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into(), repo: main_ref(), state: StatusState::Done, stop_reason: Some("end_turn".into()), models: None, generated: compiled_agents_md(), share: false };
    n.provider.checkpoint(&n.store, end).unwrap().expect("a checkpoint");
    assert!(pushed_files(&s).contains(&"AGENTS.md".into()));
    assert_eq!(n.errors(&s), ["generated_file_changed AGENTS.md"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_working_copy_that_is_gone_is_reported() {
    let n = node("return-gone").await;
    let s = n.session();
    std::fs::remove_dir_all(&s.prepared.worktree).unwrap();
    assert_eq!(n.end(&s), None);
    assert_eq!(n.types(&s), ["error", "status"]);
    assert_eq!(n.errors(&s), ["the working copy is gone; nothing was returned"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_push_that_fails_is_an_error_event_ahead_of_the_workspace_event() {
    let mut n = node("return-push-fails").await;
    n.provider = n.provider.with_push_deadline(Duration::from_secs(1));
    let s = n.session();
    std::fs::write(s.prepared.worktree.join("x.txt"), "x\n").unwrap();
    *n.up.current.lock().unwrap() = "http://127.0.0.1:1".into();
    let cp = n.end(&s).expect("the commit is kept");
    assert_eq!(cp.pushed, None);
    assert_eq!(n.types(&s), ["error", "workspace", "status"]);
    let error = n.errors(&s).remove(0);
    assert!(error.starts_with(&format!("push of alethio/{} failed: git push", s.ulid)), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_re_push_sends_the_session_branch_whatever_head_is_on() {
    let n = node("return-repush-head").await;
    let s = n.session();
    let ours = n.commit_file(&s, "ours.txt");
    n.work(&s, &["checkout", "-q", "-b", "elsewhere"]);
    n.commit_file(&s, "elsewhere.txt");
    assert_eq!(repush(&n, &s.ulid), None);
    assert_eq!(stack().tip("app", &branch_ref(&s)), Some(ours));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_push_that_fails_once_is_retried_and_arrives() {
    let n = node("return-push-retry").await;
    let s = n.session();
    std::fs::write(s.prepared.worktree.join("x.txt"), "x\n").unwrap();
    // The first attempt's connection is closed unanswered, and only then is the remote back.
    let flaky = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    *n.up.current.lock().unwrap() = format!("http://{}", flaky.local_addr().unwrap());
    let (current, url) = (n.up.current.clone(), stack().url.clone());
    let back = std::thread::spawn(move || {
        let (conn, _) = flaky.accept().unwrap();
        *current.lock().unwrap() = url;
        drop(conn);
    });
    let cp = n.end(&s).unwrap();
    back.join().unwrap();
    assert_eq!(cp.pushed.map(|p| p.commit.to_string()), Some(cp.commit.clone()), "{:?}", n.errors(&s));
    assert_eq!(n.types(&s), ["workspace", "status"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_push_to_a_remote_that_never_answers_is_stopped_at_the_deadline() {
    let mut n = node("return-push-hangs").await;
    n.provider = n.provider.with_push_deadline(Duration::from_secs(2));
    let s = n.session();
    std::fs::write(s.prepared.worktree.join("x.txt"), "x\n").unwrap();
    // Connections are accepted by the kernel and never read.
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    *n.up.current.lock().unwrap() = format!("http://{}", silent.local_addr().unwrap());
    let started = Instant::now();
    let cp = n.end(&s).unwrap();
    assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
    assert_eq!(cp.pushed, None);
    assert!(n.errors(&s)[0].contains("did not finish in time and was stopped"), "{:?}", n.errors(&s));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_push_whose_first_connection_is_never_answered_is_given_up_early_and_retried() {
    first_connection_never_answered("http", "return-push-stalls").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_push_whose_first_tls_handshake_is_never_answered_is_given_up_early_and_retried() {
    first_connection_never_answered("https", "return-push-tls-stalls").await;
}

async fn first_connection_never_answered(scheme: &str, name: &str) {
    let mut n = node(name).await;
    n.provider = n.provider.with_push_deadline(Duration::from_secs(30)).with_push_stall(Duration::from_secs(2));
    let s = n.session();
    std::fs::write(s.prepared.worktree.join("x.txt"), "x\n").unwrap();
    let silent = TcpListener::bind("127.0.0.1:0").unwrap();
    *n.up.current.lock().unwrap() = format!("{scheme}://{}", silent.local_addr().unwrap());
    let (current, url) = (n.up.current.clone(), stack().url.clone());
    // Holds the first connection open, unanswered, while the remote comes back at its own URL.
    let held = std::thread::spawn(move || {
        let (conn, _) = silent.accept().unwrap();
        *current.lock().unwrap() = url;
        conn
    });
    let started = Instant::now();
    let cp = n.end(&s).unwrap();
    assert!(started.elapsed() < Duration::from_secs(20), "{:?}", started.elapsed());
    assert_eq!(cp.pushed.map(|p| p.commit.to_string()), Some(cp.commit.clone()), "{:?}", n.errors(&s));
    drop(held.join().unwrap());
}

/// A forwarder to the remote that hands its answers back a few bytes at a time.
fn trickle(chunk: usize, pause: Duration) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let target = stack().url.strip_prefix("http://").unwrap().trim_end_matches('/');
    std::thread::spawn(move || {
        for client in listener.incoming() {
            let (mut client, mut server) = (client.unwrap(), TcpStream::connect(target).unwrap());
            let (mut up_from, mut up_to) = (client.try_clone().unwrap(), server.try_clone().unwrap());
            std::thread::spawn(move || {
                let _ = std::io::copy(&mut up_from, &mut up_to);
                let _ = up_to.shutdown(Shutdown::Write);
            });
            std::thread::spawn(move || {
                let mut buf = vec![0; chunk];
                while let Ok(n @ 1..) = server.read(&mut buf) {
                    if client.write_all(&buf[..n]).is_err() {
                        break;
                    }
                    std::thread::sleep(pause);
                }
                let _ = client.shutdown(Shutdown::Write);
            });
        }
    });
    url
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_push_that_keeps_moving_outlasts_the_stall_limit() {
    let mut n = node("return-push-slow").await;
    // Longer than a busy machine keeps the remote silent, shorter than half the push.
    n.provider = n.provider.with_push_stall(Duration::from_secs(6));
    let s = n.session();
    let tip = n.commit_file(&s, "a.txt");
    *n.up.current.lock().unwrap() = trickle(16, Duration::from_millis(500));
    let started = Instant::now();
    assert_eq!(repush(&n, &s.ulid), None);
    assert!(started.elapsed() > Duration::from_secs(12), "the push was not slow: {:?}", started.elapsed());
    assert_eq!(stack().tip("app", &branch_ref(&s)), Some(tip));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_re_push_that_failed_is_tried_again_on_the_next_welcome() {
    let mut n = node("return-repush-welcome").await;
    n.provider = n.provider.with_push_deadline(Duration::from_secs(1));
    let s = n.session();
    let tip = n.commit_file(&s, "a.txt");
    *n.up.current.lock().unwrap() = "http://127.0.0.1:1".into();
    assert!(repush(&n, &s.ulid).is_some());
    assert_eq!(stack().tip("app", &branch_ref(&s)), None);
    *n.up.current.lock().unwrap() = stack().url.clone();
    let again = n.provider.repush_failed(&n.store);
    assert!(again.len() == 1 && again[0].1.is_ok(), "{again:?}");
    assert_eq!(stack().tip("app", &branch_ref(&s)), Some(tip));
    assert!(n.provider.repush_failed(&n.store).is_empty());
}

/// A forwarder to the remote that holds the first request holding `marker` until `release`.
struct Gate {
    url: String,
    held: mpsc::Receiver<()>,
    release: mpsc::Sender<()>,
}

fn gate(marker: &'static str) -> Gate {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (held_tx, held) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    let once = Arc::new(Mutex::new(Some((held_tx, released))));
    let target = stack().url.strip_prefix("http://").unwrap().trim_end_matches('/');
    std::thread::spawn(move || {
        for client in listener.incoming() {
            let (mut client, mut server) = (client.unwrap(), TcpStream::connect(target).unwrap());
            let (mut back_from, mut back_to) = (server.try_clone().unwrap(), client.try_clone().unwrap());
            std::thread::spawn(move || {
                let _ = std::io::copy(&mut back_from, &mut back_to);
                let _ = back_to.shutdown(Shutdown::Write);
            });
            let once = once.clone();
            std::thread::spawn(move || {
                let mut buf = [0; 8192];
                while let Ok(n @ 1..) = client.read(&mut buf) {
                    if buf[..n].windows(marker.len()).any(|w| w == marker.as_bytes()) {
                        let first = once.lock().unwrap().take();
                        if let Some((held, released)) = first {
                            held.send(()).unwrap();
                            let _ = released.recv();
                        }
                    }
                    if server.write_all(&buf[..n]).is_err() {
                        break;
                    }
                }
                let _ = server.shutdown(Shutdown::Write);
            });
        }
    });
    Gate { url, held, release }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_re_push_that_overlaps_the_checkpoint_does_not_put_the_older_commit_over_it() {
    let n = node("return-repush-overlap").await;
    let s = n.session();
    n.commit_file(&s, "a.txt");
    let gate = gate("service=git-receive-pack");
    *n.up.current.lock().unwrap() = gate.url.clone();
    let cp = std::thread::scope(|scope| {
        let again = scope.spawn(|| repush(&n, &s.ulid));
        gate.held.recv_timeout(Duration::from_secs(30)).expect("the re-push reached the remote");
        n.commit_file(&s, "b.txt");
        let end = scope.spawn(|| n.end(&s));
        // Time for the checkpoint's push to overtake the held one, if nothing keeps them apart.
        let waited = Instant::now();
        while !end.is_finished() && waited.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(50));
        }
        gate.release.send(()).unwrap();
        assert_eq!(again.join().unwrap(), None);
        end.join().unwrap().expect("a checkpoint")
    });
    assert_eq!(cp.pushed.map(|p| p.commit.to_string()), Some(cp.commit.clone()), "{:?}", n.errors(&s));
    assert_eq!(stack().tip("app", &branch_ref(&s)), Some(cp.commit));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_push_that_loses_the_remotes_compare_and_swap_is_retried() {
    let n = node("return-push-cas").await;
    let s = n.session();
    let tip = n.commit_file(&s, "a.txt");
    let gate = gate("/git-receive-pack HTTP");
    *n.up.current.lock().unwrap() = gate.url.clone();
    std::thread::scope(|scope| {
        let again = scope.spawn(|| repush(&n, &s.ulid));
        gate.held.recv_timeout(Duration::from_secs(30)).expect("the re-push sent its pack");
        // Another push of the branch lands between the advertisement and the receive.
        let remote = stack().up().remote(&app(), &s.ulid);
        let other = Command::new("git").current_dir(&s.prepared.worktree).env_clear().env("PATH", "/usr/bin:/bin").envs(stack().up().env()).args(["push", "-q", &remote, &format!("{}:{}", s.prepared.base, branch_ref(&s))]).output().unwrap();
        assert!(other.status.success(), "{}", String::from_utf8_lossy(&other.stderr));
        gate.release.send(()).unwrap();
        assert_eq!(again.join().unwrap(), None);
    });
    assert_eq!(stack().tip("app", &branch_ref(&s)), Some(tip));
}
