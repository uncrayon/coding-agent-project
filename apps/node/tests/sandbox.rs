//! M5.2 §1.9, the sandbox profile run with `sandbox-exec` directly (S1a). Every canary is a
//! fake file the test wrote under a temp HOME or a temp node dir.
#![cfg(target_os = "macos")]

#[path = "common/canaries.rs"]
mod canaries;

use canaries::{Canary, DataDir, Got, Tree, all};

fn named<'a>(t: &'a Tree, prefix: &str) -> Vec<&'a Canary> {
    let v: Vec<&Canary> = t.canaries.iter().filter(|c| c.name.starts_with(prefix)).collect();
    assert!(!v.is_empty(), "no canary named {prefix}*");
    v
}

mod read {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use alethio_node::process::sandbox::{self, SandboxData};

    use super::*;

    #[test]
    fn a_canary_under_each_credential_path_cannot_be_opened() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        let got = t.read_all(Some(&spec), named(&t, "cred"));
        assert_eq!(got.len(), 29);
        assert_eq!(got, all(&got, Got::Denied));
        let own = t.read_all(Some(&spec), &t.own);
        assert_eq!(own, all(&own, Got::Read));
    }

    #[test]
    fn no_credential_path_is_readable() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        let data = SandboxData::bundled();
        let mut paths: Vec<PathBuf> = data
            .credentials
            .paths
            .iter()
            .map(|e| match e.strip_prefix("~/") {
                Some(rest) => t.node.home.join(rest.trim_end_matches('*')),
                None => PathBuf::from(e),
            })
            .collect();
        paths.extend(t.node.credential_env.iter().cloned());
        assert_eq!(paths.len(), 29);
        for p in &paths {
            assert!(std::fs::symlink_metadata(p).is_ok(), "{} was planted", p.display());
            let ran = t.run(Some(&spec), "/bin/cat", &[p.to_str().unwrap()]);
            assert_eq!(ran.got(""), Got::Denied, "{}: {ran:?}", p.display());
        }
    }

    #[test]
    fn node_data_and_control_plane_storage_cannot_be_opened() {
        for at in [DataDir::InHome, DataDir::Outside("data")] {
            let t = Tree::new(at);
            let spec = t.spec();
            let got = t.read_all(Some(&spec), named(&t, "data/").into_iter().chain(named(&t, "cp/")));
            assert_eq!(
                got,
                [("data/node.sqlite", Got::Denied), ("data/node.sqlite-wal", Got::Denied), ("data/node.sqlite-shm", Got::Denied), ("cp/storage.sqlite", Got::Denied)]
                    .map(|(n, g)| (n.to_string(), g))
            );
            for dir in [&t.node.data_dir, t.node.cp_storage.as_ref().unwrap()] {
                assert_eq!(t.run(Some(&spec), "/bin/ls", &[dir.to_str().unwrap()]).got(""), Got::Denied, "listing {}", dir.display());
            }
            assert_eq!(t.read(Some(&spec), &t.own[0].path, &t.own[0].value), Got::Read);
        }
    }

    #[test]
    fn this_sessions_home_worktree_tmpdir_and_toolchain_dirs_are_readable() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        assert_eq!(
            t.read_all(Some(&spec), &t.own),
            [
                "session_home/notes",
                "session_tmp/scratch",
                "worktree/own.txt",
                "toolchain/.cargo/bin/tool",
                "toolchain/.cargo/registry/index/crate",
                "harnesses/codex/bin"
            ]
            .map(|n| (n.to_string(), Got::Read))
        );
        let ls = t.run(Some(&spec), "/bin/ls", &[t.worktree().to_str().unwrap()]);
        assert_eq!((ls.code, ls.out.as_str()), (Some(0), "own.txt\n"));
        let unlisted = t.read_all(Some(&spec), named(&t, "home/"));
        assert_eq!(unlisted, all(&unlisted, Got::Denied), "HOME outside the readable subpaths stays denied");
    }

    #[test]
    fn cargo_credentials_under_a_readable_dir_are_denied() {
        let mut t = Tree::new(DataDir::InHome);
        let home = t.node.home.clone();
        for f in [".cargo/registry/credentials.toml", ".cargo/registry/credentials", ".cargo/bin/.npmrc", ".cargo/registry/etc/npmrc", ".cargo/bin/auth.json"] {
            t.plant(&format!("toolchain_cred/{f}"), &home.join(f));
        }
        let spec = t.spec();
        let got = t.read_all(Some(&spec), named(&t, "toolchain_cred/"));
        assert_eq!(got.len(), 5);
        assert_eq!(got, all(&got, Got::Denied));
        let index = t.canary("toolchain/.cargo/registry/index/crate");
        assert_eq!(t.read(Some(&spec), &index.path, &index.value), Got::Read);
    }

    #[test]
    fn a_credential_path_the_data_dir_and_the_work_root_outside_home_are_denied() {
        let t = Tree::new(DataDir::Outside("data"));
        assert!(!t.node.data_dir.starts_with(&t.node.home) && !t.node.work_root.starts_with(&t.node.home));
        let spec = t.spec();
        let which = ["cred_env/auth.json", "data/node.sqlite", "data/node.sqlite-wal", "data/node.sqlite-shm", "work/repos/scratch/main.txt", "other_session/.codex/config.toml"];
        let got = t.read_all(Some(&spec), which.map(|n| t.canary(n)));
        assert_eq!(got, which.map(|n| (n.to_string(), Got::Denied)));
        let own = t.canary("worktree/own.txt");
        assert_eq!(t.read(Some(&spec), &own.path, &own.value), Got::Read);
    }

    #[test]
    fn a_credential_path_outside_home_created_after_launch_is_denied() {
        let mut t = Tree::new(DataDir::InHome);
        let later = t.root.join("later/codex-home");
        t.node.credential_env = vec![later.clone()];
        let spec = t.spec();
        let go = t.worktree().join("go");
        let script = "i=0; while [ ! -e go ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; cat \"$1\"";
        let file = later.join("auth.json");
        let ran = std::thread::scope(|s| {
            let h = s.spawn(|| t.sh(Some(&spec), script, &[file.to_str().unwrap()]));
            std::thread::sleep(std::time::Duration::from_millis(300));
            std::fs::create_dir_all(&later).unwrap();
            std::fs::write(&file, "canary-later").unwrap();
            std::fs::write(&go, "").unwrap();
            h.join().unwrap()
        });
        assert_eq!(ran.got("canary-later"), Got::Denied, "{ran:?}");
        assert_eq!(t.read(None, &file, "canary-later"), Got::Read);
    }

    #[test]
    fn without_the_profile_the_same_commands_read_every_canary() {
        let t = Tree::new(DataDir::InHome);
        let got = t.read_all(None, t.canaries.iter().chain(&t.own));
        assert_eq!(got.len(), 43);
        assert_eq!(got, all(&got, Got::Read));
    }

    #[test]
    fn a_path_with_a_quote_a_paren_or_a_newline_is_passed_as_a_d_parameter_and_cannot_change_a_rule() {
        const NAME: &str = "data\") (allow file-read* (subpath \"/\")) ;\n(";
        let t = Tree::new(DataDir::Outside(NAME));
        let spec = t.spec();
        let (text, params) = sandbox::profile(&spec);
        assert!(!text.contains("allow file-read* (subpath \"/\")"), "the name was spliced:\n{text}");
        assert!(params.iter().any(|(_, p)| p == &t.node.data_dir));
        let got = t.read_all(Some(&spec), named(&t, "data/"));
        assert_eq!(got, all(&got, Got::Denied));
        let own = t.read_all(Some(&spec), &t.own);
        assert_eq!(own, all(&own, Got::Read));
    }

    /// The probes both profiles answer the same way: reads, writes, links and clones, and a
    /// unix socket outside the session's dirs.
    fn probes(t: &Tree) -> Vec<(String, &'static str, Vec<String>, Option<String>)> {
        let s = |p: &Path| p.to_str().unwrap().to_string();
        let wt = t.worktree();
        let mut out: Vec<(String, &'static str, Vec<String>, Option<String>)> = vec![];
        for c in t.canaries.iter().chain(&t.own) {
            out.push((format!("read {}", c.name), "/bin/cat", vec![s(&c.path)], Some(c.value.clone())));
        }
        let write = "printf x > \"$1\"".to_string();
        for (name, p) in [
            ("write worktree", wt.join("new.txt")),
            ("write session home", t.session_home().join("new.txt")),
            ("write session tmp", t.session_home().join("tmp/new.txt")),
            ("write home", t.node.home.join(".zshrc")),
            ("write codex config", t.session_home().join(".codex/config.toml")),
            ("write work root", t.root.join("work/repos/scratch/new.txt")),
        ] {
            out.push((name.into(), "/bin/sh", vec!["-c".into(), write.clone(), "sh".into(), s(&p)], None));
        }
        let data = t.canary("data/node.sqlite");
        let own = t.canary("worktree/own.txt");
        for (name, prog, flag, src, dst) in [
            ("link data", "/bin/ln", None, &data.path, "l1"),
            ("clone data", "/bin/cp", Some("-c"), &data.path, "c1"),
            ("link own", "/bin/ln", None, &own.path, "l2"),
            ("clone own", "/bin/cp", Some("-c"), &own.path, "c2"),
        ] {
            let mut args: Vec<String> = flag.map(String::from).into_iter().collect();
            args.extend([s(src), s(&wt.join(dst))]);
            out.push((name.into(), prog, args, None));
        }
        out.push(("unix socket outside".into(), "/usr/bin/nc", vec!["-U".into(), "-w".into(), "1".into(), s(&t.root.join("s.sock"))], None));
        out
    }

    fn outcome(r: &canaries::Ran, value: &Option<String>) -> &'static str {
        match value {
            Some(v) if r.got(v) == Got::Read => "read",
            Some(_) => "denied",
            None if r.code == Some(0) => "ran",
            None => "denied",
        }
    }

    fn clean(t: &Tree) {
        for f in ["new.txt", "l1", "c1", "l2", "c2"] {
            let _ = std::fs::remove_file(t.worktree().join(f));
        }
        for f in ["new.txt", "tmp/new.txt"] {
            let _ = std::fs::remove_file(t.session_home().join(f));
        }
    }

    #[test]
    fn profile_allows_and_denies_the_same_probe_set_as_m52_draft_sb() {
        let mut t = Tree::new(DataDir::InHome);
        t.plant("toolchain_cred/.cargo/registry/credentials.toml", &t.node.home.join(".cargo/registry/credentials.toml"));
        let _listener = std::os::unix::net::UnixListener::bind(t.root.join("s.sock")).unwrap();
        let spec = t.spec();
        let draft = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/probe/m52-draft.sb");
        let mut params: Vec<(String, PathBuf)> = vec![];
        for (i, p) in (0..8).map(|i| (i, spec.home_readable.get(i).unwrap_or(&spec.home_readable[0]))) {
            params.push((format!("HOME_READABLE{i}"), p.clone()));
        }
        let (home, wt, common) = (t.session_home(), t.worktree(), t.root.join("work/repos/scratch/.git"));
        let mut ancestors: Vec<PathBuf> = vec![];
        for p in [&home, &wt, &common] {
            for a in p.ancestors().skip(1).take_while(|a| a.as_os_str().len() > 1) {
                if !ancestors.iter().any(|x| x == a) {
                    ancestors.push(a.into());
                }
            }
        }
        assert!(ancestors.len() <= 12);
        for i in 0..12 {
            params.push((format!("A{i}"), ancestors.get(i).unwrap_or(&ancestors[0]).clone()));
        }
        for (k, v) in [
            ("HOME", t.node.home.clone()),
            ("DATA_DIR", t.node.data_dir.clone()),
            ("WORK_ROOT", t.node.work_root.clone()),
            ("CRED_OUTSIDE", t.node.credential_env[0].clone()),
            ("USER_TEMP", t.node.user_temp.clone()),
            ("USER_CACHE", t.node.user_cache.clone()),
            ("CP_DIR", t.node.cp_storage.clone().unwrap()),
            ("SESSION_HOME", home.clone()),
            ("WORKTREE", wt.clone()),
            ("SESSION_TMP", home.join("tmp")),
            ("GITDIR", common.clone()),
            ("RO_CODEX", home.join(".codex/config.toml")),
            ("RO_CLAUDE", home.join(".claude/settings.json")),
            ("RO_PI", home.join(".pi/agent/settings.json")),
            ("RO_DSH", home.join(".dsh/cordis.patch.yml")),
            ("NET", PathBuf::from("any")),
        ] {
            params.push((k.into(), v));
        }

        let mut generated = vec![];
        let mut drafted = vec![];
        for (name, prog, args, value) in probes(&t) {
            let a: Vec<&str> = args.iter().map(String::as_str).collect();
            generated.push((name.clone(), outcome(&t.run(Some(&spec), prog, &a), &value)));
            clean(&t);
            let mut cmd = Command::new(sandbox::SANDBOX_EXEC);
            cmd.arg("-f").arg(&draft);
            for (k, v) in &params {
                let mut d = std::ffi::OsString::from(format!("{k}="));
                d.push(v);
                cmd.arg("-D").arg(d);
            }
            cmd.arg("--").arg(prog).args(&args);
            drafted.push((name, outcome(&t.exec(cmd), &value)));
            clean(&t);
        }
        let expect = |name: &str| match name {
            n if n.starts_with("read session_") || n.starts_with("read worktree/") || n.starts_with("read toolchain/") || n.starts_with("read harnesses/") => "read",
            n if n.starts_with("read ") => "denied",
            "write worktree" | "write session home" | "write session tmp" | "link own" | "clone own" => "ran",
            _ => "denied",
        };
        let expected: Vec<(String, &str)> = generated.iter().map(|(n, _)| (n.clone(), expect(n))).collect();
        assert_eq!(generated.len(), 55);
        assert_eq!(generated, expected);
        assert_eq!(drafted, generated);
    }
}
