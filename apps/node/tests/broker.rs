//! The ChatGPT broker (M5.2 §1.7): sign-in (unit B1a), storage and sign-out (B1b) against the
//! in-process fake OAuth server.
#![cfg(feature = "test-fake-upstream")]

mod common;

use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use alethio_node::gateway::plan::{AccountBinding, PlanConfig, Reregistration};
use alethio_node::logins::chatgpt::{BrokerStore, ChatgptBroker, GrantPresence, Keychain, StorageKind};
use alethio_node::logins::{Consent, LaunchGuard, SignInError, SignInStep, SignOutError, SignOutOpts};
use alethio_node::redact::Redactor;
use alethio_node::test_hooks::TestOpenai;
use alethio_protocol::{LoginRefusal, LoginState};
use common::fake_oauth::*;
use common::seams::RecordingAdmission;
use serde_json::{Value, json};
use futures::{Stream, StreamExt};

fn config(f: impl FnOnce(&mut PlanConfig)) -> &'static PlanConfig {
    let mut c = PlanConfig::bundled();
    f(&mut c);
    Box::leak(Box::new(c))
}

type Steps<'a> = Pin<Box<dyn Stream<Item = SignInStep> + 'a>>;

struct Rig {
    fake: FakeOauth,
    broker: ChatgptBroker,
    adm: Arc<RecordingAdmission>,
    redactor: Arc<Redactor>,
    cfg: &'static PlanConfig,
    dir: tempfile::TempDir,
}

async fn rig() -> Rig {
    rig_with(config(|_| {})).await
}

async fn rig_with(cfg: &'static PlanConfig) -> Rig {
    let fake = FakeOauth::start().await;
    let dir = tempfile::tempdir().unwrap();
    let redactor = Arc::new(Redactor::default());
    let broker = broker_in(dir.path(), &fake.url, cfg, redactor.clone()).await;
    Rig { broker, fake, adm: RecordingAdmission::new(), redactor, cfg, dir }
}

/// A started broker on `dir`, talking to the fake at `openai`.
async fn broker_in(dir: &Path, openai: &str, cfg: &'static PlanConfig, redactor: Arc<Redactor>) -> ChatgptBroker {
    let test = TestOpenai { openai: Some(openai.to_string()), registration: None };
    let broker = ChatgptBroker::new(BrokerStore { dir: dir.into() }, Box::new(Keychain::default()), cfg, redactor, Some(test));
    broker.start().await;
    broker
}

async fn broker_for(openai: &str, cfg: &'static PlanConfig) -> (ChatgptBroker, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    (broker_in(dir.path(), openai, cfg, Arc::default()).await, dir)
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
    tokio::time::timeout(Duration::from_secs(10), steps.next()).await.expect("a step in time").expect("the attempt ends with a step")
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
        self.redactor = Arc::default();
        self.broker = broker_in(self.dir.path(), &self.fake.url, self.cfg, self.redactor.clone()).await;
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
        async fn an_endpoint_on_another_host_fails_closed() {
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
            let broker = ChatgptBroker::new(BrokerStore { dir: dir.path().into() }, Box::new(Keychain::default()), cfg, Arc::default(), Some(test));
            broker.start().await;
            let r = Rig { fake, broker, adm: RecordingAdmission::new(), redactor: Arc::default(), cfg, dir };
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
        assert_eq!(r.broker.login_state(), LoginState::SignedIn);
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
        assert_eq!(r.broker.login_state(), LoginState::SignedIn);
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
}
