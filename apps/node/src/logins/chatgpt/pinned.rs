//! `PinnedClient` (§1.7 Pinned endpoints): the only way the broker reaches OpenAI.

use std::time::Duration;

use reqwest::redirect::Policy;
use reqwest::{StatusCode, Url};
use serde_json::Value;

/// Something went wrong before an answer could be trusted: the broker fails closed.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Unpinned {
    /// Off the pinned hosts, a redirect, or a status or body that cannot be trusted.
    Refused,
    /// A connect or TLS error, raised before any byte of the request was written.
    NotSent,
    /// Any other transport error: the request may have reached OpenAI.
    Unknown,
}

impl From<reqwest::Error> for Unpinned {
    fn from(e: reqwest::Error) -> Self {
        if e.is_connect() { Unpinned::NotSent } else { Unpinned::Unknown }
    }
}

/// The token client's whole-request timeout, which also bounds how long a sign-out waits on a
/// running refresh.
pub(super) const TOKEN_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) struct Endpoints {
    pub authorize: Url,
    pub token: Url,
    pub revocation: Url,
    pub jwks: Url,
}

#[allow(dead_code, reason = "B1c2: send uses the API client")]
pub(super) struct PinnedClient {
    http: reqwest::Client,
    /// No idle pool, so every token request opens a fresh connection.
    token: reqwest::Client,
    /// The plan API's: no whole-request timeout, since a Responses stream may run long.
    api: reqwest::Client,
    issuer: Url,
    api_base: Url,
    hosts: [url::Origin; 2],
}

impl PinnedClient {
    /// `fake` is `ALETHIO_TEST_OPENAI`'s base, which replaces both OpenAI bases and the pinned
    /// hosts; only then may the scheme be http.
    pub fn new(issuer: &str, api: &str, fake: Option<&str>) -> Self {
        let (issuer, api) = match fake {
            Some(base) => (base, base),
            None => (issuer, api),
        };
        let issuer = Url::parse(issuer.trim_end_matches('/')).expect("the pinned issuer is a URL");
        let api = Url::parse(api).expect("the pinned API base is a URL");
        let build = |pool: bool, timeout: Option<Duration>| {
            let mut b = reqwest::Client::builder().no_proxy().redirect(Policy::none()).https_only(fake.is_none()).connect_timeout(Duration::from_secs(20));
            if let Some(t) = timeout {
                b = b.timeout(t);
            }
            if !pool {
                b = b.pool_max_idle_per_host(0);
            }
            b.build().expect("the pinned client builds")
        };
        Self {
            http: build(true, Some(TOKEN_TIMEOUT)),
            token: build(false, Some(TOKEN_TIMEOUT)),
            api: build(true, None),
            hosts: [issuer.origin(), api.origin()],
            api_base: api,
            issuer,
        }
    }

    pub fn issuer(&self) -> &str {
        self.issuer.as_str().trim_end_matches('/')
    }

    fn pinned(&self, url: &Url) -> Result<(), Unpinned> {
        if self.hosts.contains(&url.origin()) { Ok(()) } else { Err(Unpinned::Refused) }
    }

    async fn get_json(&self, url: Url) -> Result<Value, Unpinned> {
        self.pinned(&url)?;
        let res = self.http.get(url).send().await?;
        if res.status() != StatusCode::OK {
            return Err(Unpinned::Refused);
        }
        res.json().await.map_err(|_| Unpinned::Refused)
    }

    /// The OpenID configuration's endpoints.
    pub async fn endpoints(&self) -> Result<Endpoints, Unpinned> {
        let doc = self.get_json(Url::parse(&format!("{}/.well-known/openid-configuration", self.issuer())).map_err(|_| Unpinned::Refused)?).await?;
        self.endpoints_in(&doc)
    }

    /// G1's amendment to §1.7: the authorize and JWKS endpoints may be on either pinned host;
    /// the token and revocation endpoints, which see the refresh token, only on the issuer's.
    fn endpoints_in(&self, doc: &Value) -> Result<Endpoints, Unpinned> {
        let issuer = [self.issuer.origin()];
        let at = |key: &str, hosts: &[url::Origin]| {
            let url = doc[key].as_str().and_then(|s| Url::parse(s).ok()).ok_or(Unpinned::Refused)?;
            if hosts.contains(&url.origin()) { Ok(url) } else { Err(Unpinned::Refused) }
        };
        Ok(Endpoints {
            authorize: at("authorization_endpoint", &self.hosts)?,
            token: at("token_endpoint", &issuer)?,
            revocation: at("revocation_endpoint", &issuer)?,
            jwks: at("jwks_uri", &self.hosts)?,
        })
    }

    pub async fn jwks(&self, e: &Endpoints) -> Result<Value, Unpinned> {
        self.get_json(e.jwks.clone()).await
    }

    /// A form POST on the token client. The status and body come back whatever the status; a
    /// body that is not JSON reads as `Null`.
    pub async fn post_form(&self, url: &Url, form: &[(&str, &str)]) -> Result<(StatusCode, Value), Unpinned> {
        self.pinned(url)?;
        let body = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(form).finish();
        let res = self.token.post(url.clone()).header(http::header::CONTENT_TYPE, "application/x-www-form-urlencoded").body(body).send().await?;
        let status = res.status();
        let bytes = res.bytes().await.map_err(|_| Unpinned::Unknown)?;
        Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }

    /// One plan API request on `path` under the API base, with the bearer and the headers the
    /// plan route let through. A 3xx comes back as it is, and its `Location` gets no request.
    #[allow(dead_code, reason = "B1c2: send calls it")]
    pub async fn api(&self, req: ApiRequest<'_>) -> Result<reqwest::Response, Unpinned> {
        let url = self.api_base.join(req.path).map_err(|_| Unpinned::Refused)?;
        self.pinned(&url)?;
        let mut out = self.api.request(req.method, url).headers(req.headers).header(http::header::AUTHORIZATION, req.bearer);
        if let Some(body) = req.body {
            out = out.body(body);
        }
        if let Some(t) = req.timeout {
            out = out.timeout(t);
        }
        Ok(out.send().await?)
    }
}

#[allow(dead_code, reason = "B1c2: send builds it")]
pub(super) struct ApiRequest<'a> {
    pub method: reqwest::Method,
    pub path: &'a str,
    pub bearer: http::HeaderValue,
    pub headers: http::HeaderMap,
    pub body: Option<bytes::Bytes>,
    pub timeout: Option<Duration>,
}

#[cfg(test)]
mod signin {
    use super::*;
    use serde_json::json;

    /// With the fake both pinned hosts are one origin, so the issuer-host half of this item runs
    /// here against OpenAI's two real hosts; the broker test covers a third host on the fake.
    #[test]
    fn an_endpoint_off_the_two_pinned_hosts_or_a_token_or_revocation_endpoint_off_the_issuers_host_fails_closed() {
        let client = PinnedClient::new("https://auth.openai.com", "https://api.openai.com", None);
        let (auth, api, other) = ("https://auth.openai.com", "https://api.openai.com", "https://auth.openai.com.example");
        let ok = |a: &str, t: &str, r: &str, j: &str| {
            let doc = json!({"authorization_endpoint": format!("{a}/a"), "token_endpoint": format!("{t}/t"), "revocation_endpoint": format!("{r}/r"), "jwks_uri": format!("{j}/j")});
            client.endpoints_in(&doc).is_ok()
        };
        assert!(ok(auth, auth, auth, auth));
        assert!(ok(api, auth, auth, api), "authorize and JWKS on the API host");
        assert!(!ok(auth, api, auth, auth), "a token endpoint off the issuer's host");
        assert!(!ok(auth, auth, api, auth), "a revocation endpoint off the issuer's host");
        for (a, t, r, j) in [(other, auth, auth, auth), (auth, other, auth, auth), (auth, auth, other, auth), (auth, auth, auth, other)] {
            assert!(!ok(a, t, r, j), "{a} {t} {r} {j}");
        }
        assert!(!ok("http://auth.openai.com", auth, auth, auth), "another scheme is another origin");
    }
}
