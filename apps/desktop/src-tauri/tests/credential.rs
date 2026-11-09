//! The desktop credential against the fake control plane (docs/M5.1-PLAN.md §1.4, §5 D1): where
//! it rests, when it is minted, revoked and written back, and that no file ever holds it.

mod common;

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use alethio_desktop::credential::{ASK_PHONE, ASK_RESET, Held};
use alethio_desktop::secret_store::{Credential, MemoryStore, Residence, SecretStore, StoreError, StoreKey};
use alethio_protocol::{ApprovalsAt, ClaimCodeReply, ClaimCodeRequest, CredentialView, SecretStoreKind, SidecarName, ViewReason};
use common::*;

fn held_value(app: &alethio_desktop::app::App) -> String {
    app.held().credential().expect("a held credential").expose().to_string()
}

fn minted(f: &Fixture) -> usize {
    std::fs::read_to_string(f.fake("minted")).map(|s| s.lines().count()).unwrap_or(0)
}

fn claims(f: &Fixture, kind: &str) -> usize {
    f.requests().lines().filter(|l| *l == format!("claim {kind} ok") || l.starts_with(&format!("claim {kind} ok "))).count()
}

/// Every file under `dir`, recursively, that contains `needle`.
fn files_holding(dir: &Path, needle: &[u8]) -> Vec<String> {
    let mut hits = vec![];
    let mut todo = vec![dir.to_path_buf()];
    while let Some(d) = todo.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let (p, t) = (e.path(), e.file_type().unwrap());
            if t.is_dir() {
                todo.push(p);
            } else if t.is_file() && std::fs::read(&p).is_ok_and(|b| b.windows(needle.len()).any(|w| w == needle)) {
                hits.push(p.display().to_string());
            }
        }
    }
    hits
}

fn mode(p: &Path) -> u32 {
    std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(p).unwrap().permissions()) & 0o777
}

fn full(store: SecretStoreKind, approvals: ApprovalsAt) -> impl Fn(&CredentialView) -> bool {
    move |v| matches!(v, CredentialView::Full { store: s, approvals: a, .. } if *s == store && *a == approvals)
}

#[test]
fn a_checked_out_credential_is_absent_from_the_store_until_quit() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    assert!(full(SecretStoreKind::SecretService, ApprovalsAt::PhoneOnly)(&app.credential_view()), "{:?}", app.credential_view());
    assert_eq!(state(&app).credential, app.credential_view(), "run/state.json shows the same view");
    assert_eq!((f.live("desktop"), f.live("viewer")), (1, 0));
    assert!(f.store.is_empty(), "the Secret Service holds nothing while the app runs");
    assert!(!app.dirs.viewer_cred().exists());
    assert_eq!(sidecar(&app, SidecarName::Workerd).unwrap().restarts, 0, "the first launch starts workerd once, with the desktop code minted beside the node's");
    let value = held_value(&app);
    quit_and_check(&app);
    let key = StoreKey { service: "dev.alethio.test".into(), account: format!("desktop:{}", desktop_json(&app)["install_id"].as_str().unwrap()) };
    assert_eq!(f.store.get(&key).unwrap().map(|c| c.expose().to_string()), Some(value.clone()), "quit writes the credential back");
    drop(app);

    let again = f.app();
    again.boot(&Recorder::default()).unwrap();
    assert!(full(SecretStoreKind::SecretService, ApprovalsAt::PhoneOnly)(&again.credential_view()));
    assert_eq!(held_value(&again), value, "the stored credential is used again");
    assert!(f.store.is_empty(), "checked out again at the next launch");
    assert_eq!((claims(&f, "desktop"), f.live("desktop")), (1, 1), "no second desktop claim");
    quit_and_check(&again);
}

fn desktop_json(app: &alethio_desktop::app::App) -> serde_json::Value {
    serde_json::from_slice(&std::fs::read(app.dirs.config_file()).unwrap()).unwrap()
}

/// A Secret Service that records whether the node was still alive when the shell wrote the
/// credential (`desktop:<install_id>`) to it.
struct Watching {
    inner: MemoryStore,
    node: AtomicU32,
    put_while_node_alive: AtomicBool,
    puts: AtomicU32,
}

impl SecretStore for Watching {
    fn kind(&self) -> SecretStoreKind {
        self.inner.kind()
    }
    fn residence(&self) -> Residence {
        self.inner.residence()
    }
    fn get(&self, k: &StoreKey) -> Result<Option<Credential>, StoreError> {
        self.inner.get(k)
    }
    fn put(&self, k: &StoreKey, c: &Credential) -> Result<(), StoreError> {
        if !k.account.starts_with("desktop:") {
            return self.inner.put(k, c);
        }
        let pid = self.node.load(Ordering::SeqCst);
        if pid == 0 || alive(pid) {
            self.put_while_node_alive.store(true, Ordering::SeqCst);
        }
        self.puts.fetch_add(1, Ordering::SeqCst);
        self.inner.put(k, c)
    }
    fn delete(&self, k: &StoreKey) -> Result<(), StoreError> {
        self.inner.delete(k)
    }
}

#[test]
fn quit_writes_it_back_after_the_node_is_gone() {
    let f = Fixture::new();
    let w = Arc::new(Watching { inner: MemoryStore::new(Residence::CheckedOut), node: AtomicU32::new(0), put_while_node_alive: AtomicBool::new(false), puts: AtomicU32::new(0) });
    let store = w.clone();
    let app = f.app_with(Box::new(move || Ok(Box::new(store.clone()) as Box<dyn SecretStore>)));
    app.boot(&Recorder::default()).unwrap();
    wait_for("the node runs", std::time::Duration::from_secs(10), || sidecar(&app, SidecarName::Node).is_some_and(|v| v.pid.is_some()));
    w.node.store(sidecar(&app, SidecarName::Node).unwrap().pid.unwrap(), Ordering::SeqCst);
    assert_eq!(w.puts.load(Ordering::SeqCst), 0, "nothing is written while the app runs");
    quit_and_check(&app);
    assert_eq!(w.puts.load(Ordering::SeqCst), 1);
    assert!(!w.put_while_node_alive.load(Ordering::SeqCst), "the credential went back while the node still ran");
    assert_eq!(w.inner.len(), 1);
}

#[test]
fn a_desktop_credential_is_never_written_to_a_file() {
    for residence in [Residence::CheckedOut, Residence::Resident] {
        let f = Fixture::with_store(residence);
        let app = f.app();
        app.boot(&Recorder::default()).unwrap();
        app.status.write_now();
        let value = held_value(&app);
        assert!(matches!(app.held(), Held::Desktop(_)));
        let root = f._tmp.path();
        assert_eq!(files_holding(root, value.as_bytes()), Vec::<String>::new(), "{residence:?}: a file holds the desktop credential");
        // A sidecar's environment and command line are read from /proc, which only Linux has.
        for pid in app.status.snapshot().sidecars.values().filter_map(|v| v.pid).filter(|_| cfg!(target_os = "linux")) {
            assert!(!environ(pid).contains(&value) && !cmdline(pid).join(" ").contains(&value), "a sidecar's environment or command line holds it");
        }
        quit_and_check(&app);
        assert_eq!(files_holding(root, value.as_bytes()), Vec::<String>::new(), "{residence:?}: after quit");
    }
}

#[test]
fn view_only_is_refused_while_no_phone_is_paired() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    let err = app.set_view_only(true, &Recorder::default()).unwrap_err();
    assert!(err.contains("Pair a phone first"), "{err}");
    assert_eq!(desktop_json(&app)["view_only"], false);
    assert!(matches!(app.credential_view(), CredentialView::Full { .. }));
    assert_eq!(f.live("desktop"), 1);
    quit_and_check(&app);
}

#[test]
fn view_only_revokes_the_desktop_row_claims_a_viewer_and_a_phone_code_restores_full() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    std::fs::write(f.fake("paired"), "").unwrap();
    app.poll_pair_state();
    let desktop = held_value(&app);
    let w = Recorder::default();
    app.set_view_only(true, &w).unwrap();
    assert!(matches!(app.credential_view(), CredentialView::View { reason: ViewReason::Chosen, .. }), "{:?}", app.credential_view());
    assert_eq!((f.live("desktop"), f.live("viewer")), (0, 1), "the desktop row is revoked on the server");
    assert!(f.store.is_empty());
    assert_eq!(mode(&app.dirs.viewer_cred()), 0o600);
    assert_eq!(std::fs::read_to_string(app.dirs.viewer_cred()).unwrap(), held_value(&app));
    assert_ne!(held_value(&app), desktop);
    assert_eq!(w.navigated.lock().unwrap().len(), 1, "the main window reloads");
    assert_eq!(desktop_json(&app)["view_only"], true);

    app.set_view_only(false, &w).unwrap();
    assert_eq!(app.credential_view(), CredentialView::NeedsCode { reason: ASK_PHONE.into() }, "leaving view-only needs the phone");
    assert!(matches!(app.held(), Held::Viewer(_)), "the viewer keeps the main window readable meanwhile");

    let bad = app.claim_code(ClaimCodeRequest { code: "9999-000000000000".into() }, &w);
    assert!(matches!(bad, ClaimCodeReply::Rejected { .. }), "{bad:?}");
    let code = f.phone_desktop_code();
    let ok = app.claim_code(ClaimCodeRequest { code }, &w);
    assert!(matches!(ok, ClaimCodeReply::Claimed { .. }), "{ok:?}");
    assert!(full(SecretStoreKind::SecretService, ApprovalsAt::PhoneOnly)(&app.credential_view()), "{:?}", app.credential_view());
    assert_eq!((f.live("desktop"), f.live("viewer")), (1, 0), "the viewer is revoked once full control is back");
    assert!(!app.dirs.viewer_cred().exists());
    assert_eq!(desktop_json(&app)["view_only"], false);
    quit_and_check(&app);
}

#[test]
fn no_store_means_a_viewer_with_the_reason() {
    let f = Fixture::new();
    let app = f.app_with(Box::new(|| Err("no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS is not set)".into())));
    app.boot(&Recorder::default()).unwrap();
    match app.credential_view() {
        CredentialView::View { reason: ViewReason::NoSecretStore { detail }, .. } => assert!(detail.contains("DBUS_SESSION_BUS_ADDRESS"), "{detail}"),
        v => panic!("{v:?}"),
    }
    assert_eq!((f.live("desktop"), f.live("viewer")), (0, 1));
    assert_eq!(mode(&app.dirs.viewer_cred()), 0o600);
    assert!(matches!(app.held(), Held::Viewer(_)));
    let reply = app.claim_code(ClaimCodeRequest { code: f.phone_desktop_code() }, &Recorder::default());
    assert!(matches!(reply, ClaimCodeReply::Rejected { ref reason } if reason.contains("No secret store")), "{reply:?}");
    quit_and_check(&app);
    drop(app);
    let again = f.app_with(Box::new(|| Err("no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS is not set)".into())));
    again.boot(&Recorder::default()).unwrap();
    assert_eq!((claims(&f, "viewer"), f.live("viewer")), (1, 1), "viewer.cred is used again");
    quit_and_check(&again);
}

/// A store whose `put` fails while `refuse` is set, as macOS's Keychain does when HOME has no
/// keychain and the "Keychain Not Found" dialog is dismissed.
struct Refusing {
    inner: MemoryStore,
    refuse: AtomicBool,
}

impl Refusing {
    fn new(residence: Residence) -> Arc<Self> {
        Arc::new(Refusing { inner: MemoryStore::new(residence), refuse: AtomicBool::new(true) })
    }
}

impl SecretStore for Refusing {
    fn kind(&self) -> SecretStoreKind {
        self.inner.kind()
    }
    fn residence(&self) -> Residence {
        self.inner.residence()
    }
    fn get(&self, k: &StoreKey) -> Result<Option<Credential>, StoreError> {
        self.inner.get(k)
    }
    fn put(&self, k: &StoreKey, c: &Credential) -> Result<(), StoreError> {
        if self.refuse.load(Ordering::SeqCst) {
            return Err(StoreError::Unavailable("The authorization was canceled by the user.".into()));
        }
        self.inner.put(k, c)
    }
    fn delete(&self, k: &StoreKey) -> Result<(), StoreError> {
        self.inner.delete(k)
    }
}

fn app_on(f: &Fixture, store: &Arc<Refusing>) -> Arc<alethio_desktop::app::App> {
    let store = store.clone();
    f.app_with(Box::new(move || Ok(Box::new(store.clone()) as Box<dyn SecretStore>)))
}

fn view_reason(v: CredentialView) -> ViewReason {
    match v {
        CredentialView::View { reason, .. } => reason,
        v => panic!("not a view: {v:?}"),
    }
}

fn refused(store: SecretStoreKind) -> ViewReason {
    ViewReason::StoreRefused { store, detail: "the secret store is unavailable: The authorization was canceled by the user.".into() }
}

#[test]
fn a_store_that_refuses_the_credential_means_a_viewer_with_the_reason_and_a_way_back() {
    let f = Fixture::new();
    let store = Refusing::new(Residence::Resident);
    let app = app_on(&f, &store);
    app.boot(&Recorder::default()).unwrap();
    assert_eq!(view_reason(app.credential_view()), refused(SecretStoreKind::Keychain));
    assert_eq!(state(&app).credential, app.credential_view(), "run/state.json shows the same view");
    assert_eq!((claims(&f, "desktop"), f.live("desktop"), f.live("viewer")), (1, 0, 1), "the desktop row the store refused is revoked");
    assert!(matches!(app.held(), Held::Viewer(_)));
    assert!(store.inner.is_empty());

    let w = Recorder::default();
    app.retry_credential(&w).unwrap();
    assert_eq!(
        app.credential_view(),
        CredentialView::NeedsCode { reason: "No phone is paired, and getting full control back needs one: Reset pairing gives this computer a new credential.".into() },
        "Try again opens the store again; the refused claim spent the desktop bootstrap"
    );
    let reply = app.claim_code(ClaimCodeRequest { code: f.phone_desktop_code() }, &w);
    assert_eq!(reply, ClaimCodeReply::Rejected { reason: "The Keychain did not keep this computer's key (the secret store is unavailable: The authorization was canceled by the user.). Press Try again.".into() });
    assert_eq!(view_reason(app.credential_view()), refused(SecretStoreKind::Keychain));
    assert_eq!((claims(&f, "desktop"), f.live("desktop"), f.live("viewer")), (2, 0, 1), "the phone's desktop row is revoked too");

    store.refuse.store(false, Ordering::SeqCst);
    app.retry_credential(&w).unwrap();
    assert!(matches!(app.credential_view(), CredentialView::NeedsCode { .. }), "{:?}", app.credential_view());
    let ok = app.claim_code(ClaimCodeRequest { code: f.phone_desktop_code() }, &w);
    assert!(matches!(ok, ClaimCodeReply::Claimed { .. }), "{ok:?}");
    assert!(full(SecretStoreKind::Keychain, ApprovalsAt::PhoneOnly)(&app.credential_view()), "{:?}", app.credential_view());
    assert_eq!((claims(&f, "desktop"), f.live("desktop"), f.live("viewer"), store.inner.len()), (3, 1, 0, 1), "full control is back, with the key at rest");
    assert_eq!(w.navigated.lock().unwrap().len(), 4, "the main window reloads after each Try again and each claim");
    quit_and_check(&app);
}

#[test]
fn a_secret_service_that_refuses_writes_means_a_viewer_not_full() {
    let f = Fixture::new();
    let store = Refusing::new(Residence::CheckedOut);
    let app = app_on(&f, &store);
    app.boot(&Recorder::default()).unwrap();
    assert_eq!(view_reason(app.credential_view()), refused(SecretStoreKind::SecretService), "the credential could not go back at quit");
    assert_eq!((claims(&f, "desktop"), f.live("desktop"), f.live("viewer")), (1, 0, 1), "the desktop row is revoked while workerd still runs");
    assert!(matches!(app.held(), Held::Viewer(_)));
    assert!(store.inner.is_empty());
    quit_and_check(&app);
}

#[test]
fn a_refused_claim_the_control_plane_did_not_revoke_is_revoked_by_the_pair_state_watcher() {
    let f = Fixture::new();
    std::fs::write(f.fake("fail-revoke-once"), "").unwrap();
    let store = Refusing::new(Residence::Resident);
    let app = app_on(&f, &store);
    app.boot(&Recorder::default()).unwrap();
    assert_eq!(view_reason(app.credential_view()), refused(SecretStoreKind::Keychain));
    assert!(!f.fake("fail-revoke-once").exists(), "the revoke of the refused claim answered 503");
    assert_eq!((f.live("desktop"), f.live("viewer")), (1, 1), "so the refused claim is still live");
    app.refresh_credential();
    assert_eq!((f.live("desktop"), f.live("viewer")), (0, 1), "the watcher's next tick revokes it");
    app.refresh_credential();
    assert_eq!(f.requests().lines().filter(|l| l.starts_with("POST /api/me/revoke ")).count(), 2, "and only once more");
    quit_and_check(&app);
}

#[test]
fn a_stored_live_credential_mints_no_code() {
    let f = Fixture::with_store(Residence::Resident);
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    assert!(full(SecretStoreKind::Keychain, ApprovalsAt::PhoneOnly)(&app.credential_view()));
    assert_eq!(f.store.len(), 1, "a Keychain item stays resident");
    quit_and_check(&app);
    drop(app);
    let before = minted(&f);
    let again = f.app();
    again.boot(&Recorder::default()).unwrap();
    assert!(full(SecretStoreKind::Keychain, ApprovalsAt::PhoneOnly)(&again.credential_view()));
    assert_eq!(minted(&f), before, "no code minted");
    assert_eq!((claims(&f, "desktop"), f.live("desktop")), (1, 1));
    quit_and_check(&again);
}

#[test]
fn a_dead_bootstrap_asks_for_a_code_or_reset() {
    let f = Fixture::new();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    let first = held_value(&app);
    quit_and_check(&app);
    drop(app);
    let app = f.app_with(Box::new(|| Ok(Box::new(MemoryStore::new(Residence::CheckedOut)) as Box<dyn SecretStore>)));
    app.boot(&Recorder::default()).unwrap();
    assert_eq!(app.credential_view(), CredentialView::NeedsCode { reason: ASK_RESET.into() }, "a wiped keyring and no phone");
    assert!(matches!(app.held(), Held::None));
    assert_eq!(f.live("desktop"), 1, "the old desktop row is untouched until a reset");

    let w = Recorder::default();
    app.reset_pairing(&w).unwrap();
    assert!(full(SecretStoreKind::SecretService, ApprovalsAt::PhoneOnly)(&app.credential_view()), "{:?}", app.credential_view());
    assert_ne!(held_value(&app), first);
    assert_eq!(f.live("desktop"), 1, "the epoch revoked the old desktop row; the shell claimed a new one");
    assert_eq!(claims(&f, "desktop"), 2);
    assert!(app.phone_code().is_some() || alethio_desktop::lan::detect().is_none(), "Reset pairing offers a phone code again");
    quit_and_check(&app);
}

#[test]
fn a_paired_phone_is_asked_for_a_code_after_a_lost_credential() {
    let f = Fixture::new();
    std::fs::write(f.fake("paired"), "").unwrap();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    quit_and_check(&app);
    drop(app);
    let app = f.app_with(Box::new(|| Ok(Box::new(MemoryStore::new(Residence::CheckedOut)) as Box<dyn SecretStore>)));
    app.boot(&Recorder::default()).unwrap();
    assert_eq!(app.credential_view(), CredentialView::NeedsCode { reason: ASK_PHONE.into() });
    let ok = app.claim_code(ClaimCodeRequest { code: f.phone_desktop_code() }, &Recorder::default());
    assert!(matches!(ok, ClaimCodeReply::Claimed { .. }), "{ok:?}");
    assert!(matches!(app.credential_view(), CredentialView::Full { .. }));
    quit_and_check(&app);
}
