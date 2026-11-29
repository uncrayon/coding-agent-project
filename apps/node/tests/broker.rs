//! The ChatGPT broker (M5.2 §1.7): sign-in (unit B1a), storage and sign-out (B1b), the refresh
//! and the models cache (B1c) against the in-process fake OpenAI.
#![cfg(feature = "test-fake-upstream")]

mod common;

use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use alethio_node::gateway::plan::{AccountBinding, AfterSecondUnknown, PlanConfig, RefreshBackoff, Reregistration};
use alethio_node::logins::chatgpt::{BrokerStore, ChatgptBroker, GrantPresence, KeyError, KeyStore, StorageKind};
use alethio_node::logins::{Consent, LaunchGuard, SignInError, SignInStep, SignOutError, SignOutOpts};
use alethio_node::redact::Redactor;
use alethio_node::test_hooks::TestOpenai;
use alethio_protocol::{LoginDetail, LoginRefusal, LoginState};
use common::fake_oauth::*;
use common::seams::RecordingAdmission;
use serde_json::{Value, json};
use futures::{Stream, StreamExt};

fn config(f: impl FnOnce(&mut PlanConfig)) -> &'static PlanConfig {
    let mut c = PlanConfig::bundled();
    f(&mut c);
    Box::leak(Box::new(c))
}

/// A build that wraps the refresh token (§1.7 Storage, row 20's other outcome).
fn wrapped() -> &'static PlanConfig {
    config(|c| c.refresh_token_storage = StorageKind::Wrapped)
}

type Steps<'a> = Pin<Box<dyn Stream<Item = SignInStep> + 'a>>;

/// What a signed-in broker reads after a restart, before its first models fetch (§1.7's table).
const UNLISTED: (LoginState, Option<LoginDetail>) = (LoginState::Unavailable, None);

fn listing(b: &ChatgptBroker) -> (LoginState, Option<LoginDetail>) {
    (b.login_state(), b.detail())
}

/// Every test's `KeyStore`: the key it makes on the first `create`, an answer the test forces,
/// and a switch that holds every read until cleared. It counts its calls.
#[derive(Default)]
struct FakeKeys {
    key: std::sync::Mutex<Option<[u8; 32]>>,
    answer: std::sync::Mutex<Option<KeyError>>,
    blocked: std::sync::atomic::AtomicBool,
    calls: std::sync::atomic::AtomicU32,
}

impl FakeKeys {
    fn answer(&self, a: Option<KeyError>) {
        *self.answer.lock().unwrap() = a;
    }

    fn calls(&self) -> u32 {
        self.calls.load(std::sync::atomic::Ordering::SeqCst)
    }
}

struct Keys(Arc<FakeKeys>);

impl KeyStore for Keys {
    fn key(&self, create: bool) -> Result<zeroize::Zeroizing<[u8; 32]>, KeyError> {
        use std::sync::atomic::Ordering::SeqCst;
        self.0.calls.fetch_add(1, SeqCst);
        while self.0.blocked.load(SeqCst) {
            std::thread::sleep(Duration::from_millis(10));
        }
        if let Some(a) = *self.0.answer.lock().unwrap() {
            return Err(a);
        }
        let mut key = self.0.key.lock().unwrap();
        match (*key, create) {
            (Some(k), _) => Ok(zeroize::Zeroizing::new(k)),
            (None, true) => {
                let mut k = [0u8; 32];
                getrandom::fill(&mut k).unwrap();
                *key = Some(k);
                Ok(zeroize::Zeroizing::new(k))
            }
            (None, false) => Err(KeyError::Gone),
        }
    }
}

struct Rig {
    fake: FakeOauth,
    broker: ChatgptBroker,
    adm: Arc<RecordingAdmission>,
    redactor: Arc<Redactor>,
    keys: Arc<FakeKeys>,
    cfg: &'static PlanConfig,
    dir: tempfile::TempDir,
}

async fn rig() -> Rig {
    rig_with(config(|_| {})).await
}

async fn rig_with(cfg: &'static PlanConfig) -> Rig {
    rig_with_keys(cfg, Arc::default()).await
}

async fn rig_with_keys(cfg: &'static PlanConfig, keys: Arc<FakeKeys>) -> Rig {
    let fake = FakeOauth::start().await;
    let dir = tempfile::tempdir().unwrap();
    let redactor = Arc::new(Redactor::default());
    let broker = broker_in(dir.path(), &fake.url, cfg, redactor.clone(), &keys).await;
    Rig { broker, fake, adm: RecordingAdmission::new(), redactor, keys, cfg, dir }
}

/// A broker on `dir`, talking to the fake at `openai`, not yet started.
fn new_broker(dir: &Path, openai: &str, cfg: &'static PlanConfig, redactor: Arc<Redactor>, keys: &Arc<FakeKeys>) -> ChatgptBroker {
    let test = TestOpenai { openai: Some(openai.to_string()), registration: None };
    ChatgptBroker::new(BrokerStore { dir: dir.into() }, Box::new(Keys(keys.clone())), cfg, redactor, Some(test))
}

async fn broker_in(dir: &Path, openai: &str, cfg: &'static PlanConfig, redactor: Arc<Redactor>, keys: &Arc<FakeKeys>) -> ChatgptBroker {
    let broker = new_broker(dir, openai, cfg, redactor, keys);
    broker.start().await;
    broker
}

async fn broker_for(openai: &str, cfg: &'static PlanConfig) -> (ChatgptBroker, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    (broker_in(dir.path(), openai, cfg, Arc::default(), &Arc::default()).await, dir)
}

async fn sign_out(broker: &ChatgptBroker, o: SignOutOpts) -> Result<(), SignOutError> {
    let gate = tokio::sync::Mutex::new(());
    let ticket = broker.begin_sign_out(o, &LaunchGuard(gate.lock().await)).await?;
    broker.finish_sign_out(ticket).await
}

fn exchange(code: &str) -> SignInError {
    SignInError::Exchange { code: code.to_string() }
}

fn discovery(base: &str) -> Value {
    json!({
        "issuer": base,
        "authorization_endpoint": format!("{base}/oauth/authorize"),
        "token_endpoint": format!("{base}/oauth/token"),
        "revocation_endpoint": format!("{base}/oauth/revoke"),
        "jwks_uri": format!("{base}/jwks"),
    })
}

async fn next(steps: &mut Steps<'_>) -> SignInStep {
    tokio::time::timeout(Duration::from_secs(15), steps.next()).await.expect("a step in time").expect("the attempt ends with a step")
}

fn outcome(step: SignInStep) -> Result<(), (SignInError, bool)> {
    match step {
        SignInStep::Done => Ok(()),
        SignInStep::Failed { why, revoke_failed } => Err((why, revoke_failed)),
        SignInStep::OpenBrowser { .. } => panic!("a second OpenBrowser"),
    }
}

impl Rig {
    /// The node restarts: a new broker on the same data dir, started.
    async fn restart(&mut self) {
        self.restart_as(self.cfg).await;
    }

    /// The node restarts as another build.
    async fn restart_as(&mut self, cfg: &'static PlanConfig) {
        self.cfg = cfg;
        self.redactor = Arc::default();
        self.broker = broker_in(self.dir.path(), &self.fake.url, cfg, self.redactor.clone(), &self.keys).await;
    }

    fn login_db(&self) -> PathBuf {
        self.dir.path().join("login.sqlite")
    }

    async fn steps(&self) -> Result<Steps<'_>, LoginRefusal> {
        let steps = self.broker.sign_in(Consent { background_use: true }, self.adm.clone()).await?;
        Ok(Box::pin(steps))
    }

    /// Starts an attempt and returns its stream and authorize URL.
    async fn begin(&self) -> (Steps<'_>, String) {
        let mut steps = self.steps().await.expect("the sign-in starts");
        match next(&mut steps).await {
            SignInStep::OpenBrowser { url } => (steps, url),
            other => panic!("first step {:?}", outcome(other)),
        }
    }

    async fn sign_in(&self) -> Result<(), (SignInError, bool)> {
        let (mut steps, url) = self.begin().await;
        self.fake.approve(&url).await;
        outcome(next(&mut steps).await)
    }

    async fn refused(&self) -> LoginRefusal {
        self.steps().await.err().expect("the sign-in is refused")
    }

    fn authorizes(&self) -> Vec<Seen> {
        self.fake.seen("/oauth/authorize")
    }

    /// The newest refresh token handed out was revoked as a refresh token, under `client_id`.
    fn assert_revoked_last(&self, client_id: &str) {
        let revoked = self.fake.seen("/oauth/revoke");
        let last = revoked.last().expect("a revocation");
        assert_eq!(last.params.get("token"), self.fake.refresh_tokens().last());
        assert_eq!(last.params["token_type_hint"], "refresh_token");
        assert_eq!(last.params["client_id"], client_id);
    }
}

mod signin {
    use super::*;

    mod pinned {
        use super::*;

        const CHILD: &str = "BROKER_PINNED_CHILD";

        /// Runs in a child process of this test binary with the proxy variables and
        /// `SSL_CERT_FILE` set, so no other test sees them.
        #[tokio::test]
        async fn pinned_client_ignores_https_proxy_and_ssl_cert_file() {
            if std::env::var_os(CHILD).is_some() {
                return pinned_child().await;
            }
            let proxy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            proxy.set_nonblocking(true).unwrap();
            let proxy_url = format!("http://{}", proxy.local_addr().unwrap());
            let dir = tempfile::tempdir().unwrap();
            let cert = self_signed(dir.path());
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "signin::pinned::pinned_client_ignores_https_proxy_and_ssl_cert_file", "--nocapture"])
                .env(CHILD, "1")
                .env("HTTPS_PROXY", &proxy_url)
                .env("HTTP_PROXY", &proxy_url)
                .env("ALL_PROXY", &proxy_url)
                .env("https_proxy", &proxy_url)
                .env("http_proxy", &proxy_url)
                .env_remove("NO_PROXY")
                .env_remove("no_proxy")
                .env("SSL_CERT_FILE", &cert)
                .env("BROKER_TLS_DIR", dir.path())
                .output()
                .unwrap();
            let log = String::from_utf8_lossy(&out.stdout).to_string() + &String::from_utf8_lossy(&out.stderr);
            assert!(out.status.success() && log.contains("1 passed"), "child: {log}");
            let mut through_proxy = 0;
            while proxy.accept().is_ok() {
                through_proxy += 1;
            }
            assert_eq!(through_proxy, 1, "only the control client went through the proxy");
        }

        /// A certificate and key for 127.0.0.1 in `dir`; the certificate's path.
        fn self_signed(dir: &std::path::Path) -> std::path::PathBuf {
            let out = std::process::Command::new("openssl")
                .args(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"])
                .args(["-addext", "extendedKeyUsage=serverAuth", "-keyout"])
                .arg(dir.join("key.pem"))
                .arg("-out")
                .arg(dir.join("cert.pem"))
                .output()
                .unwrap();
            assert!(out.status.success(), "openssl req: {}", String::from_utf8_lossy(&out.stderr));
            dir.join("cert.pem")
        }

        async fn pinned_child() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()), "every broker request skipped the proxy");
            let control = reqwest::Client::builder().timeout(Duration::from_secs(2)).build().unwrap();
            let _ = control.get(format!("{}/jwks", r.fake.url)).send().await;

            // On Linux the system roots are themselves found through SSL_CERT_FILE, and sign-in
            // is refused there (no sandbox), so the root half is macOS's.
            if !cfg!(target_os = "macos") {
                return;
            }
            let dir =std::path::PathBuf::from(std::env::var("BROKER_TLS_DIR").unwrap());
            let www = dir.join("www/.well-known");
            std::fs::create_dir_all(&www).unwrap();
            let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
            let base = format!("https://127.0.0.1:{port}");
            std::fs::write(www.join("openid-configuration"), format!(r#"{{"issuer":"{base}","authorization_endpoint":"{base}/a","token_endpoint":"{base}/t","revocation_endpoint":"{base}/r","jwks_uri":"{base}/j"}}"#)).unwrap();
            let mut server = std::process::Command::new("openssl")
                .args(["s_server", "-quiet", "-WWW", "-accept", &format!("127.0.0.1:{port}"), "-cert"])
                .arg(dir.join("cert.pem"))
                .arg("-key")
                .arg(dir.join("key.pem"))
                .current_dir(dir.join("www"))
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            for _ in 0..100 {
                if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            let trusting = reqwest::Client::builder()
                .no_proxy()
                .tls_certs_merge(reqwest::Certificate::from_pem_bundle(&std::fs::read(dir.join("cert.pem")).unwrap()).unwrap())
                .build()
                .unwrap();
            let control = trusting.get(format!("{base}/.well-known/openid-configuration")).send().await.map(|r| r.status().as_u16());
            let (broker, _data) = broker_for(&base, config(|_| {})).await;
            let refused = broker.sign_in(Consent { background_use: true }, RecordingAdmission::new()).await.err();
            let _ = server.kill();
            assert_eq!(control.ok(), Some(200), "a client given SSL_CERT_FILE's certificate trusts the server");
            assert_eq!(refused, Some(LoginRefusal::Unavailable), "the pinned client does not");
        }

        #[tokio::test]
        async fn the_openid_configuration_and_jwks_are_fetched_only_through_pinned_client() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.fake.seen("/.well-known/openid-configuration").len(), 1);
            assert_eq!(r.fake.seen("/jwks").len(), 1);
            let decoy = FakeOauth::start().await;
            r.fake.script(|s| {
                s.redirects.insert("/jwks".into(), format!("{}/jwks", decoy.url));
            });
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            assert_eq!(r.sign_in().await, Err((SignInError::IdTokenInvalid, false)), "a JWKS behind a redirect is not followed");
            r.fake.script(|s| {
                s.redirects.clear();
                s.redirects.insert("/.well-known/openid-configuration".into(), format!("{}/.well-known/openid-configuration", decoy.url));
            });
            assert_eq!(r.refused().await, LoginRefusal::Unavailable);
            assert!(decoy.all_seen().is_empty(), "the decoy got {:?}", decoy.all_seen());
        }

        #[tokio::test]
        async fn with_alethio_test_openai_the_broker_sends_only_to_the_fakes_hosts() {
            let r = rig().await;
            let (mut steps, url) = r.begin().await;
            assert!(url.starts_with(&format!("{}/oauth/authorize?", r.fake.url)), "{url}");
            r.fake.approve(&url).await;
            assert_eq!(outcome(next(&mut steps).await), Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            let seen: Vec<String> = r.fake.all_seen().into_iter().map(|s| format!("{} {}", s.method, s.path)).collect();
            assert_eq!(
                seen,
                [
                    "GET /.well-known/openid-configuration",
                    "GET /oauth/authorize",
                    "POST /oauth/token",
                    "GET /jwks",
                    "GET /v1/models",
                    "GET /.well-known/openid-configuration",
                    "POST /oauth/revoke"
                ]
            );
            let mut doc = discovery(&r.fake.url);
            doc["token_endpoint"] = "https://auth.openai.com/oauth/token".into();
            r.fake.script(|s| s.discovery = Some(doc));
            assert_eq!(r.refused().await, LoginRefusal::Unavailable, "OpenAI's own host is not pinned while the fake stands in");
        }

        #[tokio::test]
        async fn a_redirect_is_never_followed_and_its_target_gets_no_request() {
            let r = rig().await;
            let decoy = FakeOauth::start().await;
            r.fake.script(|s| {
                s.redirects.insert("/oauth/token".into(), format!("{}/oauth/token", decoy.url));
            });
            assert_eq!(r.sign_in().await, Err((exchange("other"), false)));
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            r.fake.script(|s| {
                s.redirects.insert("/.well-known/openid-configuration".into(), format!("{}/.well-known/openid-configuration", decoy.url));
            });
            assert_eq!(r.refused().await, LoginRefusal::Unavailable);
            assert!(decoy.all_seen().is_empty(), "the decoy got {:?}", decoy.all_seen());
        }

        #[tokio::test]
        async fn an_endpoint_off_the_two_pinned_hosts_or_a_token_or_revocation_endpoint_off_the_issuers_host_fails_closed() {
            let r = rig().await;
            let decoy = FakeOauth::start().await;
            for key in ["authorization_endpoint", "token_endpoint", "revocation_endpoint", "jwks_uri"] {
                let mut doc = discovery(&r.fake.url);
                doc[key] = format!("{}/elsewhere", decoy.url).into();
                r.fake.script(|s| s.discovery = Some(doc));
                assert_eq!(r.refused().await, LoginRefusal::Unavailable, "{key} on another host");
                assert_eq!(r.broker.login_state(), LoginState::SignedOut);
                assert!(!r.broker.on());
            }
            assert!(decoy.all_seen().is_empty());
        }
    }

    mod idtoken {
        use super::*;

        async fn each_fault_stores_nothing_and_revokes(faults: &[Fault]) {
            let r = rig().await;
            for (n, fault) in faults.iter().enumerate() {
                r.fake.script(|s| s.fault = fault.clone());
                assert_eq!(r.sign_in().await, Err((SignInError::IdTokenInvalid, false)), "{fault:?}");
                r.assert_revoked_last(&format!("oaiapp_fake{}", n + 1));
                assert_eq!(r.broker.login_state(), LoginState::SignedOut, "{fault:?}");
                assert!(!r.broker.on());
            }
            let asked: Vec<String> = r.authorizes().iter().map(|a| a.params["client_id"].clone()).collect();
            assert_eq!(asked, vec![PLACEHOLDER.to_string(); faults.len()], "no issued id was saved");
        }

        #[tokio::test]
        async fn an_id_token_with_a_bad_signature_issuer_audience_expiry_or_nonce_stores_nothing_and_revokes_the_refresh_token_it_got() {
            each_fault_stores_nothing_and_revokes(&[Fault::BadSignature, Fault::Issuer, Fault::Audience, Fault::Expired, Fault::Nonce]).await;
        }

        #[tokio::test]
        async fn an_id_token_signed_with_none_an_hmac_algorithm_or_another_algorithm_than_the_pinned_one_stores_nothing_and_revokes_the_refresh_token_it_got() {
            each_fault_stores_nothing_and_revokes(&[Fault::AlgNone, Fault::Hs256, Fault::Rs512]).await;
        }

        #[tokio::test]
        async fn an_aud_array_containing_the_issued_client_id_is_accepted() {
            let r = rig().await;
            r.fake.script(|s| s.fault = Fault::AudArray);
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.broker.login_state(), LoginState::SignedIn);
            assert!(r.fake.seen("/oauth/revoke").is_empty());
        }

        #[tokio::test]
        async fn where_l1_saw_azp_an_azp_other_than_the_issued_client_id_stores_nothing() {
            let r = rig_with(config(|c| c.id_token_azp = true)).await;
            r.fake.script(|s| s.fault = Fault::Azp("oaiapp_other".into()));
            assert_eq!(r.sign_in().await, Err((SignInError::IdTokenInvalid, false)));
            r.assert_revoked_last("oaiapp_fake1");
            r.fake.script(|s| s.fault = Fault::None);
            assert_eq!(r.sign_in().await, Err((SignInError::IdTokenInvalid, false)), "row L1 saw azp, so it must be there");
            r.assert_revoked_last("oaiapp_fake2");
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            r.fake.script(|s| s.fault = Fault::Azp("oaiapp_fake3".into()));
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.broker.login_state(), LoginState::SignedIn);

            let r = rig().await;
            r.fake.script(|s| s.fault = Fault::Azp("oaiapp_other".into()));
            assert_eq!(r.sign_in().await, Err((SignInError::IdTokenInvalid, false)), "an azp that is there is checked before L1 has run");
        }
    }

    mod attempt {
        use super::*;

        fn host_ids(r: &Rig) -> Vec<String> {
            r.authorizes().iter().map(|a| a.params["ext_agent_host_id"].clone()).collect()
        }

        fn port_of(uri: &str) -> u16 {
            url::Url::parse(uri).unwrap().port().unwrap()
        }

        #[tokio::test]
        async fn the_first_sign_in_sends_dynamic_agent_client_agent_name_hint_alethio_and_the_host_id() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            let a = &r.authorizes()[0].params;
            let port = port_of(&a["redirect_uri"]);
            assert_eq!(a["client_id"], PLACEHOLDER);
            assert_eq!(a["agent_name_hint"], "Alethio");
            let host = &a["ext_agent_host_id"];
            assert!(host.starts_with("urn:uuid:") && host.len() == 45 && host.as_bytes()[23] == b'4', "{host}");
            assert_eq!(a["redirect_uri"], format!("http://127.0.0.1:{port}/auth/callback"));
            assert_eq!(a["response_type"], "code");
            assert_eq!(a["code_challenge_method"], "S256");
            assert_eq!(a["scope"], "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
            assert_eq!(a["resource"], "https://api.openai.com/v1");
            assert!(a["state"].len() >= 43 && a["nonce"].len() >= 43 && a["state"] != a["nonce"]);
        }

        #[tokio::test]
        async fn a_later_sign_in_reuses_the_issued_client_id_and_omits_agent_name_hint() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            assert_eq!(r.sign_in().await, Ok(()));
            let later = &r.authorizes()[1].params;
            assert_eq!(later["client_id"], "oaiapp_fake1");
            assert_eq!(later.get("agent_name_hint"), None);
            assert_eq!(later.get("id_token_hint"), None);
            assert_eq!(host_ids(&r)[0], host_ids(&r)[1]);
            assert_eq!(r.fake.seen("/oauth/token")[1].params["client_id"], "oaiapp_fake1");
        }

        #[tokio::test]
        async fn a_first_callback_without_an_issued_id_exchanges_nothing() {
            let r = rig().await;
            for callback in [CallbackId::Omit, CallbackId::Give("not_issued".into())] {
                r.fake.script(|s| s.callback_id = callback);
                assert_eq!(r.sign_in().await, Err((exchange("no_issued_id"), false)));
                assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            }
            assert!(r.fake.seen("/oauth/token").is_empty());
            assert!(r.fake.seen("/oauth/revoke").is_empty());
        }

        #[tokio::test]
        async fn a_reauthorization_callback_without_client_id_uses_the_saved_one_and_a_different_one_is_refused() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            r.fake.script(|s| s.callback_id = CallbackId::Omit);
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.fake.seen("/oauth/token")[1].params["client_id"], "oaiapp_fake1");
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            r.fake.script(|s| s.callback_id = CallbackId::Give("oaiapp_other".into()));
            assert_eq!(r.sign_in().await, Err((SignInError::StateMismatch, false)));
            assert_eq!(r.fake.seen("/oauth/token").len(), 2, "nothing exchanged");
        }

        #[tokio::test]
        async fn the_code_exchange_carries_the_issued_client_id_the_attempts_redirect_uri_and_resource() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            let (a, t) = (&r.authorizes()[0].params, &r.fake.seen("/oauth/token")[0].params);
            assert_eq!(t["grant_type"], "authorization_code");
            assert_eq!(t["client_id"], "oaiapp_fake1");
            assert_eq!(t["redirect_uri"], a["redirect_uri"]);
            assert_eq!(t["resource"], "https://api.openai.com/v1");
            assert!(t["code"].starts_with("eyJcode."));
            let challenge = base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, <sha2::Sha256 as sha2::Digest>::digest(t["code_verifier"].as_bytes()));
            assert_eq!(challenge, a["code_challenge"], "PKCE S256");
            assert_eq!(t.keys().collect::<Vec<_>>(), ["client_id", "code", "code_verifier", "grant_type", "redirect_uri", "resource"]);
        }

        #[tokio::test]
        async fn a_later_callback_with_another_client_id_is_refused_and_exchanges_nothing() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            r.fake.script(|s| s.callback_id = CallbackId::Give("oaiapp_fake9".into()));
            assert_eq!(r.sign_in().await, Err((SignInError::StateMismatch, false)));
            assert_eq!(r.fake.seen("/oauth/token").len(), 1);
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            r.fake.script(|s| s.callback_id = CallbackId::Issue);
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.authorizes()[2].params["client_id"], "oaiapp_fake1", "the saved id stays");
        }

        #[tokio::test]
        async fn the_exchange_uses_the_callbacks_issued_id() {
            let r = rig().await;
            r.fake.script(|s| s.callback_id = CallbackId::Give("oaiapp_given".into()));
            assert_eq!(r.sign_in().await, Err((exchange("invalid_grant"), false)), "the fake issued its code to oaiapp_fake1");
            assert_eq!(r.authorizes()[0].params["client_id"], PLACEHOLDER);
            assert_eq!(r.fake.seen("/oauth/token")[0].params["client_id"], "oaiapp_given");
            r.fake.script(|s| s.callback_id = CallbackId::Issue);
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.fake.seen("/oauth/token")[1].params["client_id"], "oaiapp_fake2");
        }

        #[tokio::test]
        async fn dynamic_agent_client_is_never_saved() {
            let r = rig().await;
            r.fake.script(|s| s.callback_id = CallbackId::Give(PLACEHOLDER.into()));
            assert_eq!(r.sign_in().await, Err((exchange("no_issued_id"), false)));
            assert!(r.fake.seen("/oauth/token").is_empty());
            r.fake.script(|s| s.callback_id = CallbackId::Issue);
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            assert_eq!(r.sign_in().await, Ok(()));
            let asked: Vec<String> = r.authorizes().iter().map(|a| a.params["client_id"].clone()).collect();
            assert_eq!(asked, [PLACEHOLDER, PLACEHOLDER, "oaiapp_fake2"]);
            let exchanged: Vec<String> = r.fake.seen("/oauth/token").iter().map(|t| t.params["client_id"].clone()).collect();
            assert_eq!(exchanged, ["oaiapp_fake2", "oaiapp_fake2"]);
        }

        #[tokio::test]
        async fn the_host_id_is_made_once_and_survives_sign_out() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts { forget_registration: true, without_revoking: false }).await, Ok(()));
            assert_eq!(r.sign_in().await, Ok(()));
            let ids = host_ids(&r);
            assert_eq!(ids.len(), 3);
            assert!(ids.iter().all(|id| *id == ids[0]), "{ids:?}");
            assert_eq!(r.authorizes()[2].params["client_id"], PLACEHOLDER, "the forgotten registration registers again");
        }

        #[tokio::test]
        async fn a_failed_first_attempt_and_its_retry_use_the_same_host_id() {
            let r = rig().await;
            let (mut steps, _) = r.begin().await;
            r.broker.cancel().await;
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Cancelled, false)));
            r.fake.script(|s| s.callback_id = CallbackId::Omit);
            assert_eq!(r.sign_in().await, Err((exchange("no_issued_id"), false)));
            r.fake.script(|s| s.callback_id = CallbackId::Issue);
            assert_eq!(r.sign_in().await, Ok(()));
            let ids = host_ids(&r);
            assert_eq!(ids.len(), 2, "the cancelled attempt's URL never reached the fake");
            assert_eq!(ids[0], ids[1]);
        }

        #[tokio::test]
        async fn a_registering_sign_in_the_first_or_after_reregister_binds_first_callback_port_and_a_later_one_an_ephemeral_port() {
            let fixed = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
            let r = rig_with(config(|c| c.first_callback_port = fixed)).await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            r.fake.script(|s| s.token_error = Some("invalid_client".into()));
            assert_eq!(r.sign_in().await, Err((exchange("invalid_client"), false)));
            assert_eq!(r.broker.login_state(), LoginState::Expired);
            r.fake.script(|s| s.token_error = None);
            assert_eq!(r.sign_in().await, Ok(()));
            let ports: Vec<u16> = r.authorizes().iter().map(|a| port_of(&a.params["redirect_uri"])).collect();
            assert_eq!(ports[0], fixed, "the first registers");
            assert_ne!(ports[1], fixed, "a later one is ephemeral");
            assert_ne!(ports[2], fixed);
            assert_eq!(ports[3], fixed, "after reregister it registers again");
            let asked: Vec<String> = r.authorizes().iter().map(|a| a.params["client_id"].clone()).collect();
            assert_eq!(asked, [PLACEHOLDER, "oaiapp_fake1", "oaiapp_fake1", PLACEHOLDER]);
            assert_eq!(r.fake.seen("/oauth/token")[3].params["client_id"], "oaiapp_fake2");
        }

        #[tokio::test]
        async fn with_first_callback_port_1455_taken_the_attempt_fails_port_busy_and_changes_nothing() {
            let _held = std::net::TcpListener::bind("127.0.0.1:1455");
            assert!(std::net::TcpListener::bind("127.0.0.1:1455").is_err(), "1455 is taken, by this test or another program");
            let r = rig_with(config(|c| c.first_callback_port = 1455)).await;
            let mut steps = r.steps().await.expect("the attempt starts");
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::PortBusy, false)));
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            assert!(!r.broker.on());
            assert!(r.authorizes().is_empty());
            assert_eq!(r.adm.admits(), 1);
        }

        #[tokio::test]
        async fn a_callback_with_the_wrong_state_is_refused_and_the_attempt_continues() {
            let r = rig().await;
            let (mut steps, url) = r.begin().await;
            let redirect = url::Url::parse(&url).unwrap().query_pairs().find(|(k, _)| k == "redirect_uri").unwrap().1.into_owned();
            let browser = browser();
            for wrong in [format!("{redirect}?code=c&state=wrong"), format!("{redirect}?code=c"), redirect.replace("/auth/callback", "/other")] {
                assert_eq!(browser.get(&wrong).send().await.unwrap().status().as_u16(), 400, "{wrong}");
            }
            assert!(r.broker.on(), "the attempt still runs");
            assert_eq!(r.fake.approve(&url).await, 200);
            assert_eq!(outcome(next(&mut steps).await), Ok(()));
            assert_eq!(r.broker.login_state(), LoginState::SignedIn);
        }

        #[tokio::test]
        async fn without_chatgpt_tokens_use_direct_the_state_is_not_eligible() {
            let r = rig().await;
            r.fake.script(|s| s.scope = "openid profile email offline_access resource.invoke".into());
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.broker.login_state(), LoginState::NotEligible);
            assert!(r.broker.on());
            assert!(r.fake.seen("/oauth/revoke").is_empty(), "kept to revoke at sign-out");
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            r.assert_revoked_last("oaiapp_fake1");
        }

        #[tokio::test]
        async fn a_registration_file_seeds_the_issued_id_and_the_host_id() {
            let fake = FakeOauth::start().await;
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join("registration.json");
            let host = "urn:uuid:0d6f3a52-1c2b-4e7f-9a10-5b2c8d9e0f11";
            std::fs::write(&file, json!({"client_id": "oaiapp_dev", "host_id": host}).to_string()).unwrap();
            let test = TestOpenai { openai: Some(fake.url.clone()), registration: Some(file) };
            let cfg = config(|_| {});
            let keys = Arc::<FakeKeys>::default();
            let broker = ChatgptBroker::new(BrokerStore { dir: dir.path().into() }, Box::new(Keys(keys.clone())), cfg, Arc::default(), Some(test));
            broker.start().await;
            let r = Rig { fake, broker, adm: RecordingAdmission::new(), redactor: Arc::default(), keys, cfg, dir };
            assert_eq!(r.sign_in().await, Ok(()));
            let a = &r.authorizes()[0].params;
            assert_eq!((a["client_id"].as_str(), a["ext_agent_host_id"].as_str(), a.get("agent_name_hint")), ("oaiapp_dev", host, None));
            assert_eq!(r.fake.seen("/oauth/token")[0].params["client_id"], "oaiapp_dev");
        }
    }

    mod states {
        use super::*;

        /// Signed in once, then `invalid_client` on the saved id: `Expired { reregister: true }`.
        async fn reregister(r: &Rig) {
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            r.fake.script(|s| s.token_error = Some("invalid_client".into()));
            assert_eq!(r.sign_in().await, Err((exchange("invalid_client"), false)));
            r.fake.script(|s| s.token_error = None);
            assert_eq!(r.broker.login_state(), LoginState::Expired);
        }

        fn last_asked(r: &Rig) -> String {
            r.authorizes().last().unwrap().params["client_id"].clone()
        }

        async fn within<F: Future>(what: &str, f: F) -> F::Output {
            tokio::time::timeout(Duration::from_secs(2), f).await.unwrap_or_else(|_| panic!("{what} did not finish"))
        }

        fn param(url: &str, key: &str) -> String {
            url::Url::parse(url).unwrap().query_pairs().find(|(k, _)| k == key).unwrap().1.into_owned()
        }

        fn port_closed(url: &str) -> bool {
            let port = url::Url::parse(&param(url, "redirect_uri")).unwrap().port().unwrap();
            std::net::TcpStream::connect(("127.0.0.1", port)).is_err()
        }

        async fn until(what: &str, mut f: impl FnMut() -> bool) {
            for _ in 0..200 {
                if f() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("{what}");
        }

        #[tokio::test]
        async fn a_later_sign_in_as_another_account_is_other_account_and_replaces_nothing() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            r.fake.script(|s| s.sub = "user-b".into());
            assert_eq!(r.sign_in().await, Err((SignInError::OtherAccount, false)));
            r.assert_revoked_last("oaiapp_fake1");
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            assert!(!r.broker.on());
            r.fake.script(|s| s.sub = "user-a".into());
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(last_asked(&r), "oaiapp_fake1", "the registration was kept");
        }

        #[tokio::test]
        async fn sign_in_from_signed_in_not_eligible_or_locked_is_already_signed_in() {
            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.refused().await, LoginRefusal::AlreadySignedIn);
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            r.fake.script(|s| s.scope = "openid offline_access".into());
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.broker.login_state(), LoginState::NotEligible);
            let fetched = r.fake.seen("/.well-known/openid-configuration").len();
            assert_eq!(r.refused().await, LoginRefusal::AlreadySignedIn);
            assert_eq!(r.fake.seen("/.well-known/openid-configuration").len(), fetched, "refused before any request");
            assert_eq!(r.adm.admits(), 4, "refused before admission");

            let mut r = rig_with(wrapped()).await;
            assert_eq!(r.sign_in().await, Ok(()));
            for (key, detail) in [(KeyError::Locked, LoginDetail::Locked), (KeyError::Gone, LoginDetail::KeyGone)] {
                r.keys.answer(Some(key));
                r.restart().await;
                assert_eq!(r.broker.detail(), Some(detail));
                assert_eq!(r.refused().await, LoginRefusal::AlreadySignedIn, "locked, {detail:?}");
            }
            assert_eq!(r.adm.admits(), 2, "the wrapped rig's one sign-in");
        }

        #[tokio::test]
        async fn a_cancel_or_timeout_restores_the_prior_state_with_its_reregister_flag() {
            let r = rig_with(config(|c| c.sign_in_timeout_s = 2)).await;
            reregister(&r).await;
            let (mut steps, url) = r.begin().await;
            assert_eq!(param(&url, "client_id"), PLACEHOLDER);
            r.broker.cancel().await;
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Cancelled, false)));
            assert_eq!(r.broker.login_state(), LoginState::Expired);
            let (mut steps, _) = r.begin().await;
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Timeout, false)));
            assert_eq!(r.broker.login_state(), LoginState::Expired);
            assert!(r.broker.on());
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(last_asked(&r), PLACEHOLDER, "the reregister flag survived both");
            assert_eq!(r.fake.seen("/oauth/token").last().unwrap().params["client_id"], "oaiapp_fake2");

            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            let (mut steps, _) = r.begin().await;
            r.broker.cancel().await;
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Cancelled, false)));
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(last_asked(&r), "oaiapp_fake2", "the saved registration survived the cancel");
        }

        #[tokio::test]
        async fn admit_is_called_before_the_url_and_again_at_the_commit_and_the_broker_takes_its_mutex_only_after_it() {
            let r = rig().await;
            let held = r.adm.gate.clone().lock_owned().await;
            let mut start = Box::pin(r.steps());
            assert!(tokio::time::timeout(Duration::from_millis(300), &mut start).await.is_err(), "waits on admit");
            assert_eq!(r.adm.admits(), 0);
            within("cancel while admit waits", r.broker.cancel()).await;
            assert!(r.authorizes().is_empty() && !r.broker.on(), "no URL before admit");
            drop(held);
            let mut steps = within("admitted", start).await.unwrap();
            let SignInStep::OpenBrowser { url } = next(&mut steps).await else { panic!("OpenBrowser") };
            assert_eq!(r.adm.admits(), 1);

            let held = r.adm.gate.clone().lock_owned().await;
            assert_eq!(r.fake.approve(&url).await, 200);
            until("the exchange and the JWKS fetch ran", || r.fake.seen("/jwks").len() == 1).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert_eq!(r.adm.admits(), 1, "the commit waits on admit");
            assert_eq!(within("a second sign-in", r.refused()).await, LoginRefusal::Busy, "the state mutex is free while admit waits");
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            drop(held);
            assert_eq!(outcome(next(&mut steps).await), Ok(()));
            assert_eq!(r.adm.admits(), 2);
            assert_eq!(r.broker.login_state(), LoginState::SignedIn);
        }

        #[tokio::test]
        async fn a_refusal_from_admit_at_the_commit_revokes_and_stores_nothing() {
            let r = rig().await;
            let (mut steps, url) = r.begin().await;
            *r.adm.refuse.lock().unwrap() = Some(LoginRefusal::UnsandboxedSessionsLive);
            r.fake.approve(&url).await;
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Refused(LoginRefusal::UnsandboxedSessionsLive), false)));
            r.assert_revoked_last("oaiapp_fake1");
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            assert!(!r.broker.on());
            *r.adm.refuse.lock().unwrap() = None;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(last_asked(&r), PLACEHOLDER, "no registration was stored");
        }

        #[tokio::test]
        async fn admission_cancelled_ends_a_waiting_attempt_with_its_refusal() {
            let r = rig().await;
            let (mut steps, url) = r.begin().await;
            r.adm.cancel(LoginRefusal::ForbiddenByPolicy);
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Refused(LoginRefusal::ForbiddenByPolicy), false)));
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            assert!(!r.broker.on());
            assert!(port_closed(&url));
            assert!(r.fake.seen("/oauth/token").is_empty());
        }

        #[tokio::test]
        async fn a_sign_in_during_an_attempt_or_a_sign_out_is_busy() {
            let r = rig().await;
            let (mut steps, _) = r.begin().await;
            assert_eq!(r.refused().await, LoginRefusal::Busy);
            r.broker.cancel().await;
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Cancelled, false)));
            assert_eq!(r.sign_in().await, Ok(()));
            let gate = tokio::sync::Mutex::new(());
            let ticket = r.broker.begin_sign_out(SignOutOpts::default(), &LaunchGuard(gate.lock().await)).await.ok().unwrap();
            assert_eq!(r.refused().await, LoginRefusal::Busy);
            assert_eq!(r.broker.finish_sign_out(ticket).await, Ok(()));
            assert_eq!(r.sign_in().await, Ok(()));
        }

        #[tokio::test]
        async fn after_reregister_a_sign_in_as_another_account_is_other_account_and_with_account_binding_per_client_it_is_accepted() {
            let r = rig().await;
            reregister(&r).await;
            r.fake.script(|s| s.sub = "user-b".into());
            assert_eq!(r.sign_in().await, Err((SignInError::OtherAccount, false)));
            r.assert_revoked_last("oaiapp_fake2");
            assert_eq!(r.broker.login_state(), LoginState::Expired);
            r.fake.script(|s| s.sub = "user-a".into());
            assert_eq!(r.sign_in().await, Ok(()));

            let r = rig_with(config(|c| c.account_binding = AccountBinding::PerClient)).await;
            reregister(&r).await;
            r.fake.script(|s| s.sub = "user-b".into());
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(r.broker.login_state(), LoginState::SignedIn);
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            r.fake.script(|s| s.sub = "user-a".into());
            assert_eq!(r.sign_in().await, Err((SignInError::OtherAccount, false)), "the re-registration bound user-b");
        }

        #[tokio::test]
        async fn the_attempt_closes_at_the_deadline_and_on_cancel() {
            let r = rig_with(config(|c| c.sign_in_timeout_s = 1)).await;
            let (mut steps, url) = r.begin().await;
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Timeout, false)));
            assert!(port_closed(&url), "closed at the deadline");
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            let (mut steps, url) = r.begin().await;
            r.broker.cancel().await;
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Cancelled, false)));
            assert!(port_closed(&url), "closed on cancel");
            assert_eq!(r.fake.approve(&url).await, 0, "a late callback finds no listener");
            assert!(r.fake.seen("/oauth/token").is_empty());
            assert!(!r.broker.on());
        }

        #[tokio::test]
        async fn with_same_host_reregistration_refused_reregister_makes_a_new_host_id() {
            let host = |r: &Rig, i: usize| r.authorizes()[i].params["ext_agent_host_id"].clone();
            let r = rig_with(config(|c| c.same_host_reregistration = Reregistration::Refused)).await;
            reregister(&r).await;
            assert_eq!(host(&r, 0), host(&r, 1));
            let (mut steps, url) = r.begin().await;
            let first_try = param(&url, "ext_agent_host_id");
            r.broker.cancel().await;
            let _ = next(&mut steps).await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_ne!(first_try, host(&r, 0), "the re-registration's host id is new");
            assert_eq!(host(&r, 2), first_try, "and its retry keeps it");

            let r = rig().await;
            reregister(&r).await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(host(&r, 2), host(&r, 0), "accepted keeps the host id");
        }

        #[tokio::test]
        async fn a_grant_refused_after_the_exchange_whose_revocation_fails_stores_nothing_and_fails_with_revoke_failed() {
            let r = rig().await;
            r.fake.script(|s| {
                s.revoke_status = 503;
                s.fault = Fault::BadSignature;
            });
            assert_eq!(r.sign_in().await, Err((SignInError::IdTokenInvalid, true)));
            r.fake.script(|s| s.fault = Fault::None);
            let (mut steps, url) = r.begin().await;
            *r.adm.refuse.lock().unwrap() = Some(LoginRefusal::SandboxFailed);
            r.fake.approve(&url).await;
            assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Refused(LoginRefusal::SandboxFailed), true)));
            *r.adm.refuse.lock().unwrap() = None;
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(last_asked(&r), PLACEHOLDER, "nothing was stored");
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Err(SignOutError::RevokeFailed));
            r.fake.script(|s| s.sub = "user-b".into());
            assert_eq!(r.sign_in().await, Err((SignInError::OtherAccount, true)));
            assert_eq!(r.broker.login_state(), LoginState::SignedOut);
            assert_eq!(r.fake.seen("/oauth/revoke").len(), 4);
        }
    }
}

mod storage {
    use super::*;

    fn files(dir: &Path) -> Vec<PathBuf> {
        let mut out = vec![];
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                out.extend(files(&path));
            } else {
                out.push(path);
            }
        }
        out
    }

    /// The names of the files under `dir` that hold `needle`'s bytes.
    pub(super) fn holders(dir: &Path, needle: &str) -> Vec<String> {
        let mut out: Vec<String> = files(dir)
            .into_iter()
            .filter(|f| std::fs::read(f).unwrap_or_default().windows(needle.len()).any(|w| w == needle.as_bytes()))
            .map(|f| f.strip_prefix(dir).unwrap().display().to_string())
            .collect();
        out.sort();
        out
    }

    pub(super) fn column(db: &Path, name: &str) -> rusqlite::types::Value {
        let conn = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        conn.query_row(&format!("SELECT {name} FROM chatgpt_login WHERE id = 1"), [], |r| r.get(0)).unwrap()
    }

    pub(super) fn set_column(db: &Path, name: &str, value: &str) {
        let conn = rusqlite::Connection::open(db).unwrap();
        conn.execute(&format!("UPDATE chatgpt_login SET {name} = ?1 WHERE id = 1"), [value]).unwrap();
    }

    pub(super) fn text(v: &str) -> rusqlite::types::Value {
        rusqlite::types::Value::Text(v.into())
    }

    /// The access, refresh and ID token of the newest exchange.
    pub(super) fn newest(r: &Rig) -> [String; 3] {
        let tokens = r.fake.tokens();
        tokens[tokens.len() - 3..].to_vec().try_into().unwrap()
    }

    #[tokio::test]
    async fn only_the_refresh_token_is_stored_in_login_sqlite_and_no_id_token_subject_or_email() {
        let mut r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        let [access, refresh, id_token] = newest(&r);
        assert_eq!(holders(r.dir.path(), &refresh), ["login.sqlite"]);
        for kept_out in [access.as_str(), id_token.as_str(), "user-a", EMAIL] {
            assert_eq!(holders(r.dir.path(), kept_out), Vec::<String>::new(), "{kept_out} is stored");
        }
        r.restart().await;
        assert_eq!(listing(&r.broker), UNLISTED);
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(r.fake.seen("/oauth/revoke")[0].params["token"], refresh, "the stored token is the refresh token");
    }

    #[tokio::test]
    async fn login_sqlite_is_mode_0600_with_a_rollback_journal_and_secure_delete_on() {
        use std::os::unix::fs::PermissionsExt;
        let r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        let [_, refresh, _] = newest(&r);
        assert_eq!(std::fs::metadata(r.login_db()).unwrap().permissions().mode() & 0o777, 0o600);
        let header = std::fs::read(r.login_db()).unwrap();
        assert_eq!((header[18], header[19]), (1, 1), "the file format's legacy rollback journal, not WAL");
        assert!(!r.dir.path().join("login.sqlite-wal").exists());
        assert_eq!(holders(r.dir.path(), &refresh), ["login.sqlite"]);
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(holders(r.dir.path(), &refresh), Vec::<String>::new(), "no freed cell keeps it");
        assert_eq!(column(&r.login_db(), "refresh"), rusqlite::types::Value::Null);
    }

    #[tokio::test]
    async fn after_a_grant_write_and_after_sign_out_no_byte_of_the_old_refresh_token_is_in_login_sqlite_a_journal_node_sqlite_wal_or_shm() {
        let r = rig().await;
        let _node = alethio_node::outbox::open_db(&r.dir.path().join("node.sqlite")).unwrap();
        assert_eq!(r.sign_in().await, Ok(()));
        let [_, first, _] = newest(&r);
        assert_eq!(holders(r.dir.path(), &first), ["login.sqlite"]);
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(holders(r.dir.path(), &first), Vec::<String>::new(), "after sign-out");
        assert_eq!(r.sign_in().await, Ok(()));
        let [_, second, _] = newest(&r);
        assert_eq!(holders(r.dir.path(), &first), Vec::<String>::new(), "after the next grant write");
        assert_eq!(holders(r.dir.path(), &second), ["login.sqlite"]);
        let names: Vec<String> = files(r.dir.path()).iter().map(|f| f.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert!(names.iter().any(|n| n == "node.sqlite-wal") && names.iter().any(|n| n == "node.sqlite-shm"), "{names:?}");
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(holders(r.dir.path(), &second), Vec::<String>::new());
    }

    #[tokio::test]
    async fn consent_at_is_stored_and_survives_a_restart() {
        let mut r = rig().await;
        let before = time::OffsetDateTime::now_utc().unix_timestamp();
        assert_eq!(r.sign_in().await, Ok(()));
        let after = time::OffsetDateTime::now_utc().unix_timestamp();
        let rusqlite::types::Value::Integer(at) = column(&r.login_db(), "consent_at") else { panic!("consent_at is stored") };
        assert!((before..=after).contains(&at), "{before} <= {at} <= {after}");
        r.restart().await;
        assert_eq!(listing(&r.broker), UNLISTED);
        assert_eq!(column(&r.login_db(), "consent_at"), rusqlite::types::Value::Integer(at));
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(column(&r.login_db(), "consent_at"), rusqlite::types::Value::Null, "it goes with the grant");
    }

    #[tokio::test]
    async fn expired_and_reregister_survive_a_restart_and_a_sign_in_from_reregister_forgets_the_client_id() {
        let mut r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        set_column(&r.login_db(), "status", "expired");
        r.restart().await;
        assert_eq!((r.broker.login_state(), r.broker.on()), (LoginState::Expired, true));
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.authorizes()[1].params["client_id"], "oaiapp_fake1", "expired keeps the client id");
        assert_eq!(column(&r.login_db(), "status"), text("ok"));

        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        r.fake.script(|s| s.token_error = Some("invalid_client".into()));
        assert_eq!(r.sign_in().await, Err((exchange("invalid_client"), false)));
        r.fake.script(|s| s.token_error = None);
        assert_eq!(column(&r.login_db(), "status"), text("reregister"));
        r.restart().await;
        assert_eq!((r.broker.login_state(), r.broker.on()), (LoginState::Expired, true));
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.authorizes()[3].params["client_id"], PLACEHOLDER, "reregister registers again");
        assert_eq!(column(&r.login_db(), "client_id"), text("oaiapp_fake2"));

        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        r.fake.script(|s| s.token_error = Some("invalid_client".into()));
        assert_eq!(r.sign_in().await, Err((exchange("invalid_client"), false)));
        r.restart().await;
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(column(&r.login_db(), "client_id"), rusqlite::types::Value::Null, "a sign-out from reregister drops the refused id");
        assert_eq!(r.broker.login_state(), LoginState::SignedOut);
    }

    #[tokio::test]
    async fn not_eligible_survives_a_restart_and_makes_no_refresh() {
        let mut r = rig().await;
        r.fake.script(|s| s.scope = "openid offline_access".into());
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(column(&r.login_db(), "status"), text("not_eligible"));
        r.restart().await;
        assert_eq!((r.broker.login_state(), r.broker.on(), r.broker.grant()), (LoginState::NotEligible, true, GrantPresence::Stored(StorageKind::Plain)));
        assert_eq!(r.broker.check().await, LoginState::NotEligible);
        assert_eq!(r.fake.seen("/oauth/token").len(), 1, "only the sign-in's exchange");
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        r.assert_revoked_last("oaiapp_fake1");
    }

    #[tokio::test]
    async fn grant_reads_none_stored_with_its_kind_or_unreadable_for_a_corrupt_row() {
        let mut r = rig().await;
        assert_eq!(r.broker.grant(), GrantPresence::None);
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.broker.grant(), GrantPresence::Stored(StorageKind::Plain));
        r.restart().await;
        assert_eq!(r.broker.grant(), GrantPresence::Stored(StorageKind::Plain));
        set_column(&r.login_db(), "storage", "rot13");
        r.restart().await;
        assert_eq!((r.broker.grant(), r.broker.login_state(), r.broker.on()), (GrantPresence::Unreadable, LoginState::Unavailable, true));
        assert_eq!(r.refused().await, LoginRefusal::AlreadySignedIn);
        set_column(&r.login_db(), "storage", "plain");
        r.restart().await;
        assert_eq!(r.broker.grant(), GrantPresence::Stored(StorageKind::Plain));
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(r.broker.grant(), GrantPresence::None);
        std::fs::write(r.login_db(), b"not a database, only junk bytes of the right sort of length......................................").unwrap();
        r.restart().await;
        assert_eq!((r.broker.grant(), r.broker.login_state(), r.broker.on()), (GrantPresence::Unreadable, LoginState::Unavailable, true));
    }

    #[tokio::test]
    async fn each_token_is_added_to_the_redactor_before_its_first_use_at_boot_sign_in_and_refresh() {
        let mut r = rig().await;
        let scrubbed = |redactor: &Redactor, t: &str| redactor.text(&format!("a {t} b")).0 == format!("a {} b", alethio_node::redact::SECRET);
        assert_eq!(r.sign_in().await, Ok(()));
        let [access, refresh, id_token] = newest(&r);
        for t in [&access, &refresh, &id_token] {
            assert!(scrubbed(&r.redactor, t), "sign-in gave the redactor {t}");
        }
        r.restart().await;
        assert!(scrubbed(&r.redactor, &refresh), "boot gave the new redactor the stored refresh token");
        assert!(!scrubbed(&r.redactor, &access), "and nothing it does not hold");
        r.broker.check().await;
        assert_eq!(r.fake.refreshes().len(), 1);
        let tokens = r.fake.tokens();
        let [access, refresh] = [&tokens[tokens.len() - 2], &tokens[tokens.len() - 1]];
        assert_eq!(column(&r.login_db(), "refresh"), rusqlite::types::Value::Blob(refresh.clone().into_bytes()), "the refresh committed");
        for t in [access, refresh] {
            assert!(scrubbed(&r.redactor, t), "the refresh gave the redactor {t}");
        }
    }

    #[test]
    fn no_file_but_logins_chatgpt_rs_names_login_sqlite_or_chatgpt_login() {
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            let skip = ["node_modules", "target", "tests", "dist", "build", "fixtures"];
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                if path.is_dir() {
                    if !skip.contains(&name.as_str()) && !name.starts_with('.') {
                        walk(&path, out);
                    }
                } else if ["rs", "ts", "tsx", "js", "mjs", "sh", "json", "html"].iter().any(|e| name.ends_with(&format!(".{e}"))) {
                    out.push(path);
                }
            }
        }
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().unwrap();
        let mut sources = vec![];
        for top in ["apps", "packages"] {
            walk(&root.join(top), &mut sources);
        }
        assert!(sources.len() > 100, "the walk found the sources: {}", sources.len());
        let naming: Vec<String> = sources
            .iter()
            .filter(|f| std::fs::read_to_string(f).is_ok_and(|s| s.contains("login.sqlite") || s.contains("chatgpt_login")))
            .map(|f| f.strip_prefix(&root).unwrap().display().to_string())
            .collect();
        assert_eq!(naming, ["apps/node/src/logins/chatgpt.rs"]);
    }

    const NODE_LOG: &str = "BROKER_NODE_LOG";

    /// In the parent, runs `test` again in a child process of this binary whose stderr, the
    /// node log, is a file, and returns `None` once the child passed. In the child, returns
    /// that file, which the test reads back itself, so no token leaves the child.
    pub(super) fn node_log_in_child(test: &str) -> Option<PathBuf> {
        if let Some(log) = std::env::var_os(NODE_LOG) {
            return Some(log.into());
        }
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("stderr");
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--nocapture", "--test-threads", "1"])
            .env(NODE_LOG, &log)
            .stderr(std::fs::File::create(&log).unwrap())
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success() && stdout.contains("1 passed"), "child: {stdout}{}", std::fs::read_to_string(&log).unwrap_or_default());
        None
    }

    #[tokio::test]
    async fn no_fake_token_appears_in_the_node_log_or_any_event() {
        let Some(log) = node_log_in_child("storage::no_fake_token_appears_in_the_node_log_or_any_event") else { return };
        let mut r = rig().await;
        let mut events = vec![];
        let mut changes = r.broker.changes();
        for fault in [Fault::BadSignature, Fault::None] {
            r.fake.script(|s| s.fault = fault);
            let (mut steps, url) = r.begin().await;
            events.push(url.clone());
            r.fake.approve(&url).await;
            events.push(format!("{:?}", outcome(next(&mut steps).await)));
            events.push(format!("{:?}", *changes.borrow_and_update()));
        }
        r.fake.script(|s| s.fault = Fault::None);
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(r.sign_in().await, Ok(()));
        r.restart().await;
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        let printed = std::fs::read_to_string(log).unwrap();
        assert!(printed.contains("GAP grant_plaintext_same_uid"), "the log was captured: {printed}");
        let tokens = r.fake.tokens();
        assert_eq!(tokens.len(), 9);
        for t in &tokens {
            assert!(!printed.contains(t.as_str()), "the node log holds a token");
            assert!(events.iter().all(|e| !e.contains(t.as_str())), "an event holds a token");
        }
    }

    mod keys {
        use super::*;
        use rusqlite::types::Value::{Blob, Integer, Null};

        async fn within<F: Future>(what: &str, f: F) -> F::Output {
            tokio::time::timeout(Duration::from_secs(1), f).await.unwrap_or_else(|_| panic!("{what} waited"))
        }

        #[tokio::test]
        async fn the_wrapped_path_stores_ciphertext_only_and_the_plain_path_prints_gap_grant_plaintext_same_uid() {
            let test = "storage::keys::the_wrapped_path_stores_ciphertext_only_and_the_plain_path_prints_gap_grant_plaintext_same_uid";
            let Some(log) = node_log_in_child(test) else { return };
            let mut r = rig_with(wrapped()).await;
            assert_eq!(r.sign_in().await, Ok(()));
            let [_, refresh, _] = newest(&r);
            assert_eq!(holders(r.dir.path(), &refresh), Vec::<String>::new(), "no file holds it");
            assert_eq!(column(&r.login_db(), "storage"), text("wrapped"));
            let Blob(sealed) = column(&r.login_db(), "refresh") else { panic!("a blob") };
            assert_eq!(sealed.len(), 12 + refresh.len() + 16, "a nonce, the ciphertext and the tag");
            assert_eq!(r.broker.grant(), GrantPresence::Stored(StorageKind::Wrapped));
            r.restart().await;
            assert_eq!(listing(&r.broker), UNLISTED);
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            assert_eq!(r.fake.seen("/oauth/revoke")[0].params["token"], refresh, "the key opened the stored token");
            assert!(!std::fs::read_to_string(&log).unwrap().contains("GAP grant_plaintext_same_uid"), "the wrapped path is no GAP");

            let r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            let [_, refresh, _] = newest(&r);
            assert_eq!(holders(r.dir.path(), &refresh), ["login.sqlite"]);
            assert_eq!(std::fs::read_to_string(&log).unwrap().matches("GAP grant_plaintext_same_uid\n").count(), 1);
        }

        #[tokio::test]
        async fn a_wrapped_row_is_never_rewritten_plain() {
            let mut r = rig_with(wrapped()).await;
            assert_eq!(r.sign_in().await, Ok(()));
            let sealed = column(&r.login_db(), "refresh");
            r.restart_as(config(|_| {})).await;
            assert_eq!((r.broker.login_state(), r.broker.detail()), (LoginState::Unavailable, Some(LoginDetail::KeyGone)), "a plain build cannot read it");
            assert_eq!(r.broker.grant(), GrantPresence::Stored(StorageKind::Wrapped));
            assert_eq!(r.refused().await, LoginRefusal::AlreadySignedIn);
            assert_eq!(r.broker.check().await, LoginState::Unavailable);
            assert_eq!((column(&r.login_db(), "storage"), column(&r.login_db(), "refresh")), (text("wrapped"), sealed));
            r.restart_as(wrapped()).await;
            assert_eq!(listing(&r.broker), UNLISTED, "the wrapping build reads it intact");

            let mut r = rig().await;
            assert_eq!(r.sign_in().await, Ok(()));
            r.restart_as(wrapped()).await;
            assert_eq!((listing(&r.broker), r.broker.grant()), (UNLISTED, GrantPresence::Stored(StorageKind::Plain)), "a wrapping build reads a plain row");
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(column(&r.login_db(), "storage"), text("wrapped"), "and wraps its next grant write");
        }

        #[tokio::test]
        async fn a_locked_denied_or_missing_key_reads_unavailable_and_keeps_the_row_with_detail_locked_or_key_gone() {
            let mut r = rig_with(wrapped()).await;
            assert_eq!(r.sign_in().await, Ok(()));
            let sealed = column(&r.login_db(), "refresh");
            let cases = [("locked or denied", KeyError::Locked, LoginDetail::Locked), ("missing", KeyError::Gone, LoginDetail::KeyGone)];
            for (why, key, detail) in cases {
                r.keys.answer(Some(key));
                r.restart().await;
                let seen = (r.broker.login_state(), r.broker.detail(), r.broker.on(), r.broker.grant());
                assert_eq!(seen, (LoginState::Unavailable, Some(detail), true, GrantPresence::Stored(StorageKind::Wrapped)), "{why}");
                assert_eq!(r.broker.check().await, LoginState::Unavailable, "{why}");
                assert_eq!(column(&r.login_db(), "refresh"), sealed, "{why}: the row is kept");
            }
            assert!(r.fake.seen("/oauth/revoke").is_empty());
            r.keys.answer(None);
            r.restart().await;
            assert_eq!(listing(&r.broker), UNLISTED);
        }

        /// B1b's item, with the half B1c adds: after one refresh and one models fetch.
        #[tokio::test]
        async fn a_check_that_reads_the_key_again_goes_to_signed_in() {
            let mut r = rig_with(wrapped()).await;
            assert_eq!(r.sign_in().await, Ok(()));
            let [_, refresh, _] = newest(&r);
            r.keys.answer(Some(KeyError::Locked));
            r.restart().await;
            assert_eq!(r.broker.check().await, LoginState::Unavailable);
            assert_eq!(r.broker.detail(), Some(LoginDetail::Locked));
            let fetched = r.fake.seen("/v1/models").len();
            r.keys.answer(None);
            assert_eq!(r.broker.check().await, LoginState::SignedIn);
            assert_eq!(r.fake.seen("/v1/models").len(), fetched + 1, "one models fetch");
            assert_eq!((r.broker.detail(), r.broker.grant()), (None, GrantPresence::Stored(StorageKind::Wrapped)));
            assert_eq!(r.redactor.text(&refresh).0, alethio_node::redact::SECRET, "the opened token went to the redactor");
            let refreshes = r.fake.refreshes();
            assert_eq!((refreshes.len(), refreshes[0].params["refresh_token"].as_str()), (1, refresh.as_str()), "one refresh, with the opened token");
            assert_eq!((column(&r.login_db(), "storage"), column(&r.login_db(), "generation")), (text("wrapped"), rusqlite::types::Value::Integer(2)));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            assert_eq!(&r.fake.seen("/oauth/revoke")[0].params["token"], r.fake.refresh_tokens().last().unwrap(), "the refreshed token, unwrapped");

            assert_eq!(r.sign_in().await, Ok(()));
            r.keys.answer(Some(KeyError::Locked));
            r.restart().await;
            r.keys.answer(Some(KeyError::Gone));
            assert_eq!(r.broker.check().await, LoginState::Unavailable);
            assert_eq!(r.broker.detail(), Some(LoginDetail::KeyGone), "a check that finds the item gone");
        }

        #[tokio::test]
        async fn a_key_store_that_blocks_past_the_deadline_reads_locked_and_holds_neither_the_gate_nor_the_state_mutex() {
            let r = rig_with(wrapped()).await;
            assert_eq!(r.sign_in().await, Ok(()));
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
            assert_eq!(r.sign_in().await, Ok(()));
            let booting = new_broker(r.dir.path(), &r.fake.url, wrapped(), Arc::default(), &r.keys);
            let signing = rig_with_keys(wrapped(), r.keys.clone()).await;
            r.keys.blocked.store(true, std::sync::atomic::Ordering::SeqCst);
            let begun = std::time::Instant::now();
            let (boot, signed, ()) = tokio::join!(booting.start(), signing.sign_in(), async {
                tokio::time::sleep(Duration::from_millis(500)).await;
                let gate = tokio::sync::Mutex::new(());
                let guard = LaunchGuard(gate.lock().await);
                let begin = booting.begin_sign_out(SignOutOpts::default(), &guard);
                assert_eq!(within("sign-out during the boot's key read", begin).await.err(), Some(SignOutError::Busy));
                assert_eq!((booting.login_state(), booting.on(), booting.grant()), (LoginState::Unavailable, true, GrantPresence::Unreadable));
                assert_eq!(signing.fake.seen("/jwks").len(), 1, "the attempt reached its commit");
                assert_eq!(signing.adm.admits(), 1, "the commit reads the key before admit takes the gate");
                assert!(signing.adm.gate.try_lock().is_ok(), "the gate is free");
                assert_eq!(within("a second sign-in", signing.refused()).await, LoginRefusal::Busy, "the state mutex is free");
            });
            r.keys.blocked.store(false, std::sync::atomic::Ordering::SeqCst);
            let waited = begun.elapsed();
            assert!(waited >= Duration::from_secs(10) && waited < Duration::from_secs(15), "{waited:?}");
            assert_eq!(boot, GrantPresence::Stored(StorageKind::Wrapped));
            assert_eq!((booting.login_state(), booting.detail()), (LoginState::Unavailable, Some(LoginDetail::Locked)));
            assert_eq!(signed, Err((SignInError::Refused(LoginRefusal::Locked), false)));
            signing.assert_revoked_last("oaiapp_fake1");
            assert_eq!((signing.broker.login_state(), column(&signing.login_db(), "refresh")), (LoginState::SignedOut, Null));
        }

        #[tokio::test]
        async fn a_wrapped_ciphertext_copied_from_another_row_or_generation_fails_to_open() {
            let keys = Arc::<FakeKeys>::default();
            let (mut a, mut b) = (rig_with_keys(wrapped(), keys.clone()).await, rig_with_keys(wrapped(), keys).await);
            assert_eq!(a.sign_in().await, Ok(()));
            assert_eq!(b.sign_in().await, Ok(()));
            let (a_sealed, b_sealed) = (column(&a.login_db(), "refresh"), column(&b.login_db(), "refresh"));
            let set = |r: &Rig, v: &rusqlite::types::Value, generation: i64| {
                let conn = rusqlite::Connection::open(r.login_db()).unwrap();
                conn.execute("UPDATE chatgpt_login SET refresh = ?1, generation = ?2 WHERE id = 1", rusqlite::params![v, generation]).unwrap();
            };
            set(&b, &a_sealed, 1);
            b.restart().await;
            assert_eq!((b.broker.grant(), b.broker.login_state()), (GrantPresence::Unreadable, LoginState::Unavailable), "another node's row, same key");
            set(&b, &b_sealed, 2);
            b.restart().await;
            assert_eq!(b.broker.grant(), GrantPresence::Unreadable, "another generation");
            set(&b, &b_sealed, 1);
            b.restart().await;
            assert_eq!((b.broker.grant(), b.broker.login_state()), (GrantPresence::Stored(StorageKind::Wrapped), UNLISTED.0));
            a.restart().await;
            assert_eq!(listing(&a.broker), UNLISTED);
            assert_eq!(column(&a.login_db(), "generation"), Integer(1));
        }

        #[test]
        fn the_keychain_is_reached_only_through_key_store_and_every_test_uses_its_fake() {
            fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
                for entry in std::fs::read_dir(dir).unwrap().flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        rust_files(&path, out);
                    } else if path.extension().is_some_and(|e| e == "rs") {
                        out.push(path);
                    }
                }
            }
            let node = Path::new(env!("CARGO_MANIFEST_DIR"));
            let mut files = vec![];
            rust_files(&node.join("src"), &mut files);
            rust_files(&node.join("tests"), &mut files);
            let naming = |needle: &str| -> Vec<String> {
                let mut found: Vec<String> = files
                    .iter()
                    .filter(|f| std::fs::read_to_string(f).unwrap().contains(needle))
                    .map(|f| f.strip_prefix(node).unwrap().display().to_string())
                    .collect();
                found.sort();
                found
            };
            assert_eq!(naming(concat!("security", "_framework")), ["src/logins/chatgpt.rs", "src/logins/chatgpt/keys.rs"]);
            let broker_rs = std::fs::read_to_string(node.join("src/logins/chatgpt.rs")).unwrap();
            let tests_start = broker_rs.find("#[cfg(test)]
mod storage").unwrap();
            assert!(broker_rs.find(concat!("security", "_framework")).unwrap() > tests_start, "chatgpt.rs names it only in the Keychain's own test");
            let main_rs = std::fs::read_to_string(node.join("src/main.rs")).unwrap();
            assert!(!main_rs.contains("#[cfg(test)]"), "main.rs, where the real items are made, has no tests");
            assert_eq!(naming(concat!("Keychain", "::grant(")), ["src/main.rs"], "the node itself, never a test");
            for file in [concat!("Keychain", "::in_file("), concat!("Keychain", "::cloudflare_in_file(")] {
                assert_eq!(naming(file), ["src/logins/chatgpt.rs"], "{file}: the Keychain's own tests, on a keychain file they made");
                assert!(broker_rs.find(file).unwrap() > tests_start, "{file} only in chatgpt.rs's tests");
            }
            let not_a_test_build = r#"#[cfg(not(any(test, feature = "test-auto-allow", feature = "test-fake-upstream")))]"#;
            let keys_rs = std::fs::read_to_string(node.join("src/logins/chatgpt/keys.rs")).unwrap();
            let constructors: Vec<usize> = keys_rs.match_indices(concat!("pub fn ", "cloudflare(")).map(|(i, _)| i).collect();
            assert_eq!(constructors.len(), 2, "the Cloudflare item's constructor, on macOS and off it");
            for at in constructors {
                assert!(keys_rs[..at].trim_end().ends_with(not_a_test_build), "every Cloudflare item constructor is compiled out of test builds");
            }
            assert_eq!(naming(concat!("Keychain", "::cloudflare(")), ["src/main.rs"], "the node itself, never a test");
            let items: Vec<&str> = main_rs.split("\n}\n").filter(|f| f.contains(concat!("Keychain", "::cloudflare("))).collect();
            assert_eq!(items.len(), 1, "one item of main.rs makes the Cloudflare item");
            let made_in = items[0].find(&format!("{not_a_test_build}\nfn {}() ", "cloudflare_keys")).expect("main.rs's non-test cloudflare_keys makes it");
            let mut lines = items[0][made_in..].lines().skip(2);
            assert!(lines.all(|l| l.starts_with("    ")), "the Cloudflare item is made only inside that function's body: {}", items[0]);
            assert_eq!(items[0][made_in..].matches(concat!("Keychain", "::cloudflare(")).count(), 1);
            assert_eq!(naming(concat!("cloudflare_keys", "(")), ["src/main.rs"], "only the node's own main picks the Cloudflare key store");
            let brokers = naming(concat!("ChatgptBroker", "::new("));
            assert_eq!(brokers, ["src/logins/chatgpt.rs", "src/main.rs", "tests/broker.rs", "tests/broker_crash.rs", "tests/common/logins.rs", "tests/secret_refresh.rs"]);
            for f in brokers.iter().filter(|f| *f != "src/main.rs") {
                let text = std::fs::read_to_string(node.join(f)).unwrap();
                let calls: Vec<&str> = text.lines().filter(|l| l.contains(concat!("ChatgptBroker", "::new("))).collect();
                assert!(!calls.is_empty() && calls.iter().all(|l| !l.contains("Keychain")), "{f} builds every broker on a fake: {calls:?}");
            }
        }
    }
}

mod signout {
    use super::*;
    use rusqlite::types::Value::{Blob, Integer, Null};
    use storage::{column, newest, set_column, text};

    async fn begin(broker: &ChatgptBroker, o: SignOutOpts) -> Result<alethio_node::logins::chatgpt::SignOutTicket, SignOutError> {
        let gate = tokio::sync::Mutex::new(());
        let guard = LaunchGuard(gate.lock().await);
        broker.begin_sign_out(o, &guard).await
    }

    const ANYWAY: SignOutOpts = SignOutOpts { forget_registration: false, without_revoking: true };
    const FORGET: SignOutOpts = SignOutOpts { forget_registration: true, without_revoking: false };

    /// Signed in once, then `invalid_client` on the saved id: `Expired { reregister: true }`.
    async fn reregister(r: &Rig) {
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        r.fake.script(|s| s.token_error = Some("invalid_client".into()));
        assert_eq!(r.sign_in().await, Err((exchange("invalid_client"), false)));
        r.fake.script(|s| s.token_error = None);
        assert_eq!(r.broker.login_state(), LoginState::Expired);
    }

    fn revokes(r: &Rig) -> usize {
        r.fake.seen("/oauth/revoke").len()
    }

    #[tokio::test]
    async fn on_login_state_grant_and_sign_out_offered_follow_the_state_table_in_every_state() {
        use GrantPresence::{Stored, Unreadable};
        use LoginState::{Expired, NotEligible, SignedIn, SignedOut, Unavailable};
        let read = |b: &ChatgptBroker| (b.login_state(), b.on(), b.grant(), b.sign_out_offered(), b.detail());
        let none = GrantPresence::None;
        let mut r = rig().await;
        let loading = new_broker(r.dir.path(), &r.fake.url, r.cfg, Arc::default(), &r.keys);
        assert_eq!(read(&loading), (Unavailable, true, Unreadable, true, None), "not yet loaded at boot");
        assert_eq!(read(&r.broker), (SignedOut, false, none, false, None), "signed_out");
        let (mut steps, _) = r.begin().await;
        assert_eq!(read(&r.broker), (SignedOut, true, none, false, None), "signing_in from signed_out");
        r.broker.cancel().await;
        next(&mut steps).await;
        drop(steps);
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(read(&r.broker), (SignedIn, true, Stored(StorageKind::Plain), true, None), "signed_in");
        let ticket = begin(&r.broker, SignOutOpts::default()).await.ok().unwrap();
        assert_eq!(read(&r.broker), (SignedOut, true, Stored(StorageKind::Plain), false, None), "signing_out");
        assert_eq!(r.broker.finish_sign_out(ticket).await, Ok(()));
        r.fake.script(|s| s.token_error = Some("invalid_client".into()));
        assert_eq!(r.sign_in().await, Err((exchange("invalid_client"), false)));
        r.fake.script(|s| s.token_error = None);
        assert_eq!(read(&r.broker), (Expired, true, none, true, None), "expired");
        let (mut steps, _) = r.begin().await;
        assert_eq!(read(&r.broker), (Expired, true, none, false, None), "signing_in from expired");
        r.broker.cancel().await;
        next(&mut steps).await;
        drop(steps);
        r.fake.script(|s| s.scope = "openid offline_access".into());
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(read(&r.broker), (NotEligible, true, Stored(StorageKind::Plain), true, None), "not_eligible");
        set_column(&r.login_db(), "storage", "rot13");
        r.restart().await;
        assert_eq!(read(&r.broker), (Unavailable, true, Unreadable, true, None), "row unreadable");

        let mut r = rig_with(wrapped()).await;
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(read(&r.broker), (SignedIn, true, Stored(StorageKind::Wrapped), true, None), "signed_in, wrapped");
        r.keys.answer(Some(KeyError::Locked));
        r.restart().await;
        assert_eq!(read(&r.broker), (Unavailable, true, Stored(StorageKind::Wrapped), true, Some(LoginDetail::Locked)), "locked");
        r.keys.answer(Some(KeyError::Gone));
        r.restart().await;
        assert_eq!(read(&r.broker), (Unavailable, true, Stored(StorageKind::Wrapped), true, Some(LoginDetail::KeyGone)), "locked, gone");
    }

    #[tokio::test]
    async fn sign_out_from_signed_out_or_expired_revokes_nothing_and_with_forget_registration_forgets_the_registration_and_the_account() {
        let r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(revokes(&r), 1);
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!((revokes(&r), column(&r.login_db(), "client_id")), (1, text("oaiapp_fake1")), "signed_out changes nothing");
        assert_eq!(sign_out(&r.broker, FORGET).await, Ok(()));
        assert_eq!((revokes(&r), column(&r.login_db(), "client_id"), column(&r.login_db(), "account")), (1, Null, Null));
        r.fake.script(|s| s.sub = "user-b".into());
        assert_eq!(r.sign_in().await, Ok(()), "another account, once the binding is forgotten");
        assert_eq!(r.authorizes().last().unwrap().params["client_id"], PLACEHOLDER);

        let r = rig().await;
        reregister(&r).await;
        let revoked = revokes(&r);
        assert_eq!(sign_out(&r.broker, FORGET).await, Ok(()));
        assert_eq!(revokes(&r), revoked, "expired holds no token");
        assert_eq!((column(&r.login_db(), "client_id"), column(&r.login_db(), "account")), (Null, Null));
        r.fake.script(|s| s.sub = "user-b".into());
        assert_eq!(r.sign_in().await, Ok(()));
    }

    #[tokio::test]
    async fn sign_out_from_expired_moves_to_signed_out_and_on_turns_false() {
        let mut r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        set_column(&r.login_db(), "status", "expired");
        r.restart().await;
        assert_eq!((r.broker.login_state(), r.broker.on()), (LoginState::Expired, true));
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!((r.broker.login_state(), r.broker.on()), (LoginState::SignedOut, false));
        assert_eq!((revokes(&r), column(&r.login_db(), "status"), column(&r.login_db(), "client_id")), (1, text("ok"), text("oaiapp_fake1")));
        r.restart().await;
        assert_eq!(r.broker.login_state(), LoginState::SignedOut);
    }

    #[tokio::test]
    async fn while_the_key_is_only_locked_sign_out_answers_locked_and_deletes_nothing_until_without_revoking_which_is_ignored_in_every_other_state() {
        let mut r = rig_with(wrapped()).await;
        assert_eq!(r.sign_in().await, Ok(()));
        let sealed = column(&r.login_db(), "refresh");
        r.keys.answer(Some(KeyError::Locked));
        r.restart().await;
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Err(SignOutError::Locked));
        assert_eq!(sign_out(&r.broker, FORGET).await, Err(SignOutError::Locked));
        assert_eq!((r.broker.detail(), column(&r.login_db(), "refresh")), (Some(LoginDetail::Locked), sealed), "nothing deleted");
        assert_eq!(sign_out(&r.broker, ANYWAY).await, Err(SignOutError::RevokeFailed));
        assert_eq!((r.broker.login_state(), r.broker.on(), column(&r.login_db(), "refresh")), (LoginState::SignedOut, false, Null));
        assert_eq!((revokes(&r), column(&r.login_db(), "client_id")), (0, text("oaiapp_fake1")), "deleted unrevoked, registration kept");

        let r = rig().await;
        assert_eq!(sign_out(&r.broker, ANYWAY).await, Ok(()), "signed_out");
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(sign_out(&r.broker, ANYWAY).await, Ok(()), "signed_in revokes as usual");
        r.assert_revoked_last("oaiapp_fake1");
        reregister(&r).await;
        assert_eq!(sign_out(&r.broker, ANYWAY).await, Ok(()), "expired");
        r.fake.script(|s| s.scope = "openid offline_access".into());
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(sign_out(&r.broker, ANYWAY).await, Ok(()), "not_eligible revokes as usual");
        r.assert_revoked_last("oaiapp_fake2");
    }

    #[tokio::test]
    async fn a_build_that_cannot_read_a_wrapped_row_is_locked_gone_and_its_sign_out_reports_revoke_failed() {
        for (why, missing, build) in [("plain build", None, config(|_| {})), ("key item gone", Some(KeyError::Gone), wrapped())] {
            let mut r = rig_with(wrapped()).await;
            assert_eq!(r.sign_in().await, Ok(()));
            r.keys.answer(missing);
            r.restart_as(build).await;
            assert_eq!(r.broker.detail(), Some(LoginDetail::KeyGone), "{why}");
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Err(SignOutError::RevokeFailed), "{why}");
            assert_eq!((r.broker.login_state(), r.broker.on(), r.broker.detail()), (LoginState::SignedOut, false, None), "{why}");
            assert_eq!((revokes(&r), column(&r.login_db(), "refresh"), column(&r.login_db(), "storage")), (0, Null, Null), "{why}");
            r.keys.answer(None);
            assert_eq!(r.sign_in().await, Ok(()), "{why}: a new sign-in");
            assert_eq!(r.authorizes().last().unwrap().params["client_id"], "oaiapp_fake1", "{why}: the registration was kept");
        }
    }

    #[tokio::test]
    async fn sign_out_during_an_attempt_cancels_it_first() {
        let r = rig().await;
        let (mut steps, _) = r.begin().await;
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Cancelled, false)));
        assert_eq!((r.broker.login_state(), r.broker.on()), (LoginState::SignedOut, false));

        reregister(&r).await;
        let (mut steps, url) = r.begin().await;
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Ok(()));
        assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Cancelled, false)));
        assert_eq!((r.broker.login_state(), r.broker.on()), (LoginState::SignedOut, false), "then acted on the prior expired state");
        assert_eq!(r.fake.approve(&url).await, 0, "the attempt's listener is closed");
        assert_eq!(column(&r.login_db(), "client_id"), Null, "the refused client id went with it");
    }

    #[tokio::test]
    async fn sign_out_during_a_sign_out_is_busy() {
        let r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        let ticket = begin(&r.broker, SignOutOpts::default()).await.ok().unwrap();
        assert_eq!(begin(&r.broker, SignOutOpts::default()).await.err(), Some(SignOutError::Busy));
        assert_eq!(begin(&r.broker, ANYWAY).await.err(), Some(SignOutError::Busy));
        assert_eq!(r.broker.finish_sign_out(ticket).await, Ok(()));
        assert_eq!(revokes(&r), 1);
    }

    #[tokio::test]
    async fn begin_sign_out_makes_no_network_or_keychain_call() {
        let mut r = rig_with(wrapped()).await;
        assert_eq!(r.sign_in().await, Ok(()));
        let (requests, reads) = (r.fake.all_seen().len(), r.keys.calls());
        let ticket = begin(&r.broker, SignOutOpts::default()).await.ok().unwrap();
        assert_eq!((r.fake.all_seen().len(), r.keys.calls()), (requests, reads));
        assert_eq!(r.broker.finish_sign_out(ticket).await, Ok(()));
        assert_eq!((r.fake.all_seen().len(), r.keys.calls()), (requests + 2, reads), "finish fetched the configuration and revoked");

        assert_eq!(r.sign_in().await, Ok(()));
        r.keys.answer(Some(KeyError::Locked));
        r.restart().await;
        let (requests, reads) = (r.fake.all_seen().len(), r.keys.calls());
        assert_eq!(begin(&r.broker, SignOutOpts::default()).await.err(), Some(SignOutError::Locked));
        assert!(begin(&r.broker, ANYWAY).await.is_ok());
        assert_eq!((r.fake.all_seen().len(), r.keys.calls()), (requests, reads), "nor from locked");
    }

    #[tokio::test]
    async fn sign_out_revokes_only_the_refresh_token_with_token_type_hint_then_deletes_and_keeps_the_registration() {
        let r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        let [access, refresh, id_token] = newest(&r);
        r.fake.script(|s| s.revoke_hold_ms = 600);
        let ticket = begin(&r.broker, SignOutOpts::default()).await.ok().unwrap();
        assert_eq!(column(&r.login_db(), "pending_sign_out"), Integer(1), "step 1 marks the row");
        let (finished, ()) = tokio::join!(r.broker.finish_sign_out(ticket), async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert_eq!(revokes(&r), 1, "the revocation is out");
            assert_eq!(column(&r.login_db(), "refresh"), Blob(refresh.clone().into_bytes()), "and the grant is not deleted yet");
        });
        assert_eq!(finished, Ok(()));
        let seen = r.fake.seen("/oauth/revoke");
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].params.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect::<Vec<_>>(), [("client_id", "oaiapp_fake1"), ("token", refresh.as_str()), ("token_type_hint", "refresh_token")]);
        let sent: Vec<String> = r.fake.all_seen().iter().flat_map(|s| s.params.values().cloned()).collect();
        assert!(!sent.contains(&access) && !sent.contains(&id_token), "no other token is sent anywhere");
        assert_eq!((column(&r.login_db(), "refresh"), column(&r.login_db(), "pending_sign_out"), column(&r.login_db(), "client_id")), (Null, Integer(0), text("oaiapp_fake1")));
        r.fake.script(|s| s.revoke_hold_ms = 0);
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.authorizes().last().unwrap().params["client_id"], "oaiapp_fake1");
    }

    #[tokio::test]
    async fn forget_registration_forgets_the_client_id_and_account() {
        let r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        assert!(matches!(column(&r.login_db(), "account"), Blob(a) if a.len() == 32));
        assert_eq!(sign_out(&r.broker, FORGET).await, Ok(()));
        r.assert_revoked_last("oaiapp_fake1");
        assert_eq!((column(&r.login_db(), "client_id"), column(&r.login_db(), "issuer"), column(&r.login_db(), "account")), (Null, Null, Null));
        assert!(matches!(column(&r.login_db(), "host_id"), rusqlite::types::Value::Text(h) if h.starts_with("urn:uuid:")), "the host identity stays");
        r.fake.script(|s| s.sub = "user-b".into());
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.authorizes().last().unwrap().params["client_id"], PLACEHOLDER);
        assert_eq!(r.fake.seen("/oauth/token").last().unwrap().params["client_id"], "oaiapp_fake2");
    }

    #[tokio::test]
    async fn a_failed_revocation_still_deletes_and_reports_revoke_failed() {
        let mut r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        let [_, refresh, _] = newest(&r);
        r.fake.script(|s| s.revoke_status = 503);
        assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Err(SignOutError::RevokeFailed));
        assert_eq!(r.fake.seen("/oauth/revoke")[0].params["token"], refresh);
        assert_eq!((r.broker.login_state(), r.broker.on(), column(&r.login_db(), "refresh")), (LoginState::SignedOut, false, Null));
        r.restart().await;
        assert_eq!(r.broker.login_state(), LoginState::SignedOut);
    }

    #[tokio::test]
    async fn a_sign_out_marked_before_a_crash_finishes_at_start() {
        let mut r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        let [_, refresh, _] = newest(&r);
        assert!(begin(&r.broker, SignOutOpts::default()).await.is_ok(), "marked, then the node stops");
        r.restart().await;
        assert_eq!((r.broker.login_state(), r.broker.on(), r.broker.detail()), (LoginState::SignedOut, false, None));
        assert_eq!(r.fake.seen("/oauth/revoke")[0].params["token"], refresh);
        assert_eq!((column(&r.login_db(), "refresh"), column(&r.login_db(), "pending_sign_out")), (Null, Integer(0)));

        assert_eq!(r.sign_in().await, Ok(()));
        assert!(begin(&r.broker, SignOutOpts::default()).await.is_ok(), "marked, then the node stops");
        set_column(&r.login_db(), "status", "refresh_stopped");
        r.restart().await;
        assert_eq!((r.broker.login_state(), r.broker.detail()), (LoginState::SignedOut, Some(LoginDetail::RevokeFailed)), "unproven");
        assert_eq!(revokes(&r), 2, "still revoked once");
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.broker.detail(), None, "until the next sign-in");

        let mut r = rig_with(wrapped()).await;
        assert_eq!(r.sign_in().await, Ok(()));
        assert!(begin(&r.broker, SignOutOpts::default()).await.is_ok(), "marked, then the node stops");
        r.keys.answer(Some(KeyError::Locked));
        r.restart().await;
        assert_eq!((r.broker.detail(), r.broker.on(), column(&r.login_db(), "pending_sign_out")), (Some(LoginDetail::Locked), true, Integer(1)), "a locked key keeps the marker");
        assert_eq!(revokes(&r), 0);
        r.keys.answer(None);
        assert_eq!(r.broker.check().await, LoginState::SignedOut, "a check that reads the key finishes it");
        assert_eq!((revokes(&r), column(&r.login_db(), "refresh"), column(&r.login_db(), "pending_sign_out")), (1, Null, Integer(0)));
    }
}

mod refresh {
    use super::*;
    use rusqlite::types::Value::{Blob, Integer, Null};
    use storage::{column, text};

    /// No backoff unless a test sets one, and the one retry a second after an unknown outcome.
    pub(super) fn quick(f: impl FnOnce(&mut PlanConfig)) -> &'static PlanConfig {
        config(|c| {
            c.refresh_backoff = RefreshBackoff { first_s: 0, max_s: 0 };
            c.unknown_retry_after_s = 1;
            f(c);
        })
    }

    /// Signed in, then restarted: the grant is stored and no access token is held, so the next
    /// check refreshes.
    pub(super) async fn without_access(cfg: &'static PlanConfig) -> Rig {
        let mut r = rig_with(cfg).await;
        assert_eq!(r.sign_in().await, Ok(()));
        r.restart().await;
        r
    }

    pub(super) fn in_flight(r: &Rig) -> rusqlite::types::Value {
        column(&r.login_db(), "refresh_in_flight")
    }

    pub(super) fn stored(r: &Rig) -> rusqlite::types::Value {
        column(&r.login_db(), "refresh")
    }

    pub(super) fn blob(token: &str) -> rusqlite::types::Value {
        Blob(token.as_bytes().to_vec())
    }

    pub(super) fn sent_tokens(r: &Rig) -> Vec<String> {
        r.fake.refreshes().iter().map(|s| s.params["refresh_token"].clone()).collect()
    }

    pub(super) async fn pause(ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }

    #[tokio::test]
    async fn a_connect_or_tls_failure_is_retried_under_the_backoff() {
        let r = without_access(quick(|c| c.refresh_backoff = RefreshBackoff { first_s: 1, max_s: 4 })).await;
        let first = r.fake.refresh_tokens()[0].clone();
        r.fake.pause();
        r.broker.check().await;
        r.fake.resume().await;
        assert_eq!((r.fake.refreshes().len(), stored(&r), in_flight(&r)), (0, blob(&first), Null), "not sent, and the attempt is cleared");
        r.broker.check().await;
        assert_eq!((r.fake.refreshes().len(), r.broker.detail()), (0, Some(LoginDetail::Backoff)), "the backoff holds the next attempt");
        pause(1100).await;
        r.broker.check().await;
        assert_eq!(sent_tokens(&r), [first], "retried with the same token once the backoff allows");
        assert_eq!((stored(&r), column(&r.login_db(), "generation"), r.broker.detail()), (blob(&r.fake.refresh_tokens()[1]), Integer(2), None));
    }

    #[tokio::test]
    async fn a_connection_dropped_mid_request_is_an_unknown_outcome_and_is_retried_exactly_once() {
        let r = without_access(quick(|_| {})).await;
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Drop { rotated: false }));
        r.broker.check().await;
        assert_eq!(r.fake.refreshes().len(), 1);
        assert!(matches!(in_flight(&r), rusqlite::types::Value::Text(t) if t.starts_with("1 ")), "pending keeps refresh_in_flight: {:?}", in_flight(&r));
        pause(1500).await;
        let first = r.fake.refresh_tokens()[0].clone();
        assert_eq!(sent_tokens(&r), [first.clone(), first], "one retry, with the same token");
        assert_eq!((stored(&r), in_flight(&r)), (blob(&r.fake.refresh_tokens()[1]), Null));
        pause(1500).await;
        assert_eq!(r.fake.refreshes().len(), 2, "exactly once");
    }

    #[tokio::test]
    async fn a_second_unknown_outcome_keeps_the_token_and_backs_off_and_refresh_token_reused_then_expires() {
        let r = without_access(quick(|c| {
            c.after_second_unknown = AfterSecondUnknown::Retry;
            c.refresh_backoff = RefreshBackoff { first_s: 1, max_s: 2 };
        }))
        .await;
        let first = r.fake.refresh_tokens()[0].clone();
        r.fake.script(|s| s.refresh.extend([RefreshAnswer::Drop { rotated: true }, RefreshAnswer::Drop { rotated: false }]));
        r.broker.check().await;
        pause(1500).await;
        assert_eq!(sent_tokens(&r), [first.clone(), first.clone()]);
        assert_eq!((stored(&r), in_flight(&r), column(&r.login_db(), "status")), (blob(&first), Null, text("ok")), "the token is kept");
        r.broker.check().await;
        assert_eq!((r.fake.refreshes().len(), r.broker.detail()), (2, Some(LoginDetail::Backoff)), "and backs off");
        pause(2100).await;
        assert_eq!(r.broker.check().await, LoginState::Expired);
        assert_eq!(sent_tokens(&r), [first.clone(), first.clone(), first], "the fake had rotated it at the first attempt");
        assert_eq!((stored(&r), in_flight(&r), column(&r.login_db(), "status")), (Null, Null, text("expired")));
    }

    #[tokio::test]
    async fn invalid_refresh_token_and_refresh_token_expired_are_terminal() {
        for code in ["invalid_refresh_token", "refresh_token_expired"] {
            let mut r = without_access(quick(|_| {})).await;
            r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Status(400, json!({"error": code}))));
            assert_eq!(r.broker.check().await, LoginState::Expired, "{code}");
            assert_eq!((stored(&r), in_flight(&r), column(&r.login_db(), "status")), (Null, Null, text("expired")), "{code}");
            assert_eq!((r.broker.on(), r.broker.grant()), (true, GrantPresence::None), "{code}");
            r.restart().await;
            assert_eq!(r.broker.login_state(), LoginState::Expired, "{code} survives a restart");
            assert_eq!(r.fake.refreshes().len(), 1, "{code}: no retry");
        }
    }

    #[tokio::test]
    async fn invalid_client_sets_expired_with_reregister() {
        let r = without_access(quick(|_| {})).await;
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Status(401, json!({"error": "invalid_client"}))));
        assert_eq!(r.broker.check().await, LoginState::Expired);
        assert_eq!((stored(&r), in_flight(&r), column(&r.login_db(), "status")), (Null, Null, text("reregister")));
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.authorizes().last().unwrap().params["client_id"], PLACEHOLDER, "the next sign-in registers again");
    }

    #[tokio::test]
    async fn refresh_token_reused_sets_expired_without_a_retry_loop_and_changes_reports_it() {
        let r = without_access(quick(|_| {})).await;
        let mut changes = r.broker.changes();
        changes.mark_unchanged();
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Status(400, json!({"error": "refresh_token_reused"}))));
        r.broker.check().await;
        assert!(changes.has_changed().unwrap());
        assert_eq!(*changes.borrow_and_update(), LoginState::Expired);
        pause(1500).await;
        assert_eq!((r.fake.refreshes().len(), r.broker.check().await), (1, LoginState::Expired), "no retry loop");
    }

    #[tokio::test]
    async fn refresh_attempts_stay_within_the_hourly_cap() {
        let r = rig_with(quick(|c| c.max_refresh_per_hour = 2)).await;
        r.fake.script(|s| s.expires_in = 0);
        assert_eq!(r.sign_in().await, Ok(()));
        for _ in 0..3 {
            r.broker.check().await;
        }
        assert_eq!((r.fake.refreshes().len(), r.broker.detail()), (2, Some(LoginDetail::Backoff)));
        let rusqlite::types::Value::Text(times) = column(&r.login_db(), "refresh_attempts") else { panic!("the attempt times are stored") };
        assert_eq!(times.split(' ').count(), 2);
    }

    #[tokio::test]
    async fn refresh_attempts_stay_within_the_hourly_cap_across_restarts() {
        let mut r = rig_with(quick(|c| c.max_refresh_per_hour = 2)).await;
        r.fake.script(|s| s.expires_in = 0);
        assert_eq!(r.sign_in().await, Ok(()));
        for _ in 0..3 {
            r.restart().await;
            r.broker.check().await;
        }
        assert_eq!((r.fake.refreshes().len(), r.broker.detail()), (2, Some(LoginDetail::Backoff)));
    }

    #[tokio::test]
    async fn another_token_endpoint_4xx_or_an_unparsable_body_is_unavailable_keeps_the_grant_and_logs_only_the_status_and_a_closed_set_code() {
        let test = "refresh::another_token_endpoint_4xx_or_an_unparsable_body_is_unavailable_keeps_the_grant_and_logs_only_the_status_and_a_closed_set_code";
        let Some(log) = storage::node_log_in_child(test) else { return };
        let r = without_access(quick(|_| {})).await;
        let first = r.fake.refresh_tokens()[0].clone();
        let answers = [
            RefreshAnswer::Status(400, json!({"error": "weird_thing", "error_description": "upstream words"})),
            RefreshAnswer::Raw(200, "upstream words, not json".into()),
            RefreshAnswer::Raw(400, "upstream words, not json".into()),
            RefreshAnswer::Status(403, json!({"error": "invalid_request"})),
        ];
        for answer in answers {
            r.fake.script(|s| s.refresh.push_back(answer));
            assert_eq!(r.broker.check().await, LoginState::Unavailable, "no access token, so the offer is unavailable");
            assert_eq!((stored(&r), in_flight(&r), column(&r.login_db(), "status")), (blob(&first), Null, text("ok")), "the grant is kept");
            assert_eq!((r.broker.on(), r.broker.grant()), (true, GrantPresence::Stored(StorageKind::Plain)));
        }
        assert_eq!(r.fake.refreshes().len(), 4);
        let printed = std::fs::read_to_string(log).unwrap();
        let refused: Vec<&str> = printed.lines().filter(|l| l.starts_with("chatgpt: refresh")).collect();
        assert_eq!(refused, ["chatgpt: refresh refused 400 other", "chatgpt: refresh refused 200 other", "chatgpt: refresh refused 400 other", "chatgpt: refresh refused 403 invalid_request"]);
        assert!(!printed.contains("weird_thing") && !printed.contains("upstream words"), "no upstream text reaches the log");
    }

    #[tokio::test]
    async fn with_after_second_unknown_stop_a_second_unknown_outcome_makes_no_further_automatic_refresh_until_check_and_the_offer_reads_unavailable_with_detail_refresh_stopped_once_the_access_token_expires() {
        let r = without_access(quick(|_| {})).await;
        r.fake.script(|s| s.refresh.extend([RefreshAnswer::Status(503, json!({})), RefreshAnswer::Drop { rotated: false }]));
        r.broker.check().await;
        pause(1500).await;
        assert_eq!(r.fake.refreshes().len(), 2);
        assert_eq!((r.broker.login_state(), r.broker.detail()), (LoginState::Unavailable, Some(LoginDetail::RefreshStopped)), "no access token is held");
        assert_eq!((column(&r.login_db(), "status"), in_flight(&r)), (text("refresh_stopped"), Null));
        pause(2000).await;
        assert_eq!(r.fake.refreshes().len(), 2, "no automatic refresh");
        r.broker.check().await;
        assert_eq!(r.fake.refreshes().len(), 3, "until Check");
        assert_eq!((r.broker.detail(), column(&r.login_db(), "status")), (None, text("ok")));
    }

    #[tokio::test]
    async fn a_check_the_backoff_or_the_hourly_cap_holds_back_makes_no_attempt_keeps_stopped_and_reads_detail_backoff() {
        for (why, cfg) in [
            ("the hourly cap", quick(|c| c.max_refresh_per_hour = 2)),
            ("the backoff", quick(|c| c.refresh_backoff = RefreshBackoff { first_s: 2, max_s: 60 })),
        ] {
            let r = without_access(cfg).await;
            r.fake.script(|s| s.refresh.extend([RefreshAnswer::Drop { rotated: false }, RefreshAnswer::Drop { rotated: false }]));
            r.broker.check().await;
            pause(2500).await;
            assert_eq!((r.fake.refreshes().len(), r.broker.detail()), (2, Some(LoginDetail::RefreshStopped)), "{why}");
            assert_eq!(r.broker.check().await, LoginState::Unavailable, "{why}");
            assert_eq!((r.fake.refreshes().len(), r.broker.detail()), (2, Some(LoginDetail::Backoff)), "{why}: no attempt");
            assert_eq!(column(&r.login_db(), "status"), text("refresh_stopped"), "{why}: still stopped");
        }
    }

    #[tokio::test]
    async fn a_stopped_refresh_survives_a_restart_and_sends_nothing_until_check() {
        let mut r = without_access(quick(|_| {})).await;
        r.fake.script(|s| s.refresh.extend([RefreshAnswer::Drop { rotated: false }, RefreshAnswer::Drop { rotated: false }]));
        r.broker.check().await;
        pause(1500).await;
        assert_eq!(r.broker.detail(), Some(LoginDetail::RefreshStopped));
        r.restart().await;
        assert_eq!((r.broker.login_state(), r.broker.detail()), (LoginState::Unavailable, Some(LoginDetail::RefreshStopped)));
        pause(1500).await;
        assert_eq!(r.fake.refreshes().len(), 2, "nothing is sent after the restart");
        r.broker.check().await;
        assert_eq!((r.fake.refreshes().len(), r.broker.detail(), column(&r.login_db(), "status")), (3, None, text("ok")));
    }

    #[tokio::test]
    async fn every_refresh_outcome_clears_refresh_in_flight_in_its_own_transaction() {
        let pending = |r: &Rig| matches!(in_flight(r), rusqlite::types::Value::Text(_));
        let outcomes: [(&str, Option<RefreshAnswer>, &str); 5] = [
            ("answered", None, "ok"),
            ("refused", Some(RefreshAnswer::Status(400, json!({"error": "invalid_request"}))), "ok"),
            ("unparsable", Some(RefreshAnswer::Raw(200, "x".into())), "ok"),
            ("terminal", Some(RefreshAnswer::Status(400, json!({"error": "invalid_grant"}))), "expired"),
            ("invalid_client", Some(RefreshAnswer::Status(401, json!({"error": "invalid_client"}))), "reregister"),
        ];
        for (why, answer, status) in outcomes {
            let r = without_access(quick(|_| {})).await;
            r.fake.script(|s| s.refresh.extend(answer));
            r.broker.check().await;
            assert_eq!((in_flight(&r), column(&r.login_db(), "status")), (Null, text(status)), "{why}");
        }
        let r = without_access(quick(|_| {})).await;
        r.fake.pause();
        r.broker.check().await;
        r.fake.resume().await;
        assert_eq!(in_flight(&r), Null, "not sent");
        r.fake.script(|s| s.refresh.extend([RefreshAnswer::Drop { rotated: false }, RefreshAnswer::Drop { rotated: false }]));
        r.broker.check().await;
        assert!(pending(&r), "an unknown outcome is not an end: Pending keeps it for the retry");
        pause(1500).await;
        assert_eq!((in_flight(&r), column(&r.login_db(), "status")), (Null, text("refresh_stopped")), "stopped");
    }

    #[tokio::test]
    async fn check_retries_a_locked_key_clears_stopped_and_makes_one_refresh_and_one_models_fetch() {
        let mut r = rig_with(config(|c| {
            c.refresh_token_storage = StorageKind::Wrapped;
            c.refresh_backoff = RefreshBackoff { first_s: 0, max_s: 0 };
            c.unknown_retry_after_s = 1;
        }))
        .await;
        assert_eq!(r.sign_in().await, Ok(()));
        r.keys.answer(Some(KeyError::Locked));
        r.restart().await;
        assert_eq!((r.broker.check().await, r.broker.detail()), (LoginState::Unavailable, Some(LoginDetail::Locked)));
        let fetches = |r: &Rig| (r.fake.refreshes().len(), r.fake.seen("/v1/models").len());
        assert_eq!(fetches(&r), (0, 1), "only the sign-in's models fetch");
        r.keys.answer(None);
        assert_eq!((r.broker.check().await, r.broker.detail()), (LoginState::SignedIn, None), "the key is read again");
        assert_eq!(fetches(&r), (1, 2));

        r.restart().await;
        r.fake.script(|s| s.refresh.extend([RefreshAnswer::Drop { rotated: false }, RefreshAnswer::Drop { rotated: false }]));
        r.broker.check().await;
        pause(1500).await;
        assert_eq!((r.broker.detail(), column(&r.login_db(), "status")), (Some(LoginDetail::RefreshStopped), text("refresh_stopped")));
        assert_eq!(fetches(&r), (3, 2));
        assert_eq!((r.broker.check().await, r.broker.detail(), column(&r.login_db(), "status")), (LoginState::SignedIn, None, text("ok")));
        assert_eq!(fetches(&r), (4, 3), "one refresh and one models fetch");
    }

    /// Sign-out while a refresh runs (§1.6 step 3).
    mod signout {
        use super::*;
        use alethio_node::logins::chatgpt::SignOutTicket;
        use storage::holders;
        use tokio::sync::Semaphore;

        async fn begin(r: &Rig) -> SignOutTicket {
            let gate = tokio::sync::Mutex::new(());
            r.broker.begin_sign_out(SignOutOpts::default(), &LaunchGuard(gate.lock().await)).await.ok().unwrap()
        }

        /// A rig whose next refresh answer waits for the returned gate.
        async fn held(cfg: &'static PlanConfig) -> (Rig, Arc<Semaphore>) {
            let r = without_access(cfg).await;
            let gate = Arc::new(Semaphore::new(0));
            r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Hold(gate.clone())));
            (r, gate)
        }

        fn revoked(r: &Rig) -> Vec<String> {
            r.fake.seen("/oauth/revoke").iter().map(|s| s.params["token"].clone()).collect()
        }

        #[tokio::test]
        async fn sign_out_during_a_running_refresh_receives_the_new_refresh_token_through_signing_out_inflight_revokes_it_and_stores_none() {
            let (r, gate) = held(quick(|_| {})).await;
            let old = r.fake.refresh_tokens()[0].clone();
            let ((), signed_out) = tokio::join!(async { r.broker.check().await; }, async {
                until(|| r.fake.refreshes().len() == 1).await;
                let ticket = begin(&r).await;
                assert_eq!((r.broker.login_state(), r.broker.on()), (LoginState::SignedOut, true));
                gate.add_permits(1);
                r.broker.finish_sign_out(ticket).await
            });
            assert_eq!(signed_out, Ok(()), "proven: the answer reached sign-out");
            let new = r.fake.refresh_tokens()[1].clone();
            assert_eq!(revoked(&r), [new.clone()], "the new token, not the replaced one");
            for t in [&old, &new] {
                assert_eq!(holders(r.dir.path(), t), Vec::<String>::new());
            }
            assert_eq!((stored(&r), r.broker.login_state(), r.broker.on()), (Null, LoginState::SignedOut, false));
        }

        #[tokio::test]
        async fn an_answered_refresh_after_sign_out_started_stores_nothing() {
            let (r, gate) = held(quick(|_| {})).await;
            let old = r.fake.refresh_tokens()[0].clone();
            let ((), ()) = tokio::join!(async { r.broker.check().await; }, async {
                until(|| r.fake.refreshes().len() == 1).await;
                let ticket = begin(&r).await;
                gate.add_permits(1);
                until(|| r.fake.refresh_tokens().len() == 2).await;
                pause(300).await;
                let new = r.fake.refresh_tokens()[1].clone();
                assert_eq!(holders(r.dir.path(), &new), Vec::<String>::new(), "the answer is in no file");
                assert_eq!((stored(&r), column(&r.login_db(), "generation")), (blob(&old), Integer(1)), "nothing replaced the grant");
                assert_eq!(r.broker.finish_sign_out(ticket).await, Ok(()));
            });
            assert_eq!(revoked(&r), [r.fake.refresh_tokens()[1].clone()]);
            assert_eq!(stored(&r), Null);
        }

        #[tokio::test]
        async fn sign_out_during_a_running_refresh_whose_outcome_is_unknown_reports_revoke_failed() {
            let (r, gate) = held(quick(|_| {})).await;
            r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Status(503, json!({}))));
            let old = r.fake.refresh_tokens()[0].clone();
            let ((), signed_out) = tokio::join!(async { r.broker.check().await; }, async {
                until(|| r.fake.refreshes().len() == 1).await;
                let ticket = begin(&r).await;
                gate.add_permits(1);
                r.broker.finish_sign_out(ticket).await
            });
            assert_eq!(signed_out, Err(SignOutError::RevokeFailed), "a rotated token may be live");
            assert_eq!(revoked(&r), [old], "it revokes the one it holds");
            assert_eq!((stored(&r), r.broker.login_state(), r.broker.on()), (Null, LoginState::SignedOut, false), "and deletes");
        }

        #[tokio::test]
        async fn sign_out_during_a_pending_retry_cancels_it_and_reports_revoke_failed() {
            let r = without_access(quick(|c| c.unknown_retry_after_s = 2)).await;
            r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Drop { rotated: false }));
            r.broker.check().await;
            assert!(matches!(in_flight(&r), rusqlite::types::Value::Text(_)), "pending");
            assert_eq!(sign_out(&r.broker, SignOutOpts::default()).await, Err(SignOutError::RevokeFailed));
            assert_eq!(revoked(&r), [r.fake.refresh_tokens()[0].clone()]);
            pause(3000).await;
            assert_eq!(r.fake.refreshes().len(), 1, "the retry was cancelled");
            assert_eq!((stored(&r), r.broker.login_state()), (Null, LoginState::SignedOut));
        }

        async fn until(mut f: impl FnMut() -> bool) {
            for _ in 0..500 {
                if f() {
                    return;
                }
                pause(10).await;
            }
            panic!("never happened");
        }
    }
}

mod models {
    use super::*;
    use alethio_node::logins::chatgpt::PlanModel;

    fn gpt_5_5() -> PlanModel {
        PlanModel { slug: "gpt-5.5".into(), display_name: "GPT-5.5".into(), context_window: 272000, max_output: 128000 }
    }

    #[tokio::test]
    async fn models_keeps_visibility_list_only() {
        let r = rig().await;
        r.fake.script(|s| {
            s.models = json!([
                {"slug": "gpt-5.5", "display_name": "GPT-5.5", "visibility": "list", "context_window": 272000, "max_output_tokens": 128000},
                {"slug": "gpt-hidden-internal", "display_name": "Hidden", "visibility": "hide"},
                {"slug": "gpt-no-visibility", "display_name": "No visibility"},
                {"slug": "gpt-6-luna", "display_name": "GPT-6 Luna", "visibility": "list"},
            ])
        });
        assert_eq!(r.sign_in().await, Ok(()));
        let luna = PlanModel { slug: "gpt-6-luna".into(), display_name: "GPT-6 Luna".into(), context_window: 272000, max_output: 128000 };
        assert_eq!(r.broker.models(), [gpt_5_5(), luna], "the listed ones, under their real slugs; limits the entry lacks come from model_defaults");
        assert_eq!(r.broker.login_state(), LoginState::SignedIn);
    }

    #[tokio::test]
    async fn models_drops_a_slug_outside_the_pattern_or_a_bad_display_name_and_logs_it_once() {
        let Some(log) = storage::node_log_in_child("models::models_drops_a_slug_outside_the_pattern_or_a_bad_display_name_and_logs_it_once") else { return };
        let r = rig().await;
        let long_slug = format!("g{}", "x".repeat(64));
        let entry = |slug: &str, name: &str| json!({"slug": slug, "display_name": name, "visibility": "list"});
        r.fake.script(|s| {
            s.models = json!([
                entry("gpt 5", "Spaced"),
                entry("-gpt", "Leading dash"),
                entry(&long_slug, "Too long a slug"),
                entry("gpt-name", &"n".repeat(81)),
                entry("gpt-bell", "Bell\u{7}"),
                {"slug": "gpt-unnamed", "visibility": "list"},
                {"slug": "gpt-5.5", "display_name": "GPT-5.5", "visibility": "list", "context_window": 272000, "max_output_tokens": 128000},
            ])
        });
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.broker.refresh_models().await, Ok(()));
        assert_eq!(r.broker.models(), [gpt_5_5()]);
        assert_eq!(r.fake.seen("/v1/models").len(), 2);
        let printed = std::fs::read_to_string(log).unwrap();
        let dropped: Vec<&str> = printed.lines().filter(|l| l.starts_with("chatgpt: models dropped")).collect();
        assert_eq!(dropped.len(), 6, "each once over two fetches: {dropped:?}");
        assert!(!printed.contains('\u{7}'), "no control character reaches the log");
    }

    #[tokio::test]
    async fn models_reads_the_cache_and_makes_no_upstream_call() {
        let r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        let seen = r.fake.all_seen().len();
        for _ in 0..3 {
            assert_eq!(r.broker.models(), [gpt_5_5()]);
        }
        assert_eq!(r.fake.all_seen().len(), seen);
    }

    #[tokio::test]
    async fn models_failing_offers_unavailable() {
        let mut r = rig().await;
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.broker.login_state(), LoginState::SignedIn);
        let mut changes = r.broker.changes();
        changes.mark_unchanged();
        r.fake.script(|s| s.api.push_back(ApiAnswer::Always(500, json!({"error": "upstream"}))));
        assert_eq!(r.broker.refresh_models().await, Err(alethio_node::logins::chatgpt::BrokerError::Unavailable));
        assert_eq!((r.broker.login_state(), r.broker.models()), (LoginState::Unavailable, vec![]));
        assert!(changes.has_changed().unwrap(), "changes() reports it");
        r.fake.script(|s| s.models = json!([]));
        assert_eq!(r.broker.refresh_models().await, Ok(()));
        assert_eq!(r.broker.login_state(), LoginState::Unavailable, "an empty list too");
        r.fake.script(|s| s.models = OauthScript::default().models);
        assert_eq!(r.broker.refresh_models().await, Ok(()));
        assert_eq!(r.broker.login_state(), LoginState::SignedIn);
        r.restart().await;
        assert_eq!((listing(&r.broker), r.broker.models()), (UNLISTED, vec![]), "a restart starts with no list");
        assert_eq!(r.broker.refresh_models().await, Ok(()), "the node's hello fetch refreshes first");
        assert_eq!((r.broker.login_state(), r.fake.refreshes().len()), (LoginState::SignedIn, 1));
    }
}
