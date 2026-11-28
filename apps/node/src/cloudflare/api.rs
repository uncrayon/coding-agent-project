//! The Cloudflare API calls Alethio makes with the user's token (docs/CLOUDFLARE-COMPUTE.md §2.3):
//! the connect check and the reads setup needs. `Api` is a trait so the sign-in logic is tested
//! with a fake; `Http` is the real one, which sends the token only to `api.cloudflare.com` over
//! HTTPS and follows no redirect.

use std::time::Duration;

use futures::future::BoxFuture;
use serde::Serialize;

pub const BASE: &str = "https://api.cloudflare.com/client/v4";

/// Why a token was refused. `missing` names the permission group the check needed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "why", rename_all = "snake_case")]
pub enum Refusal {
    InvalidToken,
    /// The token is valid but not for this account (or the account id is wrong).
    WrongAccount,
    MissingPermission { missing: String },
    Network { detail: String },
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refusal::InvalidToken => write!(f, "Cloudflare did not accept this token"),
            Refusal::WrongAccount => write!(f, "this token is not for that account"),
            Refusal::MissingPermission { missing } => write!(f, "the token lacks {missing}"),
            Refusal::Network { detail } => write!(f, "could not reach Cloudflare: {detail}"),
        }
    }
}

/// One answer from the API: the HTTP status and the JSON body (`success`, `result`, `errors`).
#[derive(Clone, Debug)]
pub struct Answer {
    pub status: u16,
    pub body: serde_json::Value,
}

impl Answer {
    pub fn ok(&self) -> bool {
        self.status == 200 && self.body["success"].as_bool() == Some(true)
    }
}

pub trait Api: Send + Sync {
    /// `GET {BASE}{path}` with the token as the bearer.
    fn get<'a>(&'a self, token: &'a str, path: &'a str) -> BoxFuture<'a, Result<Answer, String>>;
}

pub struct Http {
    client: reqwest::Client,
    base: String,
}

impl Http {
    pub fn new() -> Self {
        Http::with_base(BASE)
    }

    /// Another base, for a fake server in tests; only `https://api.cloudflare.com` otherwise.
    pub fn with_base(base: &str) -> Self {
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(30)).build().expect("a client");
        Http { client, base: base.trim_end_matches('/').to_string() }
    }
}

impl Default for Http {
    fn default() -> Self {
        Self::new()
    }
}

impl Api for Http {
    fn get<'a>(&'a self, token: &'a str, path: &'a str) -> BoxFuture<'a, Result<Answer, String>> {
        Box::pin(async move {
            let mut auth = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| "the token has characters a header cannot carry".to_string())?;
            auth.set_sensitive(true);
            let r = self.client.get(format!("{}{path}", self.base)).header(reqwest::header::AUTHORIZATION, auth).send().await.map_err(|e| short(&e.to_string()))?;
            let status = r.status().as_u16();
            let body = r.json::<serde_json::Value>().await.unwrap_or(serde_json::Value::Null);
            Ok(Answer { status, body })
        })
    }
}

/// An error's first line, without anything after `?` (a URL's query never carries a secret here,
/// but a short line is all Settings shows).
fn short(s: &str) -> String {
    s.lines().next().unwrap_or_default().split('?').next().unwrap_or_default().chars().take(120).collect()
}

/// What a connect check found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Checked {
    pub account_name: String,
    pub workers_subdomain: Option<String>,
}

/// The connect check (§2.3): the token is active for `account`, and it can read the account, the
/// Workers scripts and the container applications. A token failing any of these is not stored.
pub async fn check(api: &dyn Api, account: &str, token: &str) -> Result<Checked, Refusal> {
    let net = |e: String| Refusal::Network { detail: e };
    let verify = api.get(token, &format!("/accounts/{account}/tokens/verify")).await.map_err(net)?;
    match verify.status {
        200 if verify.ok() && verify.body["result"]["status"] == "active" => {}
        200 => return Err(Refusal::InvalidToken),
        401 => return Err(Refusal::InvalidToken),
        403 | 404 => return Err(Refusal::WrongAccount),
        s => return Err(Refusal::Network { detail: format!("tokens/verify answered {s}") }),
    }
    let need = |a: Answer, group: &str| if a.ok() { Ok(a) } else if matches!(a.status, 401 | 403 | 200) { Err(Refusal::MissingPermission { missing: group.into() }) } else { Err(Refusal::Network { detail: format!("answered {}", a.status) }) };
    let acct = need(api.get(token, &format!("/accounts/{account}")).await.map_err(net)?, "Account Settings Read")?;
    need(api.get(token, &format!("/accounts/{account}/workers/scripts")).await.map_err(net)?, "Workers Scripts Write")?;
    need(api.get(token, &format!("/accounts/{account}/containers/applications")).await.map_err(net)?, "Workers Containers Write")?;
    let sub = api.get(token, &format!("/accounts/{account}/workers/subdomain")).await.ok().filter(Answer::ok).and_then(|a| a.body["result"]["subdomain"].as_str().map(String::from));
    let name = acct.body["result"]["name"].as_str().unwrap_or("Cloudflare account").chars().take(80).collect();
    Ok(Checked { account_name: name, workers_subdomain: sub })
}

#[cfg(test)]
pub mod fake {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use super::*;

    /// Answers by path for one good token; any other token is `401`. Records each path asked.
    pub struct Fake {
        pub token: String,
        pub answers: HashMap<String, Answer>,
        pub asked: Mutex<Vec<String>>,
    }

    pub fn ok(result: serde_json::Value) -> Answer {
        Answer { status: 200, body: serde_json::json!({ "success": true, "result": result, "errors": [] }) }
    }

    pub fn denied() -> Answer {
        Answer { status: 403, body: serde_json::json!({ "success": false, "errors": [{ "code": 10000, "message": "Authentication error" }] }) }
    }

    impl Fake {
        /// A token with all three permission groups on account `a`.
        pub fn good(a: &str, token: &str) -> Self {
            let answers = HashMap::from([
                (format!("/accounts/{a}/tokens/verify"), ok(serde_json::json!({ "id": "t", "status": "active" }))),
                (format!("/accounts/{a}"), ok(serde_json::json!({ "id": a, "name": "Ada's account" }))),
                (format!("/accounts/{a}/workers/scripts"), ok(serde_json::json!([]))),
                (format!("/accounts/{a}/containers/applications"), ok(serde_json::json!([]))),
                (format!("/accounts/{a}/workers/subdomain"), ok(serde_json::json!({ "subdomain": "ada" }))),
            ]);
            Fake { token: token.into(), answers, asked: Mutex::default() }
        }
    }

    impl Api for Fake {
        fn get<'a>(&'a self, token: &'a str, path: &'a str) -> BoxFuture<'a, Result<Answer, String>> {
            self.asked.lock().unwrap().push(path.to_string());
            let a = if token != self.token {
                Answer { status: 401, body: serde_json::json!({ "success": false, "errors": [{ "code": 1000, "message": "Invalid API Token" }] }) }
            } else {
                self.answers.get(path).cloned().unwrap_or(Answer { status: 404, body: serde_json::json!({ "success": false, "errors": [{ "code": 7003 }] }) })
            };
            Box::pin(async move { Ok(a) })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::*;
    use super::*;

    const A: &str = "0c143065ad1e9a14d10e122ac062f617";

    #[tokio::test]
    async fn a_token_with_the_three_groups_passes_and_names_the_account() {
        let f = Fake::good(A, "tok");
        assert_eq!(check(&f, A, "tok").await, Ok(Checked { account_name: "Ada's account".into(), workers_subdomain: Some("ada".into()) }));
    }

    #[tokio::test]
    async fn a_wrong_token_or_account_is_refused_before_any_other_call() {
        let f = Fake::good(A, "tok");
        assert_eq!(check(&f, A, "other").await, Err(Refusal::InvalidToken));
        assert_eq!(f.asked.lock().unwrap().len(), 1, "stops at verify");
        let mut f = Fake::good(A, "tok");
        f.answers.insert(format!("/accounts/{A}/tokens/verify"), denied());
        assert_eq!(check(&f, A, "tok").await, Err(Refusal::WrongAccount));
        let mut f = Fake::good(A, "tok");
        f.answers.insert(format!("/accounts/{A}/tokens/verify"), ok(serde_json::json!({ "status": "disabled" })));
        assert_eq!(check(&f, A, "tok").await, Err(Refusal::InvalidToken));
    }

    #[tokio::test]
    async fn each_missing_permission_group_is_named() {
        for (path, group) in [(format!("/accounts/{A}"), "Account Settings Read"), (format!("/accounts/{A}/workers/scripts"), "Workers Scripts Write"), (format!("/accounts/{A}/containers/applications"), "Workers Containers Write")] {
            let mut f = Fake::good(A, "tok");
            f.answers.insert(path, denied());
            assert_eq!(check(&f, A, "tok").await, Err(Refusal::MissingPermission { missing: group.into() }), "{group}");
        }
    }

    #[test]
    fn errors_are_one_short_line_without_a_query() {
        assert_eq!(short("error sending request for url (https://api.cloudflare.com/x?y=z)\nmore"), "error sending request for url (https://api.cloudflare.com/x");
    }
}
