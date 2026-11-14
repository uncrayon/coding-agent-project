//! The webview's only way to the control plane (docs/M5.1-PLAN.md §1.5): the `cp://` scheme
//! handler inside the shell, which adds the held credential and sends it only to the listener the
//! shell holds. `forward` and `reply` are pure, so every rule is a unit test; `main.rs` runs them.

use crate::credential::Held;

pub const SCHEME: &str = "cp";
/// The main window's URL.
pub const MAIN_URL: &str = "cp://localhost/";
/// The one CSP, also sent by the control plane on the PWA's assets.
pub const CSP: &str = include_str!("../../../web/csp.txt");
pub const FORWARD_HEADERS: &[&str] = &["accept", "content-type", "if-none-match"];
pub const REPLY_HEADERS: &[&str] = &["cache-control", "content-type", "etag", "retry-after"];
/// The control plane's non-asset prefixes (`NOT_ASSETS` in `apps/control-plane/src/index.ts`).
const NOT_ASSETS: &[&str] = &["/api/", "/node/", "/git/", "/repl/", "/a2a/"];
/// API routes a device credential must never reach through the webview: the shell claims codes
/// itself, and a login link would hand the webview a phone cookie.
const NOT_FORWARDED: &[&str] = &["/api/pair/claim", "/api/login"];

/// Where requests go and the `Origin` they carry. M5.1 builds it from the held listener only.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub base: url::Url,
    pub origin: http::HeaderValue,
}

impl Target {
    /// `http://<addr>/` with the matching origin, the loopback entry of workerd's `ALETHIO_ORIGINS`.
    pub fn loopback(addr: std::net::SocketAddr) -> Self {
        let origin = format!("http://{addr}");
        Target { base: url::Url::parse(&format!("{origin}/")).expect("a socket address makes a URL"), origin: http::HeaderValue::from_str(&origin).expect("a socket address is a header value") }
    }

    pub fn url(&self, path: &str) -> url::Url {
        self.base.join(path.trim_start_matches('/')).expect("a path joins the base")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// 403: a webview other than `main`.
    NotMain,
    /// 404: a path the handler does not forward.
    Path,
    /// 404: a method the path does not take.
    Method,
}

impl Refusal {
    pub fn status(self) -> http::StatusCode {
        match self {
            Refusal::NotMain => http::StatusCode::FORBIDDEN,
            Refusal::Path | Refusal::Method => http::StatusCode::NOT_FOUND,
        }
    }

    /// The reply the webview gets, with the shell's headers.
    pub fn reply(self) -> http::Response<Vec<u8>> {
        let error = if self == Refusal::NotMain { "forbidden" } else { "not_found" };
        let mut h = http::HeaderMap::new();
        h.insert(http::header::CONTENT_TYPE, http::HeaderValue::from_static("application/json"));
        reply(self.status(), &h, format!("{{\"error\":\"{error}\"}}").into_bytes())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Upstream {
    pub method: http::Method,
    pub url: url::Url,
    pub headers: Vec<(http::HeaderName, http::HeaderValue)>,
    pub body: Vec<u8>,
}

pub fn forward(label: &str, req: &http::Request<Vec<u8>>, held: &Held, to: &Target) -> Result<Upstream, Refusal> {
    if label != "main" {
        return Err(Refusal::NotMain);
    }
    let path_and_query = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
    // Rules apply to the path upstream will see, after dot segments are resolved.
    let url = to.base.join(path_and_query.trim_start_matches('/')).map_err(|_| Refusal::Path)?;
    if url.origin() != to.base.origin() {
        return Err(Refusal::Path);
    }
    let path = url.path();
    let method = req.method();
    if path.starts_with("/api/") {
        if NOT_FORWARDED.iter().any(|p| path == *p || path.starts_with(&format!("{p}/"))) {
            return Err(Refusal::Path);
        }
        if ![http::Method::GET, http::Method::POST, http::Method::PUT, http::Method::DELETE].contains(method) {
            return Err(Refusal::Method);
        }
    } else if NOT_ASSETS.iter().any(|p| path.starts_with(p)) {
        return Err(Refusal::Path);
    } else if method != http::Method::GET {
        return Err(Refusal::Method);
    }
    let mut headers: Vec<(http::HeaderName, http::HeaderValue)> =
        FORWARD_HEADERS.iter().filter_map(|n| req.headers().get(*n).map(|v| (http::HeaderName::from_static(n), v.clone()))).collect();
    headers.push((http::header::ORIGIN, to.origin.clone()));
    if let Some(c) = held.credential()
        && let Ok(v) = http::HeaderValue::from_str(&crate::cp::cookie(c))
    {
        headers.push((http::header::COOKIE, v));
    }
    Ok(Upstream { method: method.clone(), url, headers, body: req.body().clone() })
}

pub fn reply(status: http::StatusCode, upstream: &http::HeaderMap, body: Vec<u8>) -> http::Response<Vec<u8>> {
    let mut r = http::Response::new(body);
    *r.status_mut() = status;
    let h = r.headers_mut();
    for n in REPLY_HEADERS {
        for v in upstream.get_all(*n) {
            h.append(http::HeaderName::from_static(n), v.clone());
        }
    }
    h.insert(http::header::CONTENT_SECURITY_POLICY, http::HeaderValue::from_str(CSP.trim()).expect("csp.txt is one header value"));
    h.insert(http::header::X_CONTENT_TYPE_OPTIONS, http::HeaderValue::from_static("nosniff"));
    h.insert(http::header::REFERRER_POLICY, http::HeaderValue::from_static("no-referrer"));
    r
}

/// Scheme `cp`, host `localhost`; everything else refused, new windows refused.
pub fn navigation_allowed(url: &url::Url) -> bool {
    url.scheme() == SCHEME && url.host_str() == Some("localhost") && url.port().is_none() && url.username().is_empty() && url.password().is_none()
}

pub fn external_allowed(url: &url::Url) -> bool {
    matches!(url.scheme(), "https" | "http") && url.host_str().is_some() && url.username().is_empty() && url.password().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secret_store::Credential;

    #[test]
    fn external_links_open_only_web_urls_without_credentials() {
        for value in ["https://example.com/docs", "http://localhost:8080/"] { assert!(external_allowed(&url::Url::parse(value).unwrap())); }
        for value in ["file:///etc/passwd", "javascript:alert(1)", "cp://localhost/", "https://user:secret@example.com/"] { assert!(!external_allowed(&url::Url::parse(value).unwrap())); }
    }

    fn target() -> Target {
        Target::loopback("127.0.0.1:41234".parse().unwrap())
    }

    fn held() -> Held {
        Held::Desktop(Credential::new("the-held-desktop-cookie".into()))
    }

    fn req(method: &str, uri: &str, headers: &[(&str, &str)]) -> http::Request<Vec<u8>> {
        let mut b = http::Request::builder().method(method).uri(uri);
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        b.body(b"{\"x\":1}".to_vec()).unwrap()
    }

    fn header<'a>(u: &'a Upstream, name: &str) -> Vec<&'a str> {
        u.headers.iter().filter(|(k, _)| k == name).map(|(_, v)| v.to_str().unwrap()).collect()
    }

    #[test]
    fn only_main_is_forwarded() {
        for label in ["setup", "other", "Main", "main ", ""] {
            assert_eq!(forward(label, &req("GET", "cp://localhost/api/me", &[]), &held(), &target()), Err(Refusal::NotMain), "{label:?}");
        }
        assert_eq!(Refusal::NotMain.reply().status(), 403);
        let up = forward("main", &req("GET", "cp://localhost/api/me", &[]), &held(), &target()).unwrap();
        assert_eq!(up.url.as_str(), "http://127.0.0.1:41234/api/me");
    }

    #[test]
    fn the_requests_own_cookie_and_origin_are_replaced() {
        let r = req(
            "POST",
            "cp://localhost/api/sessions?x=1",
            &[("cookie", "alethio_device=from-the-page"), ("origin", "http://evil.example"), ("authorization", "Bearer node-token"), ("x-alethio-listener", "loopback"), ("content-type", "application/json"), ("accept", "application/json"), ("host", "evil")],
        );
        let up = forward("main", &r, &held(), &target()).unwrap();
        assert_eq!(header(&up, "cookie"), ["alethio_device=the-held-desktop-cookie"]);
        assert_eq!(header(&up, "origin"), ["http://127.0.0.1:41234"]);
        assert_eq!(header(&up, "content-type"), ["application/json"]);
        let names: Vec<&str> = up.headers.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(names, ["accept", "content-type", "origin", "cookie"], "every other header is dropped");
        assert_eq!((up.method, up.url.as_str(), up.body.as_slice()), (http::Method::POST, "http://127.0.0.1:41234/api/sessions?x=1", &b"{\"x\":1}"[..]));
        let none = forward("main", &r, &Held::None, &target()).unwrap();
        assert!(header(&none, "cookie").is_empty(), "no credential held: no cookie, not the page's");
    }

    #[test]
    fn pair_claim_and_login_are_not_forwarded() {
        for uri in ["/api/pair/claim", "/api/login", "/api/login/x", "/api/x/../pair/claim", "/api/%2e%2e/api/login", "/x/../api/pair/claim"] {
            for m in ["GET", "POST"] {
                assert_eq!(forward("main", &req(m, &format!("cp://localhost{uri}"), &[]), &held(), &target()), Err(Refusal::Path), "{m} {uri}");
            }
        }
        assert!(forward("main", &req("POST", "cp://localhost/api/pair/codes", &[]), &held(), &target()).is_ok());
    }

    #[test]
    fn methods_and_paths_follow_the_table() {
        for m in ["GET", "POST", "PUT", "DELETE"] {
            assert!(forward("main", &req(m, "cp://localhost/api/registry/items/skill/x", &[]), &held(), &target()).is_ok(), "{m}");
        }
        for m in ["PATCH", "OPTIONS", "HEAD", "CONNECT", "TRACE"] {
            assert_eq!(forward("main", &req(m, "cp://localhost/api/me", &[]), &held(), &target()), Err(Refusal::Method), "{m}");
        }
        assert!(forward("main", &req("GET", "cp://localhost/sessions/x", &[]), &held(), &target()).is_ok(), "an asset path serves the PWA");
        assert_eq!(forward("main", &req("POST", "cp://localhost/index.html", &[]), &held(), &target()), Err(Refusal::Method));
        for p in ["/node/connect", "/git/scratch/info/refs", "/repl/x", "/a2a/x", "/api/../node/connect"] {
            assert_eq!(forward("main", &req("GET", &format!("cp://localhost{p}"), &[]), &held(), &target()), Err(Refusal::Path), "{p}");
        }
        assert_eq!(Refusal::Path.reply().status(), 404);
    }

    #[test]
    fn set_cookie_never_reaches_the_webview() {
        let mut up = http::HeaderMap::new();
        up.append("set-cookie", "alethio_device=new; Path=/; HttpOnly".parse().unwrap());
        up.append("set-cookie", "other=1".parse().unwrap());
        up.insert("content-type", "application/json".parse().unwrap());
        up.insert("etag", "\"1\"".parse().unwrap());
        up.insert("location", "https://example.com/".parse().unwrap());
        up.insert("access-control-allow-origin", "*".parse().unwrap());
        let r = reply(http::StatusCode::OK, &up, b"{}".to_vec());
        assert!(r.headers().get("set-cookie").is_none());
        assert!(r.headers().get("location").is_none() && r.headers().get("access-control-allow-origin").is_none());
        assert_eq!(r.headers()["content-type"], "application/json");
        assert_eq!(r.headers()["etag"], "\"1\"");
        let mut names: Vec<&str> = r.headers().keys().map(|k| k.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["content-security-policy", "content-type", "etag", "referrer-policy", "x-content-type-options"]);
    }

    #[test]
    fn every_reply_carries_the_shells_csp() {
        let mut up = http::HeaderMap::new();
        up.insert("content-security-policy", "default-src *; script-src 'unsafe-inline'".parse().unwrap());
        up.insert("x-content-type-options", "off".parse().unwrap());
        for status in [200, 204, 304, 400, 401, 403, 404, 409, 413, 502] {
            let r = reply(http::StatusCode::from_u16(status).unwrap(), &up, vec![]);
            assert_eq!(r.status(), status);
            assert_eq!(r.headers().get_all("content-security-policy").iter().collect::<Vec<_>>(), [CSP.trim()], "{status}");
            assert_eq!(r.headers()["x-content-type-options"], "nosniff");
            assert_eq!(r.headers()["referrer-policy"], "no-referrer");
        }
        assert!(CSP.contains("script-src 'self'") && CSP.contains("connect-src 'self'") && !CSP.contains("unsafe"));
        for refusal in [Refusal::NotMain, Refusal::Path, Refusal::Method] {
            assert_eq!(refusal.reply().headers()["content-security-policy"], CSP.trim());
        }
    }

    #[test]
    fn navigation_leaves_cp_localhost_never() {
        for ok in ["cp://localhost/", "cp://localhost/sessions/x?y=1#z"] {
            assert!(navigation_allowed(&url::Url::parse(ok).unwrap()), "{ok}");
        }
        for no in [
            "https://example.com/",
            "http://127.0.0.1:41234/",
            "http://localhost/",
            "cp://localhost.evil/",
            "cp://evil/",
            "cp://localhost:8080/",
            "cp://user@localhost/",
            "tauri://localhost/index.html",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,x",
            "about:blank",
        ] {
            assert!(!navigation_allowed(&url::Url::parse(no).unwrap()), "{no}");
        }
    }

    #[test]
    fn the_target_comes_from_the_held_listener() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let t = Target::loopback(l.local_addr().unwrap());
        let port = l.local_addr().unwrap().port();
        assert_eq!(t.base.as_str(), format!("http://127.0.0.1:{port}/"));
        assert_eq!(t.origin, format!("http://127.0.0.1:{port}"));
        let up = forward("main", &req("GET", "cp://localhost/api/me", &[]), &held(), &t).unwrap();
        assert_eq!(up.url.port(), Some(port));
    }
}
