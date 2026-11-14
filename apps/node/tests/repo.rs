//! The `repo` provider and the node's loopback `/git` (M4 §1.6, §1.7, §1.8) against real workerd
//! serving G's `RepoDO` (`tests/fixtures/repo-stack.mts`) and stock git run as the agent would.

mod common;

use std::io::{BufRead as _, Write as _};
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};

use alethio_node::gateway::{Gateway, GatewayProfile, pricing::PriceTable};
use alethio_node::gitproxy::GitUpstream;
use alethio_node::local_http::{self, PeerCheck};
use alethio_node::outbox::{Draft, SessionRow, Store};
use alethio_node::tokens::{Grant, SessionToken, Tokens};
use alethio_node::workspace::provider::{PrepareReq, WorkspaceProvider};
use alethio_node::workspace::repo::RepoProvider;
use alethio_node::workspace::{Git, Prepared, TurnEnd};
use alethio_protocol::*;
use common::temp_dir;

struct Stack {
    url: String,
    token: String,
    _child: Mutex<std::process::Child>,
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
    let mut line = String::new();
    std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap_or_else(|e| panic!("repo stack: {e}: {line:?}"));
    Stack { url: v["url"].as_str().unwrap().into(), token: v["token"].as_str().unwrap().into(), _child: Mutex::new(child) }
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
    let server = local_http::bind_with_git(0, tokens.clone(), gateway, hub, Some(check), Some(s.up())).await.unwrap();
    let local = format!("http://{}", server.addr);
    let provider = RepoProvider::new(&dir.join("work"), node, s.up(), &local, store.redactor.clone());
    Node { dir, store, tokens, groups, local, provider }
}

struct Session {
    id: SessionId,
    ulid: String,
    token: SessionToken,
    prepared: Prepared,
}

impl Node {
    fn session(&self) -> Session {
        let ulid = ulid::Ulid::generate().to_string();
        let id = SessionId::parse(format!("session:{ulid}")).unwrap();
        let token = self.tokens.mint(Grant::gateway(id.clone(), HarnessId::parse("codex").unwrap(), "deepseek-flash".into()));
        let prepared = self.provider.prepare(&PrepareReq { repo: main_ref(), ulid: ulid.clone(), spawner: None }).unwrap();
        self.store.put_session(&SessionRow { session: id.to_string(), state: "running".into(), ..Default::default() }).unwrap();
        self.store.set_last_checkpoint(&id, &prepared.base).unwrap();
        Session { id, ulid, token, prepared }
    }

    /// `script` with `sh` in the worktree as the agent of `bound`'s session would run it: its own
    /// process group, peer-bound to `bound`, holding `token` in `ALETHIO_GIT_TOKEN`.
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
            .env("ALETHIO_GIT_TOKEN", token.expose())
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
        let end = TurnEnd { session: s.id.clone(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into(), repo: main_ref(), state: StatusState::Done, stop_reason: Some("end_turn".into()), models: None, unchanged_generated: vec![], share: false };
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
    assert!(!config.contains(s.token.expose()) && config.contains("ALETHIO_GIT_TOKEN"), "the helper reads the env, the config holds no token");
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
    let (ok, out) = n.agent(&a, &a.token, "git ls-remote origin");
    assert!(ok, "its own token works: {out}");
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
