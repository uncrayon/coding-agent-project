//! The node link through an HTTP `CONNECT` proxy and `NO_PROXY` (M4 §1.12), and the `mirror_push`
//! job's target check (M4 §1.8).

mod common;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alethio_node::connector::proxy::{self, Env};
use alethio_node::connector::{self, JobHandler, Link, Opts};
use alethio_node::gitproxy::{MirrorTarget, mirror_target, push_from};
use alethio_node::outbox::Store;
use alethio_node::workspace::Git;
use alethio_protocol::*;
use common::{FakeCp, temp_dir};
use futures::FutureExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// A CONNECT-only proxy that records each target and splices the tunnel.
async fn connect_proxy() -> (String, Arc<Mutex<Vec<String>>>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let s2 = seen.clone();
    tokio::spawn(async move {
        loop {
            let (mut client, _) = l.accept().await.unwrap();
            let seen = s2.clone();
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut b = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") {
                    if client.read(&mut b).await.unwrap_or(0) == 0 {
                        return;
                    }
                    head.push(b[0]);
                }
                let line = String::from_utf8_lossy(&head).lines().next().unwrap_or("").to_string();
                let mut parts = line.split_whitespace();
                let (Some("CONNECT"), Some(target)) = (parts.next(), parts.next()) else {
                    let _ = client.write_all(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n").await;
                    return;
                };
                seen.lock().unwrap().push(target.to_string());
                // Every name the test gives the control plane is the fake one on loopback.
                let port = target.rsplit_once(':').map_or("", |(_, p)| p);
                let Ok(mut upstream) = TcpStream::connect(format!("127.0.0.1:{port}")).await else { return };
                client.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
            });
        }
    });
    (url, seen)
}

fn env(pairs: &[(&str, &str)]) -> Env {
    let map: Vec<(String, String)> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    Arc::new(move |k: &str| map.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()))
}

async fn link_through(cp: &FakeCp, cp_url: String, e: Env) -> tokio::task::JoinHandle<connector::Stop> {
    let dir = temp_dir("proxy");
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), NodeId::parse(cp.node.clone()).unwrap()).unwrap());
    let link = Link {
        coord: None,
        cp_url,
        token: cp.token.clone(),
        name: "n".into(),
        version: "0".into(),
        capabilities: NodeCapabilities { os: "linux-x86_64".into(), harnesses: vec![], gateway: GatewayInfo { models: vec![] }, workspaces: None, features: None, max_live_sessions: None },
        ping_every: Duration::from_millis(200),
    };
    let jobs: JobHandler = Arc::new(|_, _, _| async { JobResult::Ok }.boxed());
    let mut opts = Opts::new(None);
    opts.env = e;
    tokio::spawn(connector::run_with(store, link, jobs, opts))
}

async fn hello(cp: &FakeCp) {
    let t = Instant::now();
    while cp.log.lock().unwrap().hellos == 0 {
        assert!(t.elapsed() < Duration::from_secs(10), "no hello");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn ws_through_a_local_connect_proxy() {
    let cp = FakeCp::start("tok-proxy").await;
    let (proxy, seen) = connect_proxy().await;
    let remote = format!("http://cp.example:{}", cp.addr.port());
    let task = link_through(&cp, remote, env(&[("HTTP_PROXY", &proxy)])).await;
    hello(&cp).await;
    task.abort();
    assert_eq!(*seen.lock().unwrap(), vec![format!("cp.example:{}", cp.addr.port())], "the link went through CONNECT");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_loopback_control_plane_never_goes_through_the_proxy_whatever_no_proxy_says() {
    let cp = FakeCp::start("tok-loopback").await;
    let (proxy, seen) = connect_proxy().await;
    let task = link_through(&cp, cp.url(), env(&[("HTTP_PROXY", &proxy), ("HTTPS_PROXY", &proxy), ("NO_PROXY", "")])).await;
    hello(&cp).await;
    task.abort();
    assert_eq!(*seen.lock().unwrap(), Vec::<String>::new(), "the node's bearer never reaches the proxy");
}

/// A plain HTTP listener that answers every request with `body` and records its request line.
async fn answering(body: &'static str) -> (u16, Arc<Mutex<Vec<String>>>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let s2 = seen.clone();
    tokio::spawn(async move {
        loop {
            let (mut c, _) = l.accept().await.unwrap();
            let seen = s2.clone();
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut b = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") {
                    if c.read(&mut b).await.unwrap_or(0) == 0 {
                        return;
                    }
                    head.push(b[0]);
                }
                seen.lock().unwrap().push(String::from_utf8_lossy(&head).lines().next().unwrap_or("").to_string());
                let _ = c.write_all(format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
            });
        }
    });
    (port, seen)
}

#[tokio::test(flavor = "multi_thread")]
async fn the_nodes_http_clients_go_direct_to_loopback_and_through_the_proxy_elsewhere() {
    let (direct, direct_seen) = answering("direct").await;
    let (proxy, proxy_seen) = answering("proxy").await;
    let p = format!("http://127.0.0.1:{proxy}");
    let client = proxy::http_client(env(&[("HTTP_PROXY", &p), ("HTTPS_PROXY", &p), ("NO_PROXY", "")])).build().unwrap();
    for host in ["127.0.0.1", "localhost", "[::ffff:127.0.0.1]"] {
        let body = client.get(format!("http://{host}:{direct}/git/x")).send().await.unwrap().text().await.unwrap();
        assert_eq!(body, "direct", "{host}");
    }
    let body = client.get(format!("http://cp.example:{direct}/git/x")).send().await.unwrap().text().await.unwrap();
    assert_eq!(body, "proxy");
    assert_eq!(*proxy_seen.lock().unwrap(), vec![format!("GET http://cp.example:{direct}/git/x HTTP/1.1")]);
    assert_eq!(direct_seen.lock().unwrap().len(), 3);
}

#[test]
fn a_node_side_git_process_is_told_loopback_is_direct() {
    let e = |pairs: &'static [(&'static str, &'static str)]| move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string());
    let got = alethio_node::gitproxy::net_env_from(e(&[("HTTP_PROXY", "http://proxy.example:3128"), ("SSL_CERT_FILE", "/ca.pem"), ("PATH", "/bin")]));
    let want: Vec<(String, String)> = [("HTTP_PROXY", "http://proxy.example:3128"), ("SSL_CERT_FILE", "/ca.pem"), ("NO_PROXY", "127.0.0.1,localhost"), ("no_proxy", "127.0.0.1,localhost")].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    assert_eq!(got, want);
    let got = alethio_node::gitproxy::net_env_from(e(&[("NO_PROXY", "corp"), ("no_proxy", "")]));
    assert_eq!(got, vec![("NO_PROXY".to_string(), "corp,127.0.0.1,localhost".to_string()), ("no_proxy".to_string(), "127.0.0.1,localhost".to_string())]);
}

#[test]
fn loopback_is_direct_in_every_spelling() {
    let e = env(&[("HTTP_PROXY", "http://proxy.example:3128"), ("HTTPS_PROXY", "http://proxy.example:3128"), ("NO_PROXY", "")]);
    for direct in ["ws://127.0.0.1:8820/node/connect", "wss://127.9.9.9/x", "ws://127.1:9/x", "ws://localhost:9/x", "wss://LOCALHOST./x", "ws://cp.localhost:9/x", "ws://[::1]:9/x", "wss://[0:0:0:0:0:0:0:1]/x", "ws://[::ffff:127.0.0.1]:9/x", "http://127.0.0.1:9/git", "https://[::ffff:7f00:2]/x"] {
        assert_eq!(proxy::proxy_for(&e, direct), None, "{direct}");
    }
    for proxied in ["ws://128.0.0.1:9/x", "ws://localhost.example:9/x", "wss://[::2]/x", "ws://[::ffff:10.0.0.1]:9/x", "http://10.0.0.1:9/git"] {
        assert_eq!(proxy::proxy_for(&e, proxied).as_deref(), Some("http://proxy.example:3128"), "{proxied}");
    }
}

#[test]
fn proxy_choice_follows_the_scheme_and_no_proxy() {
    let e = env(&[("HTTPS_PROXY", "http://127.0.0.1:3128"), ("NO_PROXY", ".internal,10.0.0.0/8,exact.host")]);
    assert_eq!(proxy::proxy_for(&e, "wss://alethio-dev.example.workers.dev/node/connect").as_deref(), Some("http://127.0.0.1:3128"));
    assert_eq!(proxy::proxy_for(&e, "ws://172.17.0.1:8820/node/connect"), None, "ws:// uses HTTP_PROXY, which is unset");
    for direct in ["wss://a.internal/x", "wss://10.1.2.3/x", "wss://exact.host/x"] {
        assert_eq!(proxy::proxy_for(&e, direct), None, "{direct}");
    }
    assert!(proxy::proxy_for(&e, "wss://notexact.host.example/x").is_some());
    assert_eq!(proxy::host_port("wss://[::1]:9/x"), Some(("wss".into(), "::1".into(), 9)));
}

fn sha1(s: &str) -> Sha1 {
    Sha1::parse(s.to_string()).unwrap()
}

#[test]
fn mirror_push_pushes_the_commit_to_a_local_bare_repo_with_mirror_allow_file_and_sends_no_token_header() {
    let dir = temp_dir("mirror");
    let git = Git::new();
    let src = dir.join("src");
    std::fs::create_dir_all(&src).unwrap();
    git.run(&src, &["init", "-q", "-b", "main"]).unwrap();
    std::fs::write(src.join("a.txt"), "a\n").unwrap();
    git.run(&src, &["add", "-A"]).unwrap();
    git.run(&src, &["commit", "-q", "--no-verify", "-m", "one"]).unwrap();
    let commit = git.run(&src, &["rev-parse", "HEAD"]).unwrap();
    let mirror = dir.join("mirror.git");
    std::fs::create_dir_all(&mirror).unwrap();
    git.run(&mirror, &["init", "-q", "--bare"]).unwrap();
    let url = format!("file://{}", mirror.display());
    assert!(mirror_target(&url, false).is_err(), "file:// needs --mirror-allow-file");
    let target = mirror_target(&url, true).unwrap();
    assert_eq!(target, MirrorTarget::File { url: url.clone() });
    let main = GitRef::parse("refs/heads/main").unwrap();
    push_from(&dir.join("cache.git"), &format!("file://{}", src.display()), &[], &target, Some("ghp_must_not_be_sent"), &main, &sha1(&commit)).unwrap();
    assert_eq!(git.run(&mirror, &["rev-parse", "refs/heads/main"]).unwrap(), commit, "the mirror has the commit");
    let cfg = std::fs::read_to_string(dir.join("cache.git/config")).unwrap();
    assert!(!cfg.contains("ghp_") && !cfg.to_lowercase().contains("extraheader"), "no token in the cache's config: {cfg}");
}

#[tokio::test(flavor = "multi_thread")]
async fn mirror_push_to_a_non_github_com_https_url_is_refused_before_any_connection() {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let accepted = Arc::new(Mutex::new(0));
    let a2 = accepted.clone();
    tokio::spawn(async move {
        while l.accept().await.is_ok() {
            *a2.lock().unwrap() += 1;
        }
    });
    let dir = temp_dir("mirror-refused");
    let m = alethio_node::gitproxy::Mirror { current: Arc::new(Mutex::new(format!("http://127.0.0.1:{port}"))), node_token: "node-tok".into(), db: dir.join("node.sqlite"), allow_file: true };
    let repo = RepoName::parse("app").unwrap();
    let main = GitRef::parse("refs/heads/main").unwrap();
    let commit = sha1(&"a".repeat(40));
    for url in [format!("https://127.0.0.1:{port}/owner/repo.git"), "https://gitlab.com/owner/repo.git".into(), "https://github.com.evil.example/o/r.git".into(), "http://github.com/o/r.git".into(), "https://github.com/o/r.git/../x.git".into()] {
        let err = m.push(&repo, &url, &main, &commit).await.unwrap_err();
        assert!(err.contains("is not a https://github.com/<owner>/<repo>.git repository"), "{url}: {err}");
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(*accepted.lock().unwrap(), 0, "nothing was contacted, the repo remote included");
    assert!(mirror_target("https://github.com/acme/app.git", false).is_ok());
}
