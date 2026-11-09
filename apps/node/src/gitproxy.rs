//! Git through the node (docs/M4-PLAN.md §1.7, §1.8): the loopback `/git/<repo>/...` endpoint for
//! agents, forwarded to the control plane with the node's own bearer, and the `mirror_push` job.
//! Every git process gets its credentials from `GIT_CONFIG_*` variables scoped to one URL, never
//! from a URL or a config file.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::{Request, Response, StatusCode};

use alethio_protocol::{GitRef, RepoName, SessionId, Sha1};

use crate::local_http::Body;
use crate::tokens::lock_recover;
use crate::workspace::Git;

/// Where git goes upstream: the deployment the node link is on, with the node's own bearer.
#[derive(Clone)]
pub struct GitUpstream {
    pub current: Arc<Mutex<String>>,
    pub node_token: String,
}

impl GitUpstream {
    pub fn cp(&self) -> String {
        lock_recover(&self.current).trim_end_matches('/').to_string()
    }

    /// The repo remote's URL for `pusher` (a session ulid, or `import`).
    pub fn remote(&self, repo: &RepoName, pusher: &str) -> String {
        format!("{}/git/{repo}/a/{pusher}", self.cp())
    }

    /// Env for a node-side git process: the proxy variables and the node bearer, scoped to the
    /// control plane's URL so it is never sent anywhere else.
    pub fn env(&self) -> Vec<(String, String)> {
        let auth = vec![(format!("http.{}/.extraHeader", self.cp()), format!("Authorization: Bearer {}", self.node_token))];
        net_env().into_iter().chain(config_env(&auth)).collect()
    }
}

const GIT_OPS: [&str; 3] = ["info/refs", "git-upload-pack", "git-receive-pack"];
/// Request headers git's smart HTTP needs upstream; credentials never pass.
const FORWARD_REQ: [&str; 4] = ["content-type", "content-encoding", "accept", "git-protocol"];
const FORWARD_RES: [&str; 4] = ["content-type", "cache-control", "expires", "pragma"];

fn upstream_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| crate::connector::proxy::http_client(crate::connector::proxy::process_env()).redirect(reqwest::redirect::Policy::none()).build().expect("http client"))
}

/// `/git/<repo>/<op>` on the loopback server for a session already authenticated and peer-bound:
/// forwarded to `<cp>/git/<repo>/a/<session ulid>/<op>` with the node's bearer, streaming both
/// ways. The pusher segment comes from the token's session, never from the client.
pub async fn serve_git(req: Request<Incoming>, session: &SessionId, up: &GitUpstream) -> Response<Body> {
    let path = req.uri().path().to_string();
    let Some((repo, op)) = path.strip_prefix("/git/").and_then(|r| r.split_once('/')) else { return crate::local_http::full(StatusCode::NOT_FOUND, "not found") };
    let (Ok(repo), true) = (RepoName::parse(repo.to_string()), GIT_OPS.contains(&op)) else { return crate::local_http::full(StatusCode::NOT_FOUND, "not found") };
    let ulid = &session.as_str()["session:".len()..];
    let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
    let url = format!("{}/{op}{query}", up.remote(&repo, ulid));
    let (parts, body) = req.into_parts();
    let mut out = upstream_client().request(parts.method.clone(), url).bearer_auth(&up.node_token);
    for h in FORWARD_REQ {
        if let Some(v) = parts.headers.get(h) {
            out = out.header(h, v.as_bytes());
        }
    }
    let resp = match out.body(reqwest::Body::wrap_stream(body.into_data_stream())).send().await {
        Ok(r) => r,
        Err(e) => return crate::local_http::full(StatusCode::BAD_GATEWAY, format!("repo remote: {e}\n")),
    };
    let mut builder = Response::builder().status(resp.status().as_u16());
    for h in FORWARD_RES {
        if let Some(v) = resp.headers().get(h) {
            builder = builder.header(h, v.as_bytes());
        }
    }
    let stream = futures::StreamExt::map(resp.bytes_stream(), |c| c.map(hyper::body::Frame::data).map_err(std::io::Error::other));
    builder.body(http_body_util::StreamBody::new(stream).boxed()).unwrap_or_else(|_| crate::local_http::full(StatusCode::BAD_GATEWAY, ""))
}

/// Proxy and CA variables a git process that leaves the machine needs; nothing else of the
/// node's environment reaches it.
const NET_VARS: [&str; 6] = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "SSL_CERT_FILE", "GIT_SSL_CAINFO"];

pub fn net_env() -> Vec<(String, String)> {
    net_env_from(|k| std::env::var(k).ok())
}

/// [`net_env`] from `get`; `NO_PROXY` always names loopback, where the node's bearer goes.
pub fn net_env_from(get: impl Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = NET_VARS.iter().filter_map(|k| get(k).map(|v| (k.to_string(), v))).collect();
    env.extend(["NO_PROXY", "no_proxy"].map(|k| (k.to_string(), crate::connector::proxy::no_proxy_with_loopback(get(k)))));
    env
}

/// `GIT_CONFIG_COUNT` / `KEY_n` / `VALUE_n`: config a git process reads from its environment.
pub fn config_env(pairs: &[(String, String)]) -> Vec<(String, String)> {
    let mut env = vec![("GIT_CONFIG_COUNT".to_string(), pairs.len().to_string())];
    for (i, (k, v)) in pairs.iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{i}"), k.clone()));
        env.push((format!("GIT_CONFIG_VALUE_{i}"), v.clone()));
    }
    env
}

/// The only mirror target a token may go to: a github.com repository over https (the same rule
/// the control plane applies at `PUT /api/repos/:name`).
pub fn github_url(url: &str) -> bool {
    let Some(path) = url.strip_prefix("https://github.com/") else { return false };
    let Some(path) = path.strip_suffix(".git") else { return false };
    let Some((owner, repo)) = path.split_once('/') else { return false };
    let owner_ok = (1..=39).contains(&owner.len()) && owner.as_bytes()[0].is_ascii_alphanumeric() && owner.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    let repo_ok = (1..=100).contains(&repo.len())
        && (repo.as_bytes()[0].is_ascii_alphanumeric() || b"_-".contains(&repo.as_bytes()[0]))
        && repo.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    owner_ok && repo_ok
}

/// Where a mirror push goes and what it may carry.
#[derive(Debug, PartialEq)]
pub enum MirrorTarget {
    /// github.com over https, with the `github/token` as a header scoped to github.com.
    GitHub { url: String },
    /// A local bare repository, only with `--mirror-allow-file`, and never with a token.
    File { url: String },
}

pub fn mirror_target(url: &str, allow_file: bool) -> Result<MirrorTarget, String> {
    if github_url(url) {
        return Ok(MirrorTarget::GitHub { url: url.into() });
    }
    if allow_file && url.starts_with("file:///") && !url.contains("..") {
        return Ok(MirrorTarget::File { url: url.into() });
    }
    Err(format!("mirror url {url} is not a https://github.com/<owner>/<repo>.git repository; refused"))
}

/// The `mirror_push` job (M4 §1.8): fetch trunk from the repo remote, then push `commit` to the
/// GitHub mirror.
pub struct Mirror {
    /// The URL of the deployment the node link is on.
    pub current: Arc<Mutex<String>>,
    pub node_token: String,
    pub db: PathBuf,
    pub allow_file: bool,
}

impl Mirror {
    pub async fn push(&self, repo: &RepoName, url: &str, git_ref: &GitRef, commit: &Sha1) -> Result<(), String> {
        let target = mirror_target(url, self.allow_file)?;
        let cp = lock_recover(&self.current).trim_end_matches('/').to_string();
        let source = format!("{cp}/git/{repo}/a/import");
        let auth = vec![(format!("http.{cp}/.extraHeader"), format!("Authorization: Bearer {}", self.node_token))];
        let work = self.db.parent().unwrap_or(Path::new(".")).join("mirror").join(format!("{repo}.git"));
        let token = match &target {
            MirrorTarget::GitHub { .. } => Some(crate::secrets::github_token(&self.db).ok_or("github/token is not set on this node")?),
            MirrorTarget::File { .. } => None,
        };
        let (source, git_ref, commit) = (source.clone(), git_ref.clone(), commit.clone());
        tokio::task::spawn_blocking(move || push_from(&work, &source, &auth, &target, token.as_deref(), &git_ref, &commit)).await.map_err(|e| e.to_string())?
    }
}

/// Fetches `git_ref` from `source` (with `source_auth` config) into the cache at `work`, checks
/// `commit` arrived, and pushes it to `target` as `git_ref`. Redirects are refused.
pub fn push_from(work: &Path, source: &str, source_auth: &[(String, String)], target: &MirrorTarget, token: Option<&str>, git_ref: &GitRef, commit: &Sha1) -> Result<(), String> {
    let git = Git::new();
    if !work.join("HEAD").exists() {
        std::fs::create_dir_all(work).map_err(|e| e.to_string())?;
        git.run(work, &["init", "-q", "--bare"])?;
    }
    let net = net_env();
    let with = |cfg: &[(String, String)]| -> Vec<(String, String)> { net.iter().cloned().chain(config_env(cfg)).collect() };
    let fetch_env = with(source_auth);
    let fetch_env: Vec<(&str, &str)> = fetch_env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    git.run_env(work, &["-c", "http.followRedirects=false", "fetch", "-q", source, &format!("+{git_ref}:refs/mirror/trunk")], &fetch_env)?;
    git.run(work, &["cat-file", "-e", &format!("{commit}^{{commit}}")]).map_err(|_| format!("commit {commit} is not on {git_ref} of the repo remote"))?;
    let (url, cfg) = match target {
        MirrorTarget::GitHub { url } => {
            let token = token.ok_or("no github token")?;
            let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
            (url.clone(), vec![("http.https://github.com/.extraHeader".to_string(), format!("Authorization: Basic {basic}"))])
        }
        MirrorTarget::File { url } => (url.clone(), vec![]),
    };
    let push_env = with(&cfg);
    let push_env: Vec<(&str, &str)> = push_env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    git.run_env(work, &["-c", "http.followRedirects=false", "push", "-q", &url, &format!("{commit}:{git_ref}")], &push_env)?;
    Ok(())
}
