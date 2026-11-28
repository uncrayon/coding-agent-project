//! What `hello` advertises (§1.7): each feature with what it needs. Peer binding gates `agents`
//! and `leases`, and every installed harness, since without it no session token is accepted.
//! `logins` (M5.2 §1.3) always comes with `capabilities`, so its control plane takes offer
//! changes as `capabilities` frames.

use alethio_node::peer::PeerSupport;
use alethio_protocol::{HarnessInfo, HarnessState};

#[derive(Clone, Copy)]
enum Needs {
    Nothing,
    Peer,
    Flag(&'static str),
}

const FEATURES: &[(&str, Needs)] = &[
    ("agents", Needs::Peer),
    ("capabilities", Needs::Nothing),
    // A Cloudflare machine (docs/CLOUDFLARE-COMPUTE.md §4): for the machine's label only.
    ("cloudflare_compute", Needs::Flag("cloudflare_compute")),
    ("endpoints", Needs::Nothing),
    ("leases", Needs::Peer),
    ("logins", Needs::Nothing),
    // The Claude login's shapes (`anthropic`, `excludes_other_login`): a control plane sends them
    // only to a node that names this.
    ("logins_anthropic", Needs::Nothing),
    ("mixed_funding_v1", Needs::Peer),
    ("mirror", Needs::Flag("mirror")),
];

pub fn advertised(peer: &PeerSupport, flags: &[&str]) -> Vec<String> {
    FEATURES
        .iter()
        .filter(|(_, needs)| match needs {
            Needs::Nothing => true,
            Needs::Peer => *peer == PeerSupport::Verified,
            Needs::Flag(f) => flags.contains(f),
        })
        .map(|(name, _)| name.to_string())
        .collect()
}

pub fn gate_harnesses(peer: &PeerSupport, harnesses: &mut [HarnessInfo]) {
    let PeerSupport::Unavailable(reason) = peer else { return };
    for h in harnesses.iter_mut().filter(|h| h.state != HarnessState::NotInstalled) {
        h.state = HarnessState::Broken;
        h.detail = Some(format!("peer binding unavailable: {reason}"));
        h.probe = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alethio_protocol::{ApprovalModel, AuthMode, HarnessId};

    fn harness(id: &str, state: HarnessState) -> HarnessInfo {
        HarnessInfo {
            id: HarnessId::parse(id).unwrap(),
            version: "1".into(),
            adapter_version: "1".into(),
            models: vec![],
            efforts: vec![],
            state,
            detail: None,
            approval_model: ApprovalModel::PerTool,
            auth: AuthMode::GatewayApiKey,
            probe: None,
            logins: Vec::new(),
        }
    }

    #[test]
    fn a_verified_node_advertises_agents_endpoints_and_leases_and_mirror_only_when_asked() {
        assert_eq!(advertised(&PeerSupport::Verified, &[]), ["agents", "capabilities", "endpoints", "leases", "logins", "logins_anthropic", "mixed_funding_v1"]);
        assert_eq!(advertised(&PeerSupport::Verified, &["mirror"]), ["agents", "capabilities", "endpoints", "leases", "logins", "logins_anthropic", "mixed_funding_v1", "mirror"]);
    }

    #[test]
    fn a_node_whose_self_test_fails_advertises_neither_agents_nor_leases() {
        let failed = PeerSupport::Unavailable("no socket table".into());
        assert_eq!(advertised(&failed, &["mirror"]), ["capabilities", "endpoints", "logins", "logins_anthropic", "mirror"]);
    }

    #[test]
    fn every_installed_harness_is_broken_with_the_peer_detail_when_the_self_test_fails() {
        let mut hs = vec![harness("codex", HarnessState::Ready), harness("dsh", HarnessState::Broken), harness("pi", HarnessState::NotInstalled)];
        gate_harnesses(&PeerSupport::Unavailable("no socket table".into()), &mut hs);
        let got: Vec<(HarnessState, Option<&str>)> = hs.iter().map(|h| (h.state, h.detail.as_deref())).collect();
        let detail = Some("peer binding unavailable: no socket table");
        assert_eq!(got, [(HarnessState::Broken, detail), (HarnessState::Broken, detail), (HarnessState::NotInstalled, None)]);
        let mut ok = vec![harness("codex", HarnessState::Ready)];
        gate_harnesses(&PeerSupport::Verified, &mut ok);
        assert_eq!(ok[0].state, HarnessState::Ready);
    }
}
