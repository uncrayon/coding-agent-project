//! Runs `credential::next` against the real world: the secret store, `run/viewer.cred`, the
//! bootstrap codes and the control plane over loopback. One run at a time (`cred_run`).

use std::io;
use std::sync::Arc;
use std::time::Duration;

use alethio_protocol::{ApprovalsAt, ClaimCodeReply, ClaimCodeRequest, CredentialView, MeResponse, PairKind, Permission, PhoneState, SecretStoreKind, ViewReason};

use super::{App, Windows};
use crate::cp::{self, Claim, Me};
use crate::credential::{self, Bootstrap, Check, CredAction, CredInput, Held, Stored};
use crate::scheme::Target;
use crate::secret_store::{Credential, Residence, SecretStore, StoreKey};
use crate::stack::CodeKind;

/// Opens the platform's secret store, or says why there is none (`ViewReason::NoSecretStore`).
pub type StoreOpener = Box<dyn Fn() -> Result<Box<dyn SecretStore>, String> + Send + Sync>;

const MAX_ACTIONS: usize = 16;
const WAIT: Duration = Duration::from_millis(500);
const MAX_WAITS: usize = 40;
pub const KEYRING_LOCKED: &str = "Keyring locked or unavailable";

/// Why this run has no usable secret store, so holds a viewer (docs/M5.1-PLAN.md §1.4).
#[derive(Clone, Debug)]
enum NoStore {
    /// `open()` failed.
    Missing(String),
    /// The store would not keep a desktop credential this run claimed. Kept for the run so `next`
    /// does not claim into it again; `retry_credential` opens it again.
    Refused(SecretStoreKind, String),
}

impl NoStore {
    fn detail(&self) -> &str {
        match self {
            NoStore::Missing(d) | NoStore::Refused(_, d) => d,
        }
    }

    fn reason(&self) -> ViewReason {
        match self.clone() {
            NoStore::Missing(detail) => ViewReason::NoSecretStore { detail },
            NoStore::Refused(store, detail) => ViewReason::StoreRefused { store, detail },
        }
    }

    /// What `claim_code` answers when it cannot hold a desktop credential.
    fn rejection(&self) -> String {
        match self {
            NoStore::Missing(d) => format!("No secret store on this computer ({d}), so it can hold only a view-only credential."),
            NoStore::Refused(SecretStoreKind::Keychain, d) => format!("The Keychain did not keep this computer's key ({d}). Press Try again."),
            NoStore::Refused(SecretStoreKind::SecretService, d) => format!("The Secret Service did not keep this computer's key ({d}). Press Try again."),
        }
    }
}

pub(super) struct CredState {
    store: Option<Result<Arc<dyn SecretStore>, NoStore>>,
    stored: Stored,
    held: Held,
    check: Check,
    me: Option<MeResponse>,
    bootstrap: Bootstrap,
    view: CredentialView,
    /// The last run ended in `Use`, `AskForCode` or a failure the person must act on.
    settled: bool,
    /// Claims the store refused whose revoke failed. Never held; the pair-state watcher revokes
    /// them again, because only the credential itself can revoke its row and it rests nowhere.
    unrevoked: Vec<Credential>,
}

impl Default for CredState {
    fn default() -> Self {
        CredState { store: None, stored: Stored::Unread, held: Held::None, check: Check::NotChecked, me: None, bootstrap: Bootstrap::Unknown, view: CredentialView::Checking, settled: false, unrevoked: vec![] }
    }
}

impl App {
    fn store_key(&self) -> StoreKey {
        let st = self.st.lock().unwrap();
        StoreKey::desktop(&self.opts.store_service, st.config.as_ref().map(|c| c.install_id.as_str()).unwrap_or_default())
    }

    /// Built from the held listener, never from `desktop.json`.
    pub fn target(&self) -> Target {
        Target::loopback(Self::listen(&self.st.lock().unwrap()).loopback())
    }

    /// Opened once per run (again by `retry_credential`), outside the lock: a D-Bus connect can
    /// take up to 3 s, and the scheme handler reads `held` meanwhile.
    fn store(&self) -> Result<Arc<dyn SecretStore>, NoStore> {
        if let Some(s) = &self.cred.lock().unwrap().store {
            return s.clone();
        }
        let opened = (self.opts.store)().map(Arc::from).map_err(NoStore::Missing);
        self.cred.lock().unwrap().store.get_or_insert(opened).clone()
    }

    /// What the scheme handler injects.
    pub fn held(&self) -> Held {
        self.cred.lock().unwrap().held.clone()
    }

    pub fn credential_view(&self) -> CredentialView {
        self.cred.lock().unwrap().view.clone()
    }

    fn input(&self) -> CredInput {
        let store = self.store().map(|s| (s.kind(), s.residence())).map_err(|n| n.detail().to_string());
        let view_only = self.st.lock().unwrap().config.as_ref().is_some_and(|c| c.view_only);
        let phone_paired = self.status.snapshot().phone == PhoneState::Paired;
        let c = self.cred.lock().unwrap();
        CredInput { store, view_only, phone_paired, stored: c.stored, check: c.check.clone(), bootstrap: c.bootstrap }
    }

    fn publish_credential(&self, view: CredentialView, settled: bool) {
        {
            let mut c = self.cred.lock().unwrap();
            c.view = view.clone();
            c.settled = settled;
        }
        self.status.update(|s| s.credential = view);
    }

    /// The boot step: runs once per launch, before the node starts. A credential the person must
    /// act on (`NeedsCode`, a locked keyring) does not stop the boot.
    pub(super) fn credential(&self) -> io::Result<()> {
        if self.cred.lock().unwrap().settled {
            return Ok(());
        }
        self.run_credential()
    }

    /// One run of `next` until it settles. Errors only while the control plane does not answer.
    pub(super) fn run_credential(&self) -> io::Result<()> {
        let _one = self.cred_run.lock().unwrap();
        self.poll_pair_state();
        let mut waits = 0;
        for _ in 0..MAX_ACTIONS {
            let action = credential::next(&self.input());
            match action {
                CredAction::Use => {
                    self.publish_credential(self.used_view(), true);
                    return Ok(());
                }
                CredAction::AskForCode(reason) => {
                    self.log("credential: needs a code from the phone or Reset pairing");
                    self.publish_credential(CredentialView::NeedsCode { reason }, true);
                    return Ok(());
                }
                CredAction::Wait => {
                    waits += 1;
                    if waits > MAX_WAITS {
                        return Err(io::Error::new(io::ErrorKind::TimedOut, "the control plane does not answer GET /api/me"));
                    }
                    std::thread::sleep(WAIT);
                    self.cred.lock().unwrap().check = Check::NotChecked;
                }
                CredAction::CheckOut => {
                    if let Err(reason) = self.check_out() {
                        self.log(&format!("credential: {reason}"));
                        self.publish_credential(CredentialView::Failed { reason }, true);
                        return Ok(());
                    }
                }
                CredAction::Verify => self.verify(),
                CredAction::RevokeAndForget => self.revoke_and_forget(),
                CredAction::MintAndClaim(kind) => {
                    if let Err(reason) = self.mint_and_claim(kind) {
                        self.log(&format!("credential: {reason}"));
                        self.publish_credential(CredentialView::Failed { reason }, true);
                        return Ok(());
                    }
                }
            }
        }
        let reason = format!("credential: no decision after {MAX_ACTIONS} steps");
        self.log(&reason);
        self.publish_credential(CredentialView::Failed { reason }, true);
        Ok(())
    }

    fn used_view(&self) -> CredentialView {
        let c = self.cred.lock().unwrap();
        let Some(me) = &c.me else { return CredentialView::Failed { reason: "no MeResponse for the held credential".into() } };
        match (&c.held, &c.store) {
            (Held::Desktop(_), Some(Ok(s))) => {
                CredentialView::Full { device: me.device.clone(), store: s.kind(), approvals: if me.permissions.contains(&Permission::Approve) { ApprovalsAt::Here } else { ApprovalsAt::PhoneOnly } }
            }
            (Held::Viewer(_), Some(Err(no))) => CredentialView::View { device: me.device.clone(), reason: no.reason() },
            (Held::Viewer(_), _) => CredentialView::View { device: me.device.clone(), reason: ViewReason::Chosen },
            _ => CredentialView::Failed { reason: "the held credential does not match the store".into() },
        }
    }

    /// Reads the store item into memory, deleting it from a `CheckedOut` store, and `viewer.cred`.
    fn check_out(&self) -> Result<(), String> {
        let mut desktop = None;
        if let Ok(store) = self.store() {
            let key = self.store_key();
            desktop = store.get(&key).map_err(|e| format!("{KEYRING_LOCKED}: {e}"))?;
            if desktop.is_some() && store.residence() == Residence::CheckedOut {
                store.delete(&key).map_err(|e| format!("{KEYRING_LOCKED}: the credential could not be checked out: {e}"))?;
            }
        }
        let viewer = std::fs::read_to_string(self.dirs.viewer_cred()).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).map(Credential::new);
        let held = match (desktop, viewer) {
            (Some(d), _) => Held::Desktop(d),
            (None, Some(v)) => Held::Viewer(v),
            (None, None) => Held::None,
        };
        let mut c = self.cred.lock().unwrap();
        c.stored = held.stored();
        c.held = held;
        c.check = Check::NotChecked;
        Ok(())
    }

    fn verify(&self) {
        let Some(cred) = self.held().credential().cloned() else { return };
        let me = cp::me(&self.http, &self.target(), &cred);
        let mut c = self.cred.lock().unwrap();
        match me {
            Me::Live(me) => {
                if me.kind == PairKind::Desktop {
                    c.bootstrap = Bootstrap::Dead;
                }
                c.check = Check::Live { kind: me.kind, permissions: me.permissions.clone() };
                c.me = Some(me);
            }
            Me::Unauthorized => {
                let dead = std::mem::replace(&mut c.held, Held::None);
                c.stored = Stored::None;
                c.check = Check::Unauthorized;
                c.me = None;
                drop(c);
                self.forget(&dead);
            }
            Me::Unreachable(why) => {
                c.check = Check::Unreachable;
                drop(c);
                self.log(&format!("credential: GET /api/me: {why}"));
            }
        }
    }

    /// Deletes a credential from wherever it rests: the store item or `viewer.cred`.
    fn forget(&self, h: &Held) {
        match h {
            Held::Desktop(_) => {
                if let Ok(store) = self.store()
                    && let Err(e) = store.delete(&self.store_key())
                {
                    self.log(&format!("credential: deleting the store item: {e}"));
                }
            }
            Held::Viewer(_) => {
                let _ = std::fs::remove_file(self.dirs.viewer_cred());
            }
            Held::None => {}
        }
    }

    fn revoke_and_forget(&self) {
        let held = self.held();
        if let Some(c) = held.credential()
            && let Err(e) = cp::revoke(&self.http, &self.target(), c)
        {
            self.log(&format!("credential: revoke: {e}"));
        }
        self.forget(&held);
        let mut c = self.cred.lock().unwrap();
        c.held = Held::None;
        c.stored = Stored::Unread;
        c.check = Check::NotChecked;
        c.me = None;
    }

    /// A code of `kind` whose hash workerd already has (minted with Reset pairing), or a fresh
    /// one: minted through `codes.mjs`, workerd restarted with its hash, claimed at once from
    /// memory. The plaintext is never in a URL, the webview, a file or a log.
    fn mint_and_claim(&self, kind: PairKind) -> Result<(), String> {
        let code_kind = match kind {
            PairKind::Desktop => CodeKind::Desktop,
            PairKind::Viewer => CodeKind::Viewer,
            k => return Err(format!("the shell does not claim {k:?} codes")),
        };
        let ready = self.st.lock().unwrap().pending.take_if(|m| m.kind == code_kind);
        let code = match ready {
            Some(m) => m,
            None => {
                let m = crate::stack::mint(&self.paths, &self.dirs, &[code_kind]).map_err(|e| e.to_string())?.pop().ok_or("codes.mjs printed no code")?;
                self.st.lock().unwrap().pending = Some(m);
                let r = self.restart_workerd();
                let m = self.st.lock().unwrap().pending.take().ok_or("the minted code went missing")?;
                r.map_err(|e| format!("restarting workerd for the {code_kind:?} code: {e}"))?;
                m
            }
        };
        match cp::claim(&self.http, &self.target(), &code.code, kind, &self.opts.node_name) {
            Claim::Claimed { device, cookie } => {
                self.log(&format!("credential: claimed {kind:?} {device}"));
                // A refused store is now the store input, so `next` turns to a viewer.
                let _ = self.hold(kind, cookie);
                Ok(())
            }
            Claim::Refused if kind == PairKind::Desktop => {
                self.log("credential: the desktop bootstrap is dead");
                self.cred.lock().unwrap().bootstrap = Bootstrap::Dead;
                Ok(())
            }
            Claim::Refused => Err(format!("the control plane refused a fresh {kind:?} code")),
            Claim::RateLimited => Err("the control plane rate-limited the claim; try again in a minute".into()),
            Claim::Failed(why) => Err(why),
        }
    }

    /// Holds a freshly claimed credential and drops the one it replaces, here and on the server.
    /// A desktop credential the store does not take is revoked at once and the store is recorded
    /// as refused, so `next` turns to a viewer: it never lives in memory alone.
    fn hold(&self, kind: PairKind, cookie: Credential) -> Result<(), NoStore> {
        let old = self.held();
        let new = if kind == PairKind::Desktop { Held::Desktop(cookie.clone()) } else { Held::Viewer(cookie.clone()) };
        match &new {
            Held::Viewer(_) => {
                if let Err(e) = crate::dirs::write_atomic(&self.dirs.viewer_cred(), cookie.expose().as_bytes()) {
                    self.log(&format!("credential: writing viewer.cred: {e}"));
                }
            }
            Held::Desktop(_) => {
                if let Err(no) = self.rest(&cookie) {
                    self.log(&format!("credential: the store did not keep the desktop credential ({}); revoking it", no.detail()));
                    if let Err(e) = cp::revoke(&self.http, &self.target(), &cookie) {
                        self.log(&format!("credential: revoke: {e}; the pair-state watcher tries again"));
                        self.cred.lock().unwrap().unrevoked.push(cookie);
                    }
                    let mut c = self.cred.lock().unwrap();
                    c.store = Some(Err(no.clone()));
                    c.bootstrap = Bootstrap::Dead;
                    return Err(no);
                }
            }
            Held::None => {}
        }
        if let Some(c) = old.credential().filter(|c| Some(*c) != new.credential()) {
            let _ = cp::revoke(&self.http, &self.target(), c);
            if old.stored() != new.stored() {
                self.forget(&old);
            }
        }
        let mut c = self.cred.lock().unwrap();
        c.stored = new.stored();
        c.held = new;
        c.check = Check::NotChecked;
        c.me = None;
        Ok(())
    }

    /// A `Resident` store takes a fresh desktop credential now. A `CheckedOut` one takes it only at
    /// quit, so it shows now, with a throwaway item, that it takes and drops one at all.
    fn rest(&self, cookie: &Credential) -> Result<(), NoStore> {
        let store = self.store()?;
        let key = self.store_key();
        match store.residence() {
            Residence::Resident => store.put(&key, cookie),
            Residence::CheckedOut => {
                let probe = StoreKey { account: format!("probe:{}", key.account), ..key };
                store.put(&probe, &Credential::new("write probe".into())).and_then(|()| store.delete(&probe))
            }
        }
        .map_err(|e| NoStore::Refused(store.kind(), e.to_string()))
    }

    /// `claim_code`: a desktop code from the phone, typed into the setup window. Leaves view-only.
    pub fn claim_code(&self, req: ClaimCodeRequest, w: &dyn Windows) -> ClaimCodeReply {
        let no_store = |no: NoStore| ClaimCodeReply::Rejected { reason: no.rejection() };
        let (reply, claimed) = {
            let _one = self.cred_run.lock().unwrap();
            if let Err(no) = self.store() {
                return no_store(no);
            }
            match cp::claim(&self.http, &self.target(), &req.code, PairKind::Desktop, &self.opts.node_name) {
                Claim::Claimed { device, cookie } => {
                    self.log(&format!("credential: claimed a desktop code from the phone: {device}"));
                    if let Err(e) = self.save_config(|c| c.view_only = false) {
                        self.log(&format!("credential: saving desktop.json: {e}"));
                    }
                    (self.hold(PairKind::Desktop, cookie).map_or_else(no_store, |()| ClaimCodeReply::Claimed { device }), true)
                }
                Claim::Refused => (ClaimCodeReply::Rejected { reason: "That code was not accepted: it is wrong, used or expired. Make a new one on your phone.".into() }, false),
                Claim::RateLimited => (ClaimCodeReply::Rejected { reason: "Too many tries. Wait a minute, then try again.".into() }, false),
                Claim::Failed(why) => (ClaimCodeReply::Rejected { reason: why }, false),
            }
        };
        if claimed {
            if let Err(e) = self.run_credential() {
                self.log(&format!("credential: {e}"));
            }
            w.navigate_main(&self.main_url());
        }
        reply
    }

    /// **View only on this computer**. On: the desktop credential is revoked and forgotten, a
    /// viewer is claimed. Off: full control needs a desktop code from the phone.
    pub fn set_view_only(&self, on: bool, w: &dyn Windows) -> Result<(), String> {
        if on && self.status.snapshot().phone != PhoneState::Paired {
            return Err("Pair a phone first: getting full control back needs it.".into());
        }
        self.save_config(|c| c.view_only = on).map_err(|e| e.to_string())?;
        self.log(&format!("credential: view only {}", if on { "on" } else { "off" }));
        self.run_credential().map_err(|e| e.to_string())?;
        w.navigate_main(&self.main_url());
        Ok(())
    }

    /// "Keyring locked or unavailable", or a store that refused the credential: opens the store
    /// again and runs the decision from the top.
    pub fn retry_credential(&self, w: &dyn Windows) -> Result<(), String> {
        {
            let mut c = self.cred.lock().unwrap();
            c.store = None;
            if matches!(c.held, Held::None) {
                c.stored = Stored::Unread;
            }
            c.check = Check::NotChecked;
        }
        self.run_credential().map_err(|e| e.to_string())?;
        w.navigate_main(&self.main_url());
        Ok(())
    }

    /// From the pair-state watcher: revokes `unrevoked` claims, keeps `approvals` current and
    /// notices a revoked credential.
    pub fn refresh_credential(&self) {
        let Ok(_one) = self.cred_run.try_lock() else { return };
        let unrevoked = std::mem::take(&mut self.cred.lock().unwrap().unrevoked);
        let (done, left): (Vec<_>, Vec<_>) = unrevoked.into_iter().partition(|c| cp::revoke(&self.http, &self.target(), c).is_ok());
        if !done.is_empty() {
            self.log(&format!("credential: revoked {} refused claim(s)", done.len()));
        }
        self.cred.lock().unwrap().unrevoked.extend(left);
        let Some(cred) = self.held().credential().cloned() else { return };
        if !self.cred.lock().unwrap().settled {
            return;
        }
        match cp::me(&self.http, &self.target(), &cred) {
            Me::Live(me) => {
                let changed = {
                    let mut c = self.cred.lock().unwrap();
                    let changed = c.me.as_ref() != Some(&me);
                    c.check = Check::Live { kind: me.kind, permissions: me.permissions.clone() };
                    c.me = Some(me);
                    changed
                };
                if changed {
                    self.publish_credential(self.used_view(), true);
                }
            }
            Me::Unauthorized => {
                drop(_one);
                self.log("credential: the held credential was revoked");
                self.cred.lock().unwrap().check = Check::NotChecked;
                if let Err(e) = self.run_credential() {
                    self.log(&format!("credential: {e}"));
                }
            }
            Me::Unreachable(_) => {}
        }
    }

    /// After Reset pairing raised the epoch: every held credential is revoked, the desktop
    /// bootstrap lives again, and `pending` may hold a code of the wanted kind already in workerd.
    pub(super) fn credential_after_reset(&self) {
        let dead = {
            let mut c = self.cred.lock().unwrap();
            c.bootstrap = Bootstrap::Unknown;
            c.stored = Stored::None;
            c.check = Check::NotChecked;
            c.me = None;
            c.settled = false;
            std::mem::replace(&mut c.held, Held::None)
        };
        self.forget(&dead);
        if let Err(e) = self.run_credential() {
            self.log(&format!("credential after reset: {e}"));
        }
    }

    /// Before workerd's first start: checks the stored credential out and, when nothing is held,
    /// names the code to mint with the node's, so the first launch starts workerd once.
    pub(super) fn premint(&self) -> Option<CodeKind> {
        if self.cred.lock().unwrap().settled || self.st.lock().unwrap().pending.is_some() {
            return None;
        }
        if self.cred.lock().unwrap().stored == Stored::Unread
            && let Err(reason) = self.check_out()
        {
            self.log(&format!("credential: {reason}"));
            self.publish_credential(CredentialView::Failed { reason }, true);
            return None;
        }
        matches!(self.held(), Held::None).then(|| self.wanted_code())
    }

    /// The code kind Reset pairing mints with the phone's, so one workerd restart serves both.
    pub(super) fn wanted_code(&self) -> CodeKind {
        if self.input().wanted() == PairKind::Desktop { CodeKind::Desktop } else { CodeKind::Viewer }
    }

    /// At quit, after the node's process group is gone: a checked-out desktop credential goes
    /// back into the Secret Service for the next launch.
    pub(super) fn write_back(&self) {
        let Held::Desktop(cred) = self.held() else { return };
        let Ok(store) = self.store() else { return };
        if store.residence() != Residence::CheckedOut {
            return;
        }
        match store.put(&self.store_key(), &cred) {
            Ok(()) => self.log("credential: written back to the secret store"),
            Err(e) => self.log(&format!("credential: not written back ({e}); the next launch needs a code from the phone")),
        }
    }
}
