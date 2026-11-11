//! `PinnedClient` (§1.7 Pinned endpoints): the only way the broker reaches OpenAI.

use std::time::Duration;

use reqwest::redirect::Policy;
use reqwest::{StatusCode, Url};
use serde_json::Value;

/// Something went wrong before an answer could be trusted: the broker fails closed.
#[derive(Debug)]
pub(super) struct Unpinned;

pub(super) struct Endpoints {
    pub authorize: Url,
    pub token: Url,
    pub revocation: Url,
    pub jwks: Url,
}

pub(super) struct PinnedClient {
    http: reqwest::Client,
    /// No idle pool, so every token request opens a fresh connection.
    token: reqwest::Client,
    issuer: Url,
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
        let build = |pool: bool| {
            let mut b = reqwest::Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .https_only(fake.is_none())
                .connect_timeout(Duration::from_secs(20))
                .timeout(Duration::from_secs(30));
            if !pool {
                b = b.pool_max_idle_per_host(0);
            }
            b.build().expect("the pinned client builds")
        };
        Self { http: build(true), token: build(false), hosts: [issuer.origin(), api.origin()], issuer }
    }

    pub fn issuer(&self) -> &str {
        self.issuer.as_str().trim_end_matches('/')
    }

    fn pinned(&self, url: &Url) -> Result<(), Unpinned> {
        if self.hosts.contains(&url.origin()) { Ok(()) } else { Err(Unpinned) }
    }

    async fn get_json(&self, url: Url) -> Result<Value, Unpinned> {
        self.pinned(&url)?;
        let res = self.http.get(url).send().await.map_err(|_| Unpinned)?;
        if res.status() != StatusCode::OK {
            return Err(Unpinned);
        }
        res.json().await.map_err(|_| Unpinned)
    }

    /// The OpenID configuration's endpoints.
    pub async fn endpoints(&self) -> Result<Endpoints, Unpinned> {
        let doc = self.get_json(Url::parse(&format!("{}/.well-known/openid-configuration", self.issuer())).map_err(|_| Unpinned)?).await?;
        self.endpoints_in(&doc)
    }

    /// G1's amendment to §1.7: the authorize and JWKS endpoints may be on either pinned host;
    /// the token and revocation endpoints, which see the refresh token, only on the issuer's.
    fn endpoints_in(&self, doc: &Value) -> Result<Endpoints, Unpinned> {
        let issuer = [self.issuer.origin()];
        let at = |key: &str, hosts: &[url::Origin]| {
            let url = doc[key].as_str().and_then(|s| Url::parse(s).ok()).ok_or(Unpinned)?;
            if hosts.contains(&url.origin()) { Ok(url) } else { Err(Unpinned) }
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

    /// A form POST on the token client. The status and body come back whatever the status.
    pub async fn post_form(&self, url: &Url, form: &[(&str, &str)]) -> Result<(StatusCode, Value), Unpinned> {
        self.pinned(url)?;
        let body = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(form).finish();
        let res = self
            .token
            .post(url.clone())
            .header(http::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body)
            .send()
            .await
            .map_err(|_| Unpinned)?;
        let status = res.status();
        let bytes = res.bytes().await.map_err(|_| Unpinned)?;
        Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }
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
