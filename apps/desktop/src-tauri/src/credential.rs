//! Which credential the shell holds, as one pure decision (docs/M5.1-PLAN.md §1.4), table-tested
//! over every input. `app::cred` runs the actions; this module only chooses them.

use alethio_protocol::{PairKind, Permission, SecretStoreKind};

use crate::secret_store::{Credential, Residence};

/// What the shell holds in memory. `Unread` until this run has read the store and `viewer.cred`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stored {
    Unread,
    None,
    Desktop,
    Viewer,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Check {
    NotChecked,
    Live { kind: PairKind, permissions: Vec<Permission> },
    Unauthorized,
    Unreachable,
}

/// `Dead` after a claim of a fresh desktop code was refused, or once this run held a live desktop
/// credential: the desktop bootstrap dies at its first claim (docs/M5.1-PLAN.md §1.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Bootstrap {
    Unknown,
    Dead,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CredInput {
    /// The store and its residence, or the `NoSecretStore` detail.
    pub store: Result<(SecretStoreKind, Residence), String>,
    pub view_only: bool,
    pub phone_paired: bool,
    pub stored: Stored,
    pub check: Check,
    pub bootstrap: Bootstrap,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CredAction {
    /// Read the store item (deleting it when `CheckedOut`) and `run/viewer.cred` into memory.
    CheckOut,
    /// `GET /api/me` with the held credential.
    Verify,
    Use,
    MintAndClaim(PairKind),
    /// `POST /api/me/revoke` with the held desktop credential, then delete it everywhere.
    RevokeAndForget,
    AskForCode(String),
    /// workerd does not answer yet.
    Wait,
}

pub const ASK_PHONE: &str = "Needs a code from your phone: on your phone open Settings, Pair, Desktop, then enter the code here.";
pub const ASK_RESET: &str = "No phone is paired, and getting full control back needs one: Reset pairing gives this computer a new credential.";

impl CredInput {
    /// The kind this run should hold: a viewer without a store or by choice, else the desktop's own.
    pub fn wanted(&self) -> PairKind {
        if self.store.is_err() || self.view_only { PairKind::Viewer } else { PairKind::Desktop }
    }
}

pub fn next(i: &CredInput) -> CredAction {
    let wanted = i.wanted();
    if i.stored == Stored::Unread {
        return CredAction::CheckOut;
    }
    if i.stored != Stored::None && i.check == Check::NotChecked {
        return CredAction::Verify;
    }
    if i.check == Check::Unreachable {
        return CredAction::Wait;
    }
    if i.stored == Stored::Desktop && wanted == PairKind::Viewer {
        return CredAction::RevokeAndForget;
    }
    if i.stored != Stored::None
        && let Check::Live { kind, .. } = &i.check
        && *kind == wanted
    {
        return CredAction::Use;
    }
    match wanted {
        PairKind::Viewer => CredAction::MintAndClaim(PairKind::Viewer),
        _ if i.bootstrap == Bootstrap::Dead => CredAction::AskForCode(if i.phone_paired { ASK_PHONE } else { ASK_RESET }.into()),
        _ => CredAction::MintAndClaim(PairKind::Desktop),
    }
}

/// What the scheme handler adds to the webview's requests.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Held {
    None,
    Desktop(Credential),
    Viewer(Credential),
}

impl Held {
    pub fn credential(&self) -> Option<&Credential> {
        match self {
            Held::None => None,
            Held::Desktop(c) | Held::Viewer(c) => Some(c),
        }
    }

    pub fn stored(&self) -> Stored {
        match self {
            Held::None => Stored::None,
            Held::Desktop(_) => Stored::Desktop,
            Held::Viewer(_) => Stored::Viewer,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stores() -> [Result<(SecretStoreKind, Residence), String>; 3] {
        [Err("no D-Bus session bus".into()), Ok((SecretStoreKind::Keychain, Residence::Resident)), Ok((SecretStoreKind::SecretService, Residence::CheckedOut))]
    }

    fn checks() -> Vec<Check> {
        vec![
            Check::NotChecked,
            Check::Live { kind: PairKind::Desktop, permissions: vec![Permission::Act, Permission::Read] },
            Check::Live { kind: PairKind::Viewer, permissions: vec![Permission::Read] },
            Check::Unauthorized,
            Check::Unreachable,
        ]
    }

    /// Every `CredInput`: 3 stores × 2 × 2 × 4 stored × 5 checks × 2 bootstraps.
    fn every_input() -> Vec<CredInput> {
        let mut all = vec![];
        for store in stores() {
            for view_only in [false, true] {
                for phone_paired in [false, true] {
                    for stored in [Stored::Unread, Stored::None, Stored::Desktop, Stored::Viewer] {
                        for check in checks() {
                            for bootstrap in [Bootstrap::Unknown, Bootstrap::Dead] {
                                all.push(CredInput { store: store.clone(), view_only, phone_paired, stored, check: check.clone(), bootstrap });
                            }
                        }
                    }
                }
            }
        }
        all
    }

    /// The control plane as the shell sees it: which credentials are live and whether the desktop
    /// bootstrap is spent. Running `next` against it must end in `Use` or `AskForCode`.
    #[derive(Clone, Debug)]
    struct World {
        input: CredInput,
        held_live: bool,
        desktop_bootstrap_alive: bool,
        mints: usize,
        revokes: usize,
    }

    fn run(mut w: World) -> (CredAction, World) {
        for _ in 0..8 {
            let a = next(&w.input);
            let i = &mut w.input;
            match &a {
                CredAction::Use | CredAction::AskForCode(_) => return (a, w),
                CredAction::CheckOut => i.stored = if i.stored == Stored::Unread { Stored::None } else { i.stored },
                CredAction::Verify => {
                    let kind = if i.stored == Stored::Desktop { PairKind::Desktop } else { PairKind::Viewer };
                    i.check = if w.held_live { Check::Live { kind, permissions: vec![Permission::Read] } } else { Check::Unauthorized };
                    if kind == PairKind::Desktop && w.held_live {
                        i.bootstrap = Bootstrap::Dead;
                    }
                }
                CredAction::Wait => i.check = Check::NotChecked,
                CredAction::RevokeAndForget => {
                    w.revokes += 1;
                    w.held_live = false;
                    i.stored = Stored::Unread;
                    i.check = Check::NotChecked;
                }
                CredAction::MintAndClaim(k) => {
                    w.mints += 1;
                    if *k == PairKind::Desktop && !w.desktop_bootstrap_alive {
                        i.bootstrap = Bootstrap::Dead;
                    } else {
                        if *k == PairKind::Desktop {
                            w.desktop_bootstrap_alive = false;
                        }
                        i.stored = if *k == PairKind::Desktop { Stored::Desktop } else { Stored::Viewer };
                        i.check = Check::NotChecked;
                        w.held_live = true;
                    }
                }
            }
        }
        panic!("no end within 8 actions from {:?}", w.input)
    }

    #[test]
    fn next_covers_every_input() {
        let all = every_input();
        assert_eq!(all.len(), 3 * 2 * 2 * 4 * 5 * 2);
        for i in &all {
            let a = next(i);
            let wanted = i.wanted();
            match &a {
                CredAction::CheckOut => assert_eq!(i.stored, Stored::Unread, "{i:?}"),
                CredAction::Verify => assert!(matches!(i.stored, Stored::Desktop | Stored::Viewer) && i.check == Check::NotChecked, "{i:?}"),
                CredAction::Wait => assert_eq!(i.check, Check::Unreachable, "{i:?}"),
                CredAction::RevokeAndForget => assert!(i.stored == Stored::Desktop && wanted == PairKind::Viewer, "{i:?}"),
                CredAction::Use => assert!(matches!(&i.check, Check::Live { kind, .. } if *kind == wanted) && i.stored != Stored::None, "{i:?}"),
                CredAction::MintAndClaim(PairKind::Desktop) => assert!(i.store.is_ok() && !i.view_only && i.bootstrap == Bootstrap::Unknown, "{i:?}"),
                CredAction::MintAndClaim(PairKind::Viewer) => assert_eq!(wanted, PairKind::Viewer, "{i:?}"),
                CredAction::MintAndClaim(k) => panic!("minted {k:?} for {i:?}"),
                CredAction::AskForCode(why) => {
                    assert!(wanted == PairKind::Desktop && i.bootstrap == Bootstrap::Dead, "{i:?}");
                    assert_eq!(why, if i.phone_paired { ASK_PHONE } else { ASK_RESET });
                }
            }
            for held_live in [false, true] {
                for desktop_bootstrap_alive in [false, true] {
                    let (end, w) = run(World { input: i.clone(), held_live, desktop_bootstrap_alive, mints: 0, revokes: 0 });
                    if let CredAction::Use = end {
                        assert!(matches!(&w.input.check, Check::Live { kind, .. } if *kind == wanted));
                    }
                    assert!(w.mints <= 2, "{i:?}: {} mints", w.mints);
                    if wanted == PairKind::Viewer {
                        assert_eq!(end, CredAction::Use, "a viewer is always reachable: {i:?}");
                    }
                }
            }
        }
    }

    fn input(store: Result<(SecretStoreKind, Residence), String>, stored: Stored, check: Check) -> CredInput {
        CredInput { store, view_only: false, phone_paired: true, stored, check, bootstrap: Bootstrap::Unknown }
    }

    const SS: (SecretStoreKind, Residence) = (SecretStoreKind::SecretService, Residence::CheckedOut);
    const KC: (SecretStoreKind, Residence) = (SecretStoreKind::Keychain, Residence::Resident);

    #[test]
    fn a_stored_live_credential_mints_no_code() {
        for store in [SS, KC] {
            let i = input(Ok(store), Stored::Unread, Check::NotChecked);
            let (end, w) = run(World { input: i, held_live: false, desktop_bootstrap_alive: true, mints: 0, revokes: 0 });
            assert_eq!((end, w.mints), (CredAction::Use, 1), "nothing stored: one mint");
            let i = input(Ok(store), Stored::Desktop, Check::NotChecked);
            assert_eq!(next(&i), CredAction::Verify);
            let live = input(Ok(store), Stored::Desktop, Check::Live { kind: PairKind::Desktop, permissions: vec![Permission::Act, Permission::Read] });
            assert_eq!(next(&live), CredAction::Use);
            let (end, w) = run(World { input: i, held_live: true, desktop_bootstrap_alive: false, mints: 0, revokes: 0 });
            assert_eq!((end, w.mints), (CredAction::Use, 0));
        }
    }

    #[test]
    fn no_store_means_a_viewer_with_the_reason() {
        let i = input(Err("no D-Bus session bus".into()), Stored::None, Check::NotChecked);
        assert_eq!(i.wanted(), PairKind::Viewer);
        assert_eq!(next(&i), CredAction::MintAndClaim(PairKind::Viewer));
        let viewer = CredInput { stored: Stored::Viewer, check: Check::Live { kind: PairKind::Viewer, permissions: vec![Permission::Read] }, ..i };
        assert_eq!(next(&viewer), CredAction::Use);
    }

    #[test]
    fn view_only_revokes_and_forgets_the_desktop_credential() {
        let live = Check::Live { kind: PairKind::Desktop, permissions: vec![Permission::Act, Permission::Read] };
        for check in [live, Check::Unauthorized] {
            let i = CredInput { view_only: true, ..input(Ok(SS), Stored::Desktop, check) };
            assert_eq!(next(&i), CredAction::RevokeAndForget);
        }
        let i = CredInput { view_only: true, ..input(Ok(KC), Stored::Desktop, Check::NotChecked) };
        let (end, w) = run(World { input: i, held_live: true, desktop_bootstrap_alive: false, mints: 0, revokes: 0 });
        assert_eq!((end, w.revokes, w.input.stored), (CredAction::Use, 1, Stored::Viewer));
    }

    #[test]
    fn a_dead_bootstrap_asks_for_a_code_or_reset() {
        let dead = |phone_paired| CredInput { phone_paired, bootstrap: Bootstrap::Dead, ..input(Ok(SS), Stored::None, Check::NotChecked) };
        assert_eq!(next(&dead(true)), CredAction::AskForCode(ASK_PHONE.into()));
        assert_eq!(next(&dead(false)), CredAction::AskForCode(ASK_RESET.into()));
        let refused = input(Ok(SS), Stored::Desktop, Check::Unauthorized);
        assert_eq!(next(&refused), CredAction::MintAndClaim(PairKind::Desktop));
        let (end, _) = run(World { input: refused, held_live: false, desktop_bootstrap_alive: false, mints: 0, revokes: 0 });
        assert_eq!(end, CredAction::AskForCode(ASK_PHONE.into()), "a refused fresh desktop code marks the bootstrap dead");
        let viewer_wants_full = CredInput { bootstrap: Bootstrap::Dead, ..input(Ok(SS), Stored::Viewer, Check::Live { kind: PairKind::Viewer, permissions: vec![Permission::Read] }) };
        assert_eq!(next(&viewer_wants_full), CredAction::AskForCode(ASK_PHONE.into()));
    }

    #[test]
    fn an_unreachable_control_plane_waits() {
        assert_eq!(next(&input(Ok(SS), Stored::Desktop, Check::Unreachable)), CredAction::Wait);
    }

    #[test]
    fn held_prints_redacted() {
        let h = Held::Desktop(Credential::new("cookie-value-abcdefghijklmnop".into()));
        assert!(!format!("{h:?}").contains("cookie-value"));
        assert_eq!(h.stored(), Stored::Desktop);
    }
}
