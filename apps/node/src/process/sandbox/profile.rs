//! The SBPL generator. SBPL takes the last rule that matches, so the order of the text is the
//! order of §1.9. Every path and service name is a `-D` parameter; the text holds only
//! constants, so no value from a worktree or a user path can change a rule.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use super::{LoginGrant, Network, SandboxSpec};

const KEYCHAINS: &str = "/Library/Keychains";
/// The files git reads its own pointers and config from in each worktree admin dir.
const ADMIN_FILES: &str = r"/[^/]+/(commondir|gitdir|config|config\.worktree)$";

/// Pure: the SBPL text for `sandbox-exec -p`, plus its `-D` parameters. Paths only; no secret
/// ever enters it. The order: (1) deny reads under HOME and /Library/Keychains; (2) allow
/// `home_readable`; (3) deny `denied_anywhere`; (4) allow `carve_outs`, and the metadata (not
/// the listing) of every ancestor of a `home_readable` or `carve_outs` path, since realpath
/// stats each parent (P0-A: Codex on CODEX_HOME, node on ~/.nvm); (5) deny the re-denied credential names inside
/// `home_readable`; then deny every write, allow `writable`, deny `read_only` and `fixed_dirs`;
/// then deny `file-link` and `file-clone` from any denied root and allow them from
/// `carve_outs`; then mach, Apple Events, unix sockets, other processes and the network.
pub fn profile(spec: &SandboxSpec) -> (String, Vec<(String, PathBuf)>) {
    let LoginGrant::None = spec.grant;
    let mut p = Params::default();
    let mut t = String::from("(version 1)\n(allow default)\n");
    let keychains = PathBuf::from(KEYCHAINS);
    let read_denied: Vec<&PathBuf> = [&spec.home, &keychains].into_iter().chain(&spec.denied_anywhere).collect();

    t.push_str(";; (1) reads under HOME and /Library/Keychains\n");
    rule(&mut t, "deny file-read*", subpaths(&mut p, [&spec.home, &keychains]));
    t.push_str(";; (2) home_readable\n");
    rule(&mut t, "allow file-read*", subpaths(&mut p, &spec.home_readable));
    t.push_str(";; (3) denied_anywhere\n");
    rule(&mut t, "deny file-read*", subpaths(&mut p, &spec.denied_anywhere));
    t.push_str(";; (4) carve_outs\n");
    rule(&mut t, "allow file-read*", subpaths(&mut p, &spec.carve_outs));
    let ancestors = spec.home_readable.iter().chain(&spec.carve_outs).map(|d| format!("(path-ancestors {})", p.name(d))).collect();
    rule(&mut t, "allow file-read-metadata", ancestors);
    t.push_str(";; (5) credential names re-denied inside home_readable\n");
    if let Some(names) = names_regex(&spec.redenied_names) {
        let roots = subpaths(&mut p, &spec.home_readable);
        if !roots.is_empty() {
            let _ = writeln!(t, "(deny file-read* (require-all (require-any {}) (regex #\"{names}\")))", roots.join(" "));
        }
    }

    t.push_str(";; writes\n(deny file-write*)\n");
    rule(&mut t, "allow file-write*", subpaths(&mut p, &spec.writable));
    let mut ro = subpaths(&mut p, &spec.read_only);
    if let Some(admin) = &spec.read_only_admin {
        ro.push(format!("(require-all (subpath {}) (regex #\"{ADMIN_FILES}\"))", p.name(admin)));
    }
    rule(&mut t, "deny file-write*", ro);
    rule(&mut t, "deny file-write*", literals(&mut p, &spec.fixed_dirs));

    t.push_str(";; no second name for a denied file\n");
    rule(&mut t, "deny file-link file-clone", subpaths(&mut p, read_denied.iter().copied()));
    rule(&mut t, "allow file-link file-clone", subpaths(&mut p, &spec.carve_outs));

    t.push_str(";; services that act for the agent\n(deny mach-lookup)\n");
    let services: Vec<String> = spec.mach_allow.iter().map(|s| format!("(global-name {})", p.name(Path::new(s)))).collect();
    rule(&mut t, "allow mach-lookup", services);
    t.push_str("(deny appleevent-send)\n(deny network-outbound (remote unix-socket))\n");
    let mut sockets: Vec<String> = spec.carve_outs.iter().map(|d| format!("(remote unix-socket (subpath {}))", p.name(d))).collect();
    sockets.extend(spec.unix_socket_allow.iter().map(|s| format!("(remote unix-socket (path-literal {}))", p.name(s))));
    rule(&mut t, "allow network-outbound", sockets);

    t.push_str(concat!(
        ";; other processes\n",
        "(deny process-info*)\n(allow process-info* (target same-sandbox))\n",
        "(deny sysctl-read (sysctl-name-prefix \"kern.procargs\"))\n",
        "(deny mach-priv-task-port mach-task-name)\n(allow mach-task-name (target same-sandbox))\n",
        "(deny signal)\n(allow signal (target same-sandbox))\n",
    ));
    if spec.network == Network::LoopbackOnly {
        t.push_str(";; loopback only\n(deny network-outbound (remote ip))\n(allow network-outbound (remote ip \"localhost:*\"))\n");
    }
    (t, p.list)
}

/// Names each distinct path once, in order of first use.
#[derive(Default)]
struct Params {
    list: Vec<(String, PathBuf)>,
}

impl Params {
    fn name(&mut self, path: &Path) -> String {
        let i = match self.list.iter().position(|(_, p)| p == path) {
            Some(i) => i,
            None => {
                self.list.push((format!("P{}", self.list.len()), path.to_path_buf()));
                self.list.len() - 1
            }
        };
        format!("(param \"{}\")", self.list[i].0)
    }
}

fn subpaths<'a>(p: &mut Params, paths: impl IntoIterator<Item = &'a PathBuf>) -> Vec<String> {
    paths.into_iter().map(|d| format!("(subpath {})", p.name(d))).collect()
}

fn literals<'a>(p: &mut Params, paths: impl IntoIterator<Item = &'a PathBuf>) -> Vec<String> {
    paths.into_iter().map(|d| format!("(literal {})", p.name(d))).collect()
}

/// An empty filter list would make the rule match everything, so it emits nothing.
fn rule(t: &mut String, action: &str, filters: Vec<String>) {
    if !filters.is_empty() {
        let _ = writeln!(t, "({action}\n  {})", filters.join("\n  "));
    }
}

/// The re-denied names as one anchored regex. A name is shipped data, not a user path, and
/// one with a character outside `[A-Za-z0-9._/-]` is dropped rather than spliced.
fn names_regex(names: &[String]) -> Option<String> {
    let ok = |n: &&String| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b));
    let alts: Vec<String> = names.iter().filter(ok).map(|n| n.replace('.', r"\.")).collect();
    (!alts.is_empty()).then(|| format!("/({})$", alts.join("|")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pb(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    fn spec() -> SandboxSpec {
        SandboxSpec {
            home: pb("/Users/u"),
            home_readable: vec![pb("/Users/u/.cargo/bin")],
            denied_anywhere: vec![pb("/w"), pb("/d"), pb("/Volumes")],
            carve_outs: vec![pb("/w/homes/s"), pb("/w/worktrees/s")],
            redenied_names: vec!["credentials.toml".into(), "etc/npmrc".into(), "bad\"name".into()],
            writable: vec![pb("/w/homes/s"), pb("/w/worktrees/s"), pb("/dev/null")],
            read_only: vec![pb("/w/homes/s/.codex/config.toml")],
            read_only_admin: Some(pb("/w/repos/r/.git/worktrees")),
            fixed_dirs: vec![pb("/w/homes/s")],
            mach_allow: vec!["com.apple.logd".into()],
            unix_socket_allow: vec![pb("/private/var/run/syslog")],
            network: Network::Any,
            grant: LoginGrant::None,
        }
    }

    fn at(text: &str, needle: &str) -> usize {
        text.find(needle).unwrap_or_else(|| panic!("{needle:?} not in profile:\n{text}"))
    }

    #[test]
    fn the_profile_text_has_the_five_read_steps_in_order_and_the_carve_outs_after_denied_anywhere() {
        let (text, params) = profile(&spec());
        let name = |path: &str| params.iter().find(|(_, p)| p == Path::new(path)).map(|(n, _)| n.clone()).unwrap();
        let (home, cargo, w, carve) = (name("/Users/u"), name("/Users/u/.cargo/bin"), name("/w"), name("/w/homes/s"));
        let steps = [
            at(&text, &format!("(deny file-read*\n  (subpath (param \"{home}\"))")),
            at(&text, &format!("(allow file-read*\n  (subpath (param \"{cargo}\"))")),
            at(&text, &format!("(deny file-read*\n  (subpath (param \"{w}\"))")),
            at(&text, &format!("(allow file-read*\n  (subpath (param \"{carve}\"))")),
            at(&text, r#"(regex #"/(credentials\.toml|etc/npmrc)$")"#),
        ];
        assert!(steps.windows(2).all(|s| s[0] < s[1]), "read steps out of order: {steps:?}\n{text}");
        let writes = at(&text, "(deny file-write*)\n");
        assert!(steps[4] < writes);
        assert!(writes < at(&text, "(deny file-link file-clone"));
        assert!(at(&text, "(deny file-link file-clone") < at(&text, "(allow file-link file-clone"));
        assert!(!text.contains("bad"), "a name outside the allowed characters is not spliced");
    }

    #[test]
    fn every_path_and_service_is_a_parameter() {
        let (text, params) = profile(&spec());
        let values: Vec<&str> = params.iter().map(|(_, p)| p.to_str().unwrap()).collect();
        assert_eq!(
            values,
            [
                "/Users/u", "/Library/Keychains", "/Users/u/.cargo/bin", "/w", "/d", "/Volumes", "/w/homes/s", "/w/worktrees/s",
                "/dev/null", "/w/homes/s/.codex/config.toml", "/w/repos/r/.git/worktrees", "com.apple.logd", "/private/var/run/syslog",
            ]
        );
        for v in values {
            assert!(!text.contains(&format!("\"{v}\"")), "{v} spliced into the text");
        }
        assert!(text.contains(
            "(allow file-read-metadata\n  (path-ancestors (param \"P2\"))\n  (path-ancestors (param \"P6\"))\n  (path-ancestors (param \"P7\")))"
        ));
    }

    #[test]
    fn empty_lists_emit_no_rule_that_would_match_everything() {
        let mut s = spec();
        s.mach_allow.clear();
        s.unix_socket_allow.clear();
        s.carve_outs.clear();
        s.home_readable.clear();
        let (text, _) = profile(&s);
        assert!(!text.contains("(allow mach-lookup"));
        assert!(!text.contains("(allow network-outbound"));
        assert!(!text.contains("(allow file-link"));
        assert!(!text.contains("require-any"));
        assert!(text.contains("(deny mach-lookup)\n"));
    }

    #[test]
    fn loopback_only_denies_other_hosts() {
        let mut s = spec();
        assert!(!profile(&s).0.contains("(remote ip"));
        s.network = Network::LoopbackOnly;
        assert!(profile(&s).0.ends_with("(deny network-outbound (remote ip))\n(allow network-outbound (remote ip \"localhost:*\"))\n"));
    }
}
