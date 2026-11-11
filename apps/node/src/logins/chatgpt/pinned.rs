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

    /// The OpenID configuration, with each endpoint on the issuer's own origin.
    pub async fn endpoints(&self) -> Result<Endpoints, Unpinned> {
        let doc = self.get_json(Url::parse(&format!("{}/.well-known/openid-configuration", self.issuer())).map_err(|_| Unpinned)?).await?;
        let at = |key: &str| {
            let url = doc[key].as_str().and_then(|s| Url::parse(s).ok()).ok_or(Unpinned)?;
            if url.origin() == self.issuer.origin() { Ok(url) } else { Err(Unpinned) }
        };
        Ok(Endpoints { authorize: at("authorization_endpoint")?, token: at("token_endpoint")?, revocation: at("revocation_endpoint")?, jwks: at("jwks_uri")? })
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
