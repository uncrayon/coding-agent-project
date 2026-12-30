//! The shell's own calls to the control plane it runs: verify, claim and revoke a credential.
//! Every client here is built with `.no_proxy()`: the shell's environment has `HTTP_PROXY` for
//! the SDK fetch, and a loopback request through it would carry the credential to the proxy.

use std::time::Duration;

use alethio_protocol::{DeviceId, MeResponse, PairKind};

use crate::scheme::Target;
use crate::secret_store::Credential;

pub const COOKIE: &str = "alethio_device";

pub fn blocking() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_secs(10)).redirect(reqwest::redirect::Policy::none()).build().expect("a loopback HTTP client")
}

/// The scheme handler's client: 30 s, no redirects, no proxy.
pub fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(30)).redirect(reqwest::redirect::Policy::none()).build().expect("a loopback HTTP client")
}

pub fn cookie(c: &Credential) -> String {
    format!("{COOKIE}={}", c.expose())
}

#[derive(Debug)]
pub enum Me {
    Live(MeResponse),
    Unauthorized,
    Unreachable(String),
}

/// `GET /api/me` with `c` as the cookie.
pub fn me(http: &reqwest::blocking::Client, t: &Target, c: &Credential) -> Me {
    let r = http.get(t.url("/api/me")).header("origin", &t.origin).header("cookie", cookie(c)).header("accept", "application/json").send();
    match r {
        Ok(r) if r.status() == 200 => match r.bytes().map_err(|e| e.to_string()).and_then(|b| serde_json::from_slice::<MeResponse>(&b).map_err(|e| e.to_string())) {
            Ok(me) => Me::Live(me),
            Err(e) => Me::Unreachable(format!("GET /api/me answered a body that is not a MeResponse: {e}")),
        },
        Ok(r) if r.status() == 401 => Me::Unauthorized,
        Ok(r) => Me::Unreachable(format!("GET /api/me answered {}", r.status())),
        Err(e) => Me::Unreachable(e.without_url().to_string()),
    }
}

#[derive(Debug)]
pub enum Claim {
    Claimed { device: DeviceId, cookie: Credential },
    /// 401: wrong, used, expired, or a kind whose bootstrap is dead.
    Refused,
    RateLimited,
    Failed(String),
}

/// `POST /api/pair/claim`; the cookie comes back in `Set-Cookie`, read here and never by WebKit.
pub fn claim(http: &reqwest::blocking::Client, t: &Target, code: &str, kind: PairKind, name: &str) -> Claim {
    let body = serde_json::json!({ "code": code, "kind": kind, "name": name });
    let r = match http.post(t.url("/api/pair/claim")).header("origin", &t.origin).header("content-type", "application/json").body(body.to_string()).send() {
        Ok(r) => r,
        Err(e) => return Claim::Failed(e.without_url().to_string()),
    };
    match r.status().as_u16() {
        200 => {
            let value = r.headers().get_all("set-cookie").iter().filter_map(|v| v.to_str().ok()).find_map(|v| v.strip_prefix(&format!("{COOKIE}=")).map(|v| v.split(';').next().unwrap_or("").to_string()));
            #[derive(serde::Deserialize)]
            struct Body {
                device: DeviceId,
            }
            match (value.filter(|v| !v.is_empty()), r.json::<Body>()) {
                (Some(v), Ok(b)) => Claim::Claimed { device: b.device, cookie: Credential::new(v) },
                _ => Claim::Failed("the claim answered 200 without a cookie or a device".into()),
            }
        }
        401 => Claim::Refused,
        429 => Claim::RateLimited,
        s => Claim::Failed(format!("the claim answered {s}")),
    }
}

/// `POST /api/me/revoke`: the credential is dead on the server, not only forgotten.
pub fn revoke(http: &reqwest::blocking::Client, t: &Target, c: &Credential) -> Result<(), String> {
    let r = http.post(t.url("/api/me/revoke")).header("origin", &t.origin).header("cookie", cookie(c)).send().map_err(|e| e.without_url().to_string())?;
    match r.status().as_u16() {
        204 | 200 | 401 => Ok(()),
        s => Err(format!("revoke answered {s}")),
    }
}

/// `DELETE /api/nodes/<ulid>`: the machine's token is refused from then on. 404 is a machine
/// that is already gone.
pub fn remove_node(http: &reqwest::blocking::Client, t: &Target, c: &Credential, node: &str) -> Result<(), String> {
    let ulid = node.strip_prefix("node:").unwrap_or(node);
    let r = http.delete(t.url(&format!("/api/nodes/{ulid}"))).header("origin", &t.origin).header("cookie", cookie(c)).send().map_err(|e| e.without_url().to_string())?;
    match r.status().as_u16() {
        204 | 404 => Ok(()),
        s => Err(format!("removing the machine answered {s}")),
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    /// Counts connections; answers each request with 401 and records what it was sent.
    fn listener(seen: Arc<std::sync::Mutex<Vec<String>>>) -> (std::net::SocketAddr, Arc<AtomicUsize>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let h = hits.clone();
        std::thread::spawn(move || {
            for mut s in l.incoming().flatten() {
                h.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                seen.lock().unwrap().push(String::from_utf8_lossy(&buf[..n]).into_owned());
                let _ = s.write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
            }
        });
        (addr, hits)
    }

    #[test]
    fn removing_a_machine_sends_the_cookie_and_the_origin_and_takes_404_as_removed() {
        for (status, removed) in [(204, true), (404, true), (403, false), (409, false), (500, false)] {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            let t = Target::loopback(l.local_addr().unwrap());
            let served = std::thread::spawn(move || {
                let (mut s, _) = l.accept().unwrap();
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap();
                let _ = write!(s, "HTTP/1.1 {status} X\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase()
            });
            let got = remove_node(&blocking(), &t, &Credential::new("c1".into()), "node:01JCF00000000000000000000A");
            assert_eq!(got.is_ok(), removed, "{status}: {got:?}");
            let sent = served.join().unwrap();
            assert!(sent.starts_with("delete /api/nodes/01jcf00000000000000000000a "), "{sent}");
            assert!(sent.contains("\r\ncookie: alethio_device=c1\r\n") && sent.contains(&format!("\r\norigin: {}\r\n", t.origin.to_str().unwrap())), "{sent}");
        }
    }

    #[test]
    fn the_client_ignores_proxy_variables() {
        let trapped = Arc::new(std::sync::Mutex::new(vec![]));
        let served = Arc::new(std::sync::Mutex::new(vec![]));
        let (trap, trap_hits) = listener(trapped.clone());
        let (cp, cp_hits) = listener(served.clone());
        // SAFETY: no other test in this binary reads the proxy variables or builds an HTTP client.
        unsafe {
            for k in ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "HTTPS_PROXY"] {
                std::env::set_var(k, format!("http://{trap}"));
            }
            std::env::remove_var("NO_PROXY");
            std::env::remove_var("no_proxy");
        }
        let cred = Credential::new("cookie-that-must-not-reach-a-proxy".into());
        let t = Target::loopback(cp);
        assert!(matches!(me(&blocking(), &t, &cred), Me::Unauthorized));
        let async_status = tauri::async_runtime::block_on(async { client().get(t.url("/api/me")).header("cookie", cookie(&cred)).send().await.map(|r| r.status().as_u16()) });
        assert_eq!(async_status.unwrap(), 401);
        assert_eq!(trap_hits.load(Ordering::SeqCst), 0, "a proxy saw {:?}", trapped.lock().unwrap());
        assert_eq!(cp_hits.load(Ordering::SeqCst), 2);
        assert!(served.lock().unwrap().iter().all(|r| r.contains("alethio_device=cookie-that-must-not-reach-a-proxy") && r.starts_with("GET /api/me ")));
    }
}
