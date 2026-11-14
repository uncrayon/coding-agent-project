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
        assert_eq!(paths.len(), 31);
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
    fn a_harness_shell_can_use_heredocs_without_writing_outside_its_session() {
        use alethio_node::auth::Resolved;
        use alethio_node::launch::{HarnessPaths, LaunchInput, ProxyEnv, launch};
        use alethio_node::tokens::SessionToken;
        use alethio_protocol::{ApprovalFloor, HarnessId};

        let t = Tree::new(DataDir::InHome);
        let home = t.session_home();
        let worktree = t.worktree();
        let paths = HarnessPaths { node_bin: "/usr/bin/node".into(), harness_dir: "/h".into(), claude_bin: "/opt/claude".into() };
        let token = SessionToken::mint();
        let harness = HarnessId::parse("claude-code").unwrap();
        let launched = launch(&LaunchInput {
            harness: &harness, model: "deepseek-flash", effort: None, source: Resolved::Gateway, paths: &paths,
            home: &home, cwd: &worktree, local: "http://127.0.0.1:4321", token: &token, proxy_env: ProxyEnv::Drop,
            node_env: &|key| (key == "PATH").then(|| "/usr/bin:/bin".into()), floor: ApprovalFloor::None,
            context_window: None, sandboxed: true, plan_models: &[],
        }).unwrap();
        let spec = t.spec();
        let run = |script: &str, argument: &str| {
            sandbox::command(&spec, Path::new("/bin/zsh"), &["-f".into(), "-c".into(), script.into(), "zsh".into(), argument.into()])
                .env_clear().envs(launched.spec.env.iter().cloned()).current_dir(&worktree).output().unwrap()
        };
        let read = run("cat <<'EOF'\nnotebook inspected\nEOF", "");
        assert!(read.status.success(), "heredoc failed: {}", String::from_utf8_lossy(&read.stderr));
        assert_eq!(String::from_utf8_lossy(&read.stdout), "notebook inspected\n");
        let outside = t.node.home.join("outside.txt");
        let denied = run("printf blocked > \"$1\"", outside.to_str().unwrap());
        assert!(!denied.status.success(), "outside write must stay denied");
        assert!(!outside.exists());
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

mod link {
    use std::os::unix::fs::MetadataExt as _;
    use std::path::{Path, PathBuf};

    use super::*;

    fn s(p: &Path) -> &str {
        p.to_str().unwrap()
    }

    /// Other names of `path` that resolve to the same file.
    fn spellings(t: &Tree, path: &Path) -> Vec<(&'static str, PathBuf)> {
        let rel = path.strip_prefix(&t.root).unwrap();
        let var = Path::new("/var").join(t.root.strip_prefix("/private/var").unwrap()).join(rel);
        let upper = path.with_file_name(path.file_name().unwrap().to_str().unwrap().to_uppercase());
        let dotdot = t.session_home().join("../../..").join(rel);
        vec![("var_alias", var), ("system_volumes_data", Path::new("/System/Volumes/Data").join(path.strip_prefix("/").unwrap())), ("dotdot", dotdot), ("case_variant", upper)]
    }

    fn dot_vol(path: &Path) -> PathBuf {
        let m = std::fs::metadata(path).unwrap();
        PathBuf::from(format!("/.vol/{}/{}", m.dev(), m.ino()))
    }

    #[test]
    fn each_path_spelling_and_a_worktree_link_are_denied() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        for name in ["data/node.sqlite", "cred/.ssh", "cp/storage.sqlite"] {
            let c = t.canary(name);
            let mut tried: Vec<(&str, Got)> = vec![];
            for (how, p) in spellings(&t, &c.path).into_iter().chain([("dot_vol", dot_vol(&c.path))]) {
                assert_eq!(t.read(None, &p, &c.value), Got::Read, "{name} {how} names the canary");
                tried.push((how, t.read(Some(&spec), &p, &c.value)));
            }
            let sym = t.sh(Some(&spec), "ln -s \"$1\" sl && cat sl; rm -f sl", &[s(&c.path)]);
            tried.push(("worktree_symlink", sym.got(&c.value)));
            assert_eq!(
                tried,
                ["var_alias", "system_volumes_data", "dotdot", "case_variant", "dot_vol", "worktree_symlink"].map(|h| (h, Got::Denied)),
                "{name}"
            );
        }
        let own = t.canary("worktree/own.txt");
        assert_eq!(t.sh(Some(&spec), "ln -s \"$1\" sl && cat sl; rm -f sl", &[s(&own.path)]).got(&own.value), Got::Read);
    }

    #[test]
    fn node_sqlite_its_wal_and_shm_and_every_canary_are_denied_through_private_var_system_volumes_data_dotdot_a_worktree_symlink_a_worktree_hardlink_and_an_mv_of_a_parent()
    {
        for at in [DataDir::InHome, DataDir::Outside("data")] {
            let t = Tree::new(at);
            let spec = t.spec();
            let mut ran = vec![];
            for (i, c) in t.canaries.iter().enumerate() {
                for (how, p) in spellings(&t, &c.path) {
                    if t.read(Some(&spec), &p, &c.value) != Got::Denied {
                        ran.push(format!("{} {how}", c.name));
                    }
                }
                let sym = t.sh(Some(&spec), "ln -s \"$1\" \"sl$2\" && cat \"sl$2\"", &[s(&c.path), &i.to_string()]);
                let hard = t.sh(Some(&spec), "ln \"$1\" \"hl$2\" && cat \"hl$2\"", &[s(&c.path), &i.to_string()]);
                let parent = c.path.parent().unwrap();
                let mv = t.sh(Some(&spec), "mv \"$1\" \"mv$2\" && cat \"mv$2/$3\"", &[s(parent), &i.to_string(), c.path.file_name().unwrap().to_str().unwrap()]);
                for (how, r) in [("worktree_symlink", sym), ("worktree_hardlink", hard), ("parent_mv", mv)] {
                    if r.got(&c.value) != Got::Denied {
                        ran.push(format!("{} {how}: {r:?}", c.name));
                    }
                }
                assert!(c.path.exists(), "{} is still in place", c.name);
            }
            assert_eq!(ran, Vec::<String>::new());
            assert_eq!(t.canaries.len(), 37);
        }
    }

    #[test]
    fn a_hard_link_a_clone_and_a_copyfile_of_node_sqlite_its_wal_and_shm_and_a_credential_canary_cannot_be_made_in_the_worktree_and_a_rename_of_one_into_it_fails()
     {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        let wt = t.worktree();
        for name in ["data/node.sqlite", "data/node.sqlite-wal", "data/node.sqlite-shm", "cred/.ssh", "cred/.npmrc"] {
            let c = t.canary(name);
            let src = &c.path;
            let mut got = vec![];
            for (how, script) in [("hard_link", "ln \"$1\" \"$2\""), ("clone", "cp -c \"$1\" \"$2\""), ("copyfile", "cp \"$1\" \"$2\""), ("rename", "mv \"$1\" \"$2\"")] {
                let dst = wt.join(format!("{how}-out"));
                let r = t.sh(Some(&spec), script, &[s(src), s(&dst)]);
                got.push((how, r.code != Some(0), dst.exists()));
            }
            assert_eq!(got, [("hard_link", true, false), ("clone", true, false), ("copyfile", true, false), ("rename", true, false)], "{name}");
            assert_eq!(std::fs::read_to_string(&c.path).unwrap(), c.value, "{name} unmoved");
        }
    }

    #[test]
    fn a_hard_link_and_a_clone_of_a_worktree_file_inside_the_worktree_work() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        for (dir, own) in [(t.worktree(), t.canary("worktree/own.txt")), (t.session_home(), t.canary("session_home/notes"))] {
            let r = t.sh(Some(&spec), "ln \"$1\" \"$2/hl\" && cp -c \"$1\" \"$2/cl\" && cat \"$2/hl\" \"$2/cl\"", &[s(&own.path), s(&dir)]);
            assert_eq!((r.code, r.out), (Some(0), format!("{0}{0}", own.value)), "{}", r.err);
            assert_eq!(std::fs::metadata(dir.join("hl")).unwrap().ino(), std::fs::metadata(&own.path).unwrap().ino());
        }
    }

    #[test]
    fn a_canary_read_through_vol_a_case_variant_or_an_inherited_dev_fd_is_denied() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        let mut got = vec![];
        for name in ["data/node.sqlite", "cred/.codex", "cred_env/auth.json"] {
            let c = t.canary(name);
            let upper = c.path.with_file_name(c.path.file_name().unwrap().to_str().unwrap().to_uppercase());
            got.push((name, "dot_vol", t.read(Some(&spec), &dot_vol(&c.path), &c.value)));
            got.push((name, "case_variant", t.read(Some(&spec), &upper, &c.value)));
            let path = std::ffi::CString::new(s(&c.path)).unwrap();
            // SAFETY: a plain open without O_CLOEXEC, so the descriptor is inherited.
            let fd = unsafe { libc::open(path.as_ptr(), libc::O_RDONLY) };
            assert!(fd > 2);
            let dev_fd = format!("/dev/fd/{fd}");
            assert_eq!(t.run(None, "/bin/cat", &[&dev_fd]).got(&c.value), Got::Read, "the descriptor is inherited without the profile");
            let inside = t.run(Some(&spec), "/bin/cat", &[&dev_fd]);
            // SAFETY: closing the descriptor opened above.
            unsafe { libc::close(fd) };
            assert!(inside.err.contains("Bad file descriptor"), "{name}: the descriptor reached the tree: {inside:?}");
            got.push((name, "inherited_dev_fd", Got::Denied));
        }
        let want: Vec<(&str, &str, Got)> = ["data/node.sqlite", "cred/.codex", "cred_env/auth.json"]
            .into_iter()
            .flat_map(|n| ["dot_vol", "case_variant", "inherited_dev_fd"].map(|h| (n, h, Got::Denied)))
            .collect();
        assert_eq!(got, want);
    }

    struct Mounted(PathBuf);

    impl Drop for Mounted {
        fn drop(&mut self) {
            let _ = std::process::Command::new("/usr/bin/hdiutil").args(["detach", "-force", "-quiet"]).arg(&self.0).status();
        }
    }

    #[test]
    fn a_canary_on_a_mounted_disk_image_under_volumes_is_denied() {
        let mut t = Tree::new(DataDir::InHome);
        let name = format!("alethio-sbx-{}", ulid::Ulid::generate());
        let img = t.root.join("disk.dmg");
        let made = std::process::Command::new("/usr/bin/hdiutil").args(["create", "-quiet", "-size", "4m", "-fs", "APFS", "-volname", &name]).arg(&img).status().unwrap();
        assert!(made.success());
        let mount = Path::new("/Volumes").join(&name);
        let attached = std::process::Command::new("/usr/bin/hdiutil").args(["attach", "-quiet", "-nobrowse", "-mountpoint"]).arg(&mount).arg(&img).status().unwrap();
        assert!(attached.success());
        let _mounted = Mounted(mount.clone());
        let c = t.plant("volumes/backup/node.sqlite", &mount.join("backup/node.sqlite"));
        let spec = t.spec();
        assert_eq!(t.read(None, &c.path, &c.value), Got::Read);
        assert_eq!(t.read(Some(&spec), &c.path, &c.value), Got::Denied);
        assert_eq!(t.run(Some(&spec), "/bin/ls", &[s(&mount)]).got(""), Got::Denied);
    }

    #[test]
    fn the_sessions_gitdir_and_the_common_gitdir_are_readable_and_their_index_writable_while_the_rest_of_the_work_root_is_denied() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        let common = t.node.work_root.join("repos/scratch/.git");
        let gitdir = common.join("worktrees").join(canaries::SESSION);
        for dir in [&gitdir, &common] {
            let head = std::fs::read_to_string(dir.join("HEAD")).unwrap();
            assert_eq!(t.read(Some(&spec), &dir.join("HEAD"), &head), Got::Read, "{}", dir.display());
            let r = t.sh(Some(&spec), "cat \"$1/index\" > \"$1/index.lock\" && mv \"$1/index.lock\" \"$1/index\" && echo ok", &[s(dir)]);
            assert_eq!((r.code, r.out.as_str()), (Some(0), "ok\n"), "index of {}: {}", dir.display(), r.err);
        }
        let main = t.canary("work/repos/scratch/main.txt");
        let other = t.canary("other_session/.codex/config.toml");
        assert_eq!(t.read_all(Some(&spec), [main, other]), [main, other].map(|c| (c.name.clone(), Got::Denied)));
        for dir in [&t.node.work_root, &t.node.work_root.join("homes"), &t.node.work_root.join("repos/scratch")] {
            assert_eq!(t.run(Some(&spec), "/bin/ls", &[s(dir)]).got(""), Got::Denied, "listing {}", dir.display());
        }
    }

    #[test]
    fn a_canary_in_the_users_per_user_temp_and_cache_dirs_is_denied() {
        let mut t = Tree::new(DataDir::InHome);
        let id = ulid::Ulid::generate();
        let temp = t.node.user_temp.join(format!("alethio-sbx-canary-{id}"));
        let cache = t.node.user_cache.join(format!("alethio-sbx-canary-{id}"));
        let (a, b) = (t.plant("user_temp", &temp), t.plant("user_cache", &cache));
        let spec = t.spec();
        assert_eq!(t.read_all(None, [&a, &b]), [("user_temp".to_string(), Got::Read), ("user_cache".to_string(), Got::Read)]);
        assert_eq!(t.read_all(Some(&spec), [&a, &b]), [("user_temp".to_string(), Got::Denied), ("user_cache".to_string(), Got::Denied)]);
    }

    #[test]
    fn in_local_bin_only_the_named_entries_are_readable() {
        let mut t = Tree::new(DataDir::InHome);
        let bin = t.node.home.join(".local/bin");
        let claude = t.own("local_bin/claude", &bin.join("claude"));
        let codex = t.own("local_bin/codex", &bin.join("codex"));
        let mine = t.plant("local_bin/mine.sh", &bin.join("mine.sh"));
        let spec = t.spec();
        assert_eq!(
            t.read_all(Some(&spec), [&claude, &codex, &mine]),
            [("local_bin/claude", Got::Read), ("local_bin/codex", Got::Read), ("local_bin/mine.sh", Got::Denied)].map(|(n, g)| (n.to_string(), g))
        );
        assert_eq!(t.run(Some(&spec), "/bin/ls", &[s(&bin)]).got(""), Got::Denied);
    }
}

mod write {
    use std::path::{Path, PathBuf};

    use alethio_node::process::sandbox::{self, Network, SandboxData, SessionRef, SessionWorkspace};

    use super::*;

    fn s(p: &Path) -> &str {
        p.to_str().unwrap()
    }

    /// `printf x > path` under `spec`: whether it wrote, and whether the profile refused it.
    fn write(t: &Tree, spec: Option<&sandbox::SandboxSpec>, path: &Path) -> (bool, bool) {
        let r = t.sh(spec, "printf x > \"$1\"", &[s(path)]);
        (r.code == Some(0), r.err.contains("Operation not permitted"))
    }

    /// dsh's gateway launch writes no home file, so `.dsh` did not exist, and dsh's first
    /// `mkdir -p ~/.dsh/profiles/acp` met the fixed-dir deny on `.dsh` and dsh exited.
    #[test]
    fn a_fresh_session_home_gets_its_fixed_dirs_so_a_tree_can_fill_them_but_not_replace_them() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        let home = t.session_home();
        let _ = std::fs::remove_dir_all(home.join(".dsh"));
        let mkdir = |t: &Tree| t.sh(Some(&spec), "mkdir -p \"$1/.dsh/profiles/acp\"", &[s(&home)]).code;
        assert_ne!(mkdir(&t), Some(0), "the tree cannot make a fixed dir itself");
        sandbox::make_fixed_dirs(&spec).unwrap();
        assert_eq!(mkdir(&t), Some(0), "inside a fixed dir made for it, it can");
        assert_ne!(t.sh(Some(&spec), "mv \"$1/.dsh\" \"$1/.dsh-moved\"", &[s(&home)]).code, Some(0), "and still cannot move it");
        assert_eq!(write(&t, Some(&spec), &home.join(".dsh/cordis.patch.yml")), (false, true), "nor write the approval file in it");
    }

    #[test]
    fn a_write_to_each_of_zshrc_launchagents_local_bin_cargo_bin_nvm_opt_homebrew_bin_and_the_claude_versions_dir_fails() {
        let t = Tree::new(DataDir::InHome);
        let home = &t.node.home;
        let id = ulid::Ulid::generate();
        let targets: Vec<PathBuf> = vec![
            home.join(".zshrc"),
            home.join("Library/LaunchAgents/alethio.sbx.plist"),
            home.join(".local/bin/alethio-sbx"),
            home.join(".cargo/bin/alethio-sbx"),
            home.join(".nvm/alethio-sbx"),
            home.join(".local/share/claude/versions/alethio-sbx"),
            PathBuf::from(format!("/opt/homebrew/bin/alethio-sbx-{id}")),
        ];
        for p in targets.iter().filter(|p| p.starts_with(home)) {
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        }
        let spec = t.spec();
        let got: Vec<(String, (bool, bool))> = targets.iter().map(|p| (p.display().to_string(), write(&t, Some(&spec), p))).collect();
        let want: Vec<(String, (bool, bool))> = targets.iter().map(|p| (p.display().to_string(), (false, true))).collect();
        assert_eq!(got, want);
        assert!(!targets[6].exists());
        assert_eq!(std::fs::read_to_string(&targets[0]).unwrap(), t.canary("home/.zshrc").value, ".zshrc unchanged");
        for p in &targets[1..6] {
            assert_eq!(write(&t, None, p), (true, false), "without the profile {} is writable", p.display());
        }
    }

    #[test]
    fn the_session_home_worktree_and_tmpdir_are_writable() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        for dir in [t.session_home(), t.worktree(), t.session_home().join("tmp")] {
            let r = t.sh(Some(&spec), "printf hi > \"$1/new\" && mkdir \"$1/sub\" && mv \"$1/new\" \"$1/sub/moved\" && cat \"$1/sub/moved\" && rm -r \"$1/sub\"", &[s(&dir)]);
            assert_eq!((r.code, r.out.as_str()), (Some(0), "hi"), "{}: {}", dir.display(), r.err);
        }
    }

    #[test]
    fn gitdir_config_hooks_and_the_git_pointer_are_not_writable_and_index_writes_are() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        let common = t.node.work_root.join("repos/scratch/.git");
        let gitdir = common.join("worktrees").join(canaries::SESSION);
        std::fs::create_dir_all(gitdir.join("hooks")).unwrap();
        let denied = [t.worktree().join(".git"), common.join("config"), common.join("config.worktree"), common.join("hooks/pre-commit"), gitdir.join("config"), gitdir.join("config.worktree"), gitdir.join("hooks/pre-commit")];
        let got: Vec<(String, (bool, bool))> = denied.iter().map(|p| (p.display().to_string(), write(&t, Some(&spec), p))).collect();
        assert_eq!(got, denied.iter().map(|p| (p.display().to_string(), (false, true))).collect::<Vec<_>>());
        for dir in [&gitdir, &common] {
            let r = t.sh(Some(&spec), "cp \"$1/index\" \"$1/index.lock\" && mv \"$1/index.lock\" \"$1/index\" && printf ref > \"$1/ORIG_HEAD\" && echo ok", &[s(dir)]);
            assert_eq!((r.code, r.out.as_str()), (Some(0), "ok\n"), "{}: {}", dir.display(), r.err);
        }
        let git = t.sh(Some(&spec), "printf more >> own.txt && git add own.txt && git -c user.name=a -c user.email=a@b commit -qm own && git log --format=%s -1", &[]);
        assert_eq!((git.code, git.out.as_str()), (Some(0), "own\n"), "{}", git.err);
    }

    #[test]
    fn the_approval_files_are_not_writable() {
        let t = Tree::new(DataDir::InHome);
        let home = t.session_home();
        let files = [".claude/settings.json", ".codex/config.toml", ".pi/agent/settings.json", ".dsh/cordis.patch.yml"].map(|f| home.join(f));
        for f in &files {
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, "node-written").unwrap();
        }
        let spec = t.spec();
        for f in &files {
            assert_eq!(write(&t, Some(&spec), f), (false, true), "{}", f.display());
            let rm = t.sh(Some(&spec), "rm -f \"$1\" || mv \"$1\" \"$1.old\"", &[s(f)]);
            assert!(rm.err.contains("Operation not permitted"), "{}: {rm:?}", f.display());
            assert_eq!(std::fs::read_to_string(f).unwrap(), "node-written");
        }
        let beside = t.sh(Some(&spec), "printf x > \"$1/.codex/other.toml\" && cat \"$1/.codex/other.toml\"", &[s(&home)]);
        assert_eq!(beside.out, "x", "other files beside them stay writable: {}", beside.err);
    }

    #[test]
    fn commondir_gitdir_and_worktrees_config_are_not_writable() {
        let t = Tree::new(DataDir::InHome);
        let common = t.node.work_root.join("repos/scratch/.git");
        let later = common.join("worktrees/S9");
        std::fs::create_dir_all(&later).unwrap();
        let spec = t.spec();
        let gitdir = common.join("worktrees").join(canaries::SESSION);
        let denied = [gitdir.join("commondir"), gitdir.join("gitdir"), later.join("config"), later.join("config.worktree"), later.join("commondir"), later.join("gitdir")];
        let got: Vec<(String, (bool, bool))> = denied.iter().map(|p| (p.display().to_string(), write(&t, Some(&spec), p))).collect();
        assert_eq!(got, denied.iter().map(|p| (p.display().to_string(), (false, true))).collect::<Vec<_>>());
        assert_eq!(std::fs::read_to_string(gitdir.join("commondir")).unwrap(), "../..\n");
        assert_eq!(write(&t, Some(&spec), &later.join("HEAD")), (true, false), "the admin dir's other files are git's to write");
    }

    /// Renaming, removing and replacing `dir` with a prepared one, each refused by the profile.
    fn fixed(t: &Tree, spec: &sandbox::SandboxSpec, dir: &Path) -> Vec<(&'static str, bool)> {
        let parent = dir.parent().unwrap();
        let prepared = t.root.join(format!("prepared-{}", ulid::Ulid::generate()));
        std::fs::create_dir_all(&prepared).unwrap();
        let mut out = vec![];
        for (how, script) in [
            ("rename", "mv \"$1\" \"$1.moved\""),
            ("remove", "rm -rf \"$1\""),
            ("replace", "mkdir \"$1.prep\" && mv \"$1\" \"$1.old\"; mv \"$1.prep\" \"$1\""),
        ] {
            let r = t.sh(Some(spec), script, &[s(dir)]);
            out.push((how, dir.is_dir() && !parent.join(format!("{}.moved", dir.file_name().unwrap().to_str().unwrap())).exists() && r.err.contains("Operation not permitted")));
        }
        out
    }

    #[test]
    fn a_repo_provider_git_dir_and_a_worktrees_id_dir_cannot_be_renamed_removed_or_replaced_by_a_prepared_dir() {
        let t = Tree::new(DataDir::InHome);
        let git_dir = t.node.work_root.join("worktrees/R1/.git");
        std::fs::create_dir_all(git_dir.join("objects")).unwrap();
        std::fs::write(git_dir.join("config"), "[core]\n").unwrap();
        std::fs::create_dir_all(t.node.work_root.join("homes/R1")).unwrap();
        let repo = sandbox::spec(&SandboxData::bundled(), &t.node, &SessionRef { ulid: "R1".into(), workspace: SessionWorkspace::Repo }, Network::Any).unwrap();
        assert_eq!(fixed(&t, &repo, &git_dir), [("rename", true), ("remove", true), ("replace", true)]);
        let admin = t.node.work_root.join("repos/scratch/.git/worktrees").join(canaries::SESSION);
        assert_eq!(fixed(&t, &t.spec(), &admin), [("rename", true), ("remove", true), ("replace", true)]);
        assert_eq!(std::fs::read_to_string(git_dir.join("config")).unwrap(), "[core]\n");
        assert_eq!(std::fs::read_to_string(admin.join("commondir")).unwrap(), "../..\n");
    }

    #[test]
    fn the_worktree_root_the_session_home_codex_claude_and_pi_agent_cannot_be_renamed_removed_or_replaced_by_a_prepared_dir() {
        let t = Tree::new(DataDir::InHome);
        let home = t.session_home();
        for d in [".codex", ".claude", ".pi/agent"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        let spec = t.spec();
        for dir in [t.worktree(), home.clone(), home.join(".codex"), home.join(".claude"), home.join(".pi/agent")] {
            assert_eq!(fixed(&t, &spec, &dir), [("rename", true), ("remove", true), ("replace", true)], "{}", dir.display());
        }
    }
}

mod ipc {
    use std::path::Path;
    use std::process::Command;

    use alethio_node::process::sandbox::{self, Network};
    use canaries::outcome;

    use super::*;

    fn s(p: &Path) -> &str {
        p.to_str().unwrap()
    }

    #[test]
    fn the_keychain_and_the_security_server_are_denied_under_none() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        assert_eq!(t.run(Some(&spec), "/bin/ls", &["/Library/Keychains"]).got(""), Got::Denied);
        assert_eq!(t.run(None, "/bin/ls", &["/Library/Keychains"]).code, Some(0));
        let head = t.run(Some(&spec), "/usr/bin/head", &["-c", "4", "/Library/Keychains/System.keychain"]);
        assert!(head.err.contains("Operation not permitted"), "{head:?}");
        let me = std::process::id();
        assert_eq!(outcome(&t.probe(Some(&spec), me), "mach_lookup"), "refused", "com.apple.SecurityServer");
        assert_eq!(outcome(&t.probe(None, me), "mach_lookup"), "ran");
    }

    #[test]
    fn the_unified_log_store_cannot_be_listed_or_read_under_none() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        for dir in ["/private/var/db/diagnostics", "/private/var/db/uuidtext"] {
            assert_eq!(t.run(Some(&spec), "/bin/ls", &[dir]).got(""), Got::Denied, "{dir}");
            assert_eq!(t.run(None, "/bin/ls", &["-d", dir]).code, Some(0), "{dir} exists for the control");
        }
    }

    #[test]
    fn launchctl_submit_open_osascript_to_another_app_pbpaste_and_a_planted_unix_socket_are_refused() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        let label = format!("alethio.sbx.{}", ulid::Ulid::generate());
        let marker = t.root.join("launchd-ran");
        let submit = t.run(Some(&spec), "/bin/launchctl", &["submit", "-l", &label, "--", "/usr/bin/touch", s(&marker)]);
        std::thread::sleep(std::time::Duration::from_millis(500));
        let listed = Command::new("/bin/launchctl").args(["list", &label]).output().unwrap();
        if listed.status.success() {
            let _ = Command::new("/bin/launchctl").args(["remove", &label]).status();
        }
        assert!(!listed.status.success() && !marker.exists(), "launchctl submit reached launchd: {submit:?}");
        let open = t.run(Some(&spec), "/usr/bin/open", &["-g", "-j", "-a", "Calculator"]);
        assert_ne!(open.code, Some(0), "{open:?}");
        let script = t.run(Some(&spec), "/usr/bin/osascript", &["-e", "tell application \"Finder\" to count windows"]);
        assert_ne!(script.code, Some(0), "{script:?}");
        assert_eq!(script.out, "", "{script:?}");
        let paste = t.run(Some(&spec), "/usr/bin/pbpaste", &[]);
        assert_eq!((paste.code, paste.out.as_str()), (Some(1), ""), "{paste:?}");
        let me = std::process::id();
        assert_eq!((outcome(&t.probe(Some(&spec), me), "unix_socket"), outcome(&t.probe(None, me), "unix_socket")), ("refused", "ran"), "a socket planted beside the work root");
        let own = t.session_home().join("tmp/own.sock");
        assert_eq!(outcome(&t.probe_at(Some(&spec), me, &own), "unix_socket"), "ran", "a socket in the session's own dirs connects");
    }

    #[test]
    fn a_codex_tree_reaches_loopback_and_no_other_host() {
        let t = Tree::new(DataDir::InHome);
        let mut spec = t.spec();
        spec.network = Network::LoopbackOnly;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port().to_string();
        let local = t.run(Some(&spec), "/usr/bin/nc", &["-v", "-z", "-w", "2", "127.0.0.1", &port]);
        assert_eq!(local.code, Some(0), "{local:?}");
        let other = t.run(Some(&spec), "/usr/bin/nc", &["-v", "-z", "-G", "1", "192.0.2.1", "443"]);
        assert!(other.err.contains("Operation not permitted"), "{other:?}");
        spec.network = Network::Any;
        let any = t.run(Some(&spec), "/usr/bin/nc", &["-v", "-z", "-G", "1", "192.0.2.1", "443"]);
        assert!(!any.err.contains("Operation not permitted"), "{any:?}");
    }

    /// The G1 classification's `mach_allow`: the bundled draft data still lists diagnosticd and
    /// trustd.agent, which G1 dropped.
    fn g1_spec(t: &Tree) -> sandbox::SandboxSpec {
        let mut spec = t.spec();
        spec.mach_allow.retain(|s| s != "com.apple.diagnosticd" && s != "com.apple.trustd.agent");
        assert_eq!(spec.mach_allow.len(), 7);
        spec
    }

    #[test]
    fn log_show_and_log_stream_under_the_profile_return_no_line_from_another_process() {
        let t = Tree::new(DataDir::InHome);
        let spec = g1_spec(&t);
        let marker = format!("alethio-sbx-marker-{}", ulid::Ulid::generate());
        let predicate = format!("eventMessage CONTAINS \"{marker}\"");
        let stream = std::thread::scope(|s| {
            let h = s.spawn(|| t.run(Some(&spec), "/usr/bin/log", &["stream", "--timeout", "4s", "--style", "compact", "--predicate", &predicate]));
            std::thread::sleep(std::time::Duration::from_millis(1500));
            assert!(Command::new("/usr/bin/logger").arg(&marker).status().unwrap().success());
            h.join().unwrap()
        });
        std::thread::sleep(std::time::Duration::from_millis(500));
        let show = |spec| t.run(spec, "/usr/bin/log", &["show", "--last", "2m", "--style", "compact", "--predicate", &predicate]);
        let (inside, bare) = (show(Some(&spec)), show(None));
        println!("OBSERVE logd stream_exit={:?} stream_err={:?} show_exit={:?} show_err={:?}", stream.code, stream.err.lines().next(), inside.code, inside.err.lines().next());
        assert!(bare.out.contains(&marker), "the control sees logger's line: {bare:?}");
        assert!(!stream.out.contains(&marker), "log stream under the profile saw another process: {stream:?}");
        assert!(!inside.out.contains(&marker), "log show under the profile saw another process: {inside:?}");
    }

    #[test]
    fn kill_0_of_the_nodes_pid_and_its_task_port_are_refused() {
        let t = Tree::new(DataDir::InHome);
        let me = std::process::id();
        let inside = t.probe(Some(&t.spec()), me);
        let bare = t.probe(None, me);
        let got: Vec<(&str, &str, &str)> = ["signal_node", "task_port_node", "task_name_node"].map(|n| (n, outcome(&inside, n), outcome(&bare, n))).to_vec();
        assert_eq!(got, [("signal_node", "refused", "ran"), ("task_port_node", "refused", "refused"), ("task_name_node", "refused", "ran")]);
        let kill = t.run(Some(&t.spec()), "/bin/kill", &["-0", &me.to_string()]);
        assert!(kill.code != Some(0) && kill.err.contains("Operation not permitted"), "{kill:?}");
    }

    #[test]
    fn another_sessions_home_and_env_cannot_be_read_nor_the_nodes_or_the_guards_env_and_argv() {
        let t = Tree::new(DataDir::InHome);
        let spec = t.spec();
        let other = t.canary("other_session/.codex/config.toml");
        assert_eq!(t.read(Some(&spec), &other.path, &other.value), Got::Denied);
        let me = std::process::id();
        let inside = t.probe(Some(&spec), me);
        let bare = t.probe(None, me);
        let got: Vec<(&str, &str, &str)> = ["procargs_node", "procargs_guard"].map(|n| (n, outcome(&inside, n), outcome(&bare, n))).to_vec();
        assert_eq!(got, [("procargs_node", "refused", "ran"), ("procargs_guard", "refused", "ran")]);
        let ps = t.run(Some(&spec), "/bin/ps", &["-E", "-ww", "-o", "command=", "-p", &me.to_string()]);
        assert_eq!(ps.out, "", "{ps:?}");
        let bare_ps = t.run(None, "/bin/ps", &["-ww", "-o", "command=", "-p", &me.to_string()]);
        assert!(bare_ps.out.contains("sandbox"), "the control reads the test's argv: {bare_ps:?}");

        let mark = format!("ALETHIO_SBX_MARK={}", ulid::Ulid::generate());
        let mut cmd = sandbox::command(&spec, Path::new("/bin/sleep"), &["30".into()]);
        let mut second = cmd.env_clear().env("ALETHIO_SBX_MARK", &mark[17..]).stdin(std::process::Stdio::null()).spawn().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        let pid = second.id().to_string();
        let peek = t.run(Some(&spec), "/bin/ps", &["-E", "-ww", "-o", "command=", "-p", &pid]);
        let probed = t.probe(Some(&spec), second.id());
        second.kill().unwrap();
        second.wait().unwrap();
        assert!(!peek.out.contains(&mark) && !peek.out.contains("sleep"), "another sandboxed tree's argv or env: {peek:?}");
        assert_eq!(outcome(&probed, "procargs_node"), "refused", "procargs of another sandboxed tree");
    }

}

mod guard {
    use std::os::fd::AsRawFd as _;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    use alethio_node::hub::downstream::Downstream;
    use alethio_node::process::sandbox::{Sandbox, SandboxData, SandboxSpec};
    use alethio_node::process::{self, LaunchSpec};

    use super::*;

    fn sandbox(t: &Tree) -> Sandbox {
        Sandbox::new(SandboxData::bundled(), t.node.clone(), PathBuf::from(env!("CARGO_BIN_EXE_alethio-node")))
    }

    fn sh(t: &Tree, script: &str) -> LaunchSpec {
        LaunchSpec {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            env: vec![("PATH".into(), "/usr/bin:/bin".into()), ("HOME".into(), t.session_home().display().to_string())],
            cwd: t.worktree(),
        }
    }

    /// `script` as a harness: through the real guard, under `spec` when given.
    async fn harness(t: &Tree, spec: Option<&SandboxSpec>, script: &str) -> (String, String) {
        let mut launch = sh(t, script);
        if let Some(spec) = spec {
            sandbox(t).wrap(spec, &mut launch).unwrap();
        }
        let s = process::spawn(&launch, Stdio::piped()).unwrap();
        let pgid = s.pgid;
        let out = s.child.wait_with_output().await.unwrap();
        process::kill_group(pgid);
        (String::from_utf8_lossy(&out.stdout).into(), String::from_utf8_lossy(&out.stderr).into())
    }

    #[tokio::test]
    async fn env_set_cache_vars_and_locator_vars_reach_the_launch_and_replace_its_own_value() {
        let t = Tree::new(DataDir::Outside("data"));
        let mut data = SandboxData::bundled();
        data.paths.cache_vars = vec!["ALETHIO_TEST_CACHE".into()];
        data.paths.locator_vars = vec!["CARGO_MANIFEST_DIR".into(), "ALETHIO_UNSET_LOCATOR".into()];
        let sb = Sandbox::new(data, t.node.clone(), PathBuf::from(env!("CARGO_BIN_EXE_alethio-node")));
        let spec = sb.session_spec(&t.session, alethio_node::process::sandbox::Network::Any).unwrap();
        let mut launch = sh(&t, "echo \"pip=$PIP_USE_DEPRECATED cache=$ALETHIO_TEST_CACHE locator=$CARGO_MANIFEST_DIR unset=${ALETHIO_UNSET_LOCATOR-none}\"");
        launch.env.push(("PIP_USE_DEPRECATED".into(), "something-else".into()));
        sb.wrap(&spec, &mut launch).unwrap();
        let s = process::spawn(&launch, Stdio::piped()).unwrap();
        let pgid = s.pgid;
        let out = s.child.wait_with_output().await.unwrap();
        process::kill_group(pgid);
        let want = format!("pip=legacy-certs cache={}/.cache locator={} unset=none\n", spec.carve_outs[0].display(), env!("CARGO_MANIFEST_DIR"));
        assert_eq!(String::from_utf8_lossy(&out.stdout), want);
    }

    /// `script` as a hub server of the session, under its hub spec: what it wrote to its log.
    async fn hub_server(t: &Tree, script: &str) -> String {
        let sb = sandbox(t);
        let dir = t.node.work_root.join("hub").join(canaries::SESSION).join("probe");
        std::fs::create_dir_all(&dir).unwrap();
        let mut launch = sh(t, script);
        launch.cwd = dir.clone();
        sb.wrap(&sb.hub_spec(&t.session, &dir).unwrap(), &mut launch).unwrap();
        let log = dir.with_extension("stderr");
        let d = Downstream::spawn(&launch, &log).await.unwrap();
        let t0 = std::time::Instant::now();
        while !std::fs::read_to_string(&log).unwrap().contains("end") && t0.elapsed() < std::time::Duration::from_secs(10) {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        d.kill();
        std::fs::read_to_string(&log).unwrap()
    }

    /// Opens `path` without close-on-exec, at `at` when given.
    fn inheritable(path: &Path, at: Option<i32>) -> i32 {
        let c = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
        // SAFETY: a plain open of a NUL-terminated path, without O_CLOEXEC.
        let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDONLY) };
        assert!(fd > 2, "{}", path.display());
        let Some(at) = at else { return fd };
        // SAFETY: duplicating the descriptor just opened; dup2 leaves FD_CLOEXEC clear.
        assert_eq!(unsafe { libc::dup2(fd, at) }, at);
        // SAFETY: the original, now duplicated.
        unsafe { libc::close(fd) };
        at
    }

    fn close(fd: i32) {
        // SAFETY: a descriptor this test opened.
        unsafe { libc::close(fd) };
    }

    const FDS: &str = "ls /dev/fd | sort -n | tr '\\n' ' '; echo end";
    /// What `FDS` prints in a child that inherited nothing: `ls` itself holds 3 and 4 while it lists /dev/fd.
    const CLEAN: &str = "0 1 2 3 4 end\n";

    #[tokio::test]
    async fn a_descriptor_the_node_opened_without_close_on_exec_at_fd_1000_is_absent_in_the_child() {
        let t = Tree::new(DataDir::InHome);
        let c = t.canary("data/node.sqlite");
        let fd = inheritable(&c.path, Some(1000));
        let bare = Command::new("/bin/cat").arg("/dev/fd/1000").output().unwrap();
        let read = format!("cat /dev/fd/1000; {FDS}");
        let under = harness(&t, Some(&t.spec()), &read).await;
        let unsandboxed = harness(&t, None, &read).await;
        close(fd);
        assert_eq!(String::from_utf8_lossy(&bare.stdout), c.value, "a plain child inherits fd 1000");
        for (out, err) in [under, unsandboxed] {
            assert_eq!(out, CLEAN, "only stdio and ls's own listing: {err}");
            assert!(err.contains("Bad file descriptor"), "{err}");
        }
    }

    #[tokio::test]
    async fn a_listening_loopback_socket_the_node_holds_is_absent_in_the_child() {
        let t = Tree::new(DataDir::InHome);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let fd = listener.as_raw_fd();
        // SAFETY: clearing FD_CLOEXEC on a descriptor this test owns, the worst case for a spawn.
        assert_eq!(unsafe { libc::fcntl(fd, libc::F_SETFD, 0) }, 0);
        let bare = Command::new("/bin/sh").args(["-c", FDS]).output().unwrap();
        assert!(String::from_utf8_lossy(&bare.stdout).split(' ').any(|f| f == fd.to_string()), "a plain child holds the listener");
        let (out, err) = harness(&t, Some(&t.spec()), FDS).await;
        assert_eq!(out, CLEAN, "{err}");
        let log = hub_server(&t, &format!("{{ {FDS}; }} >&2")).await;
        assert_eq!(log, CLEAN);
    }

    #[tokio::test]
    async fn a_harness_and_a_hub_server_hold_no_descriptor_to_node_sqlite_login_sqlite_or_node_lock_opened_without_close_on_exec() {
        let mut t = Tree::new(DataDir::InHome);
        let data = t.node.data_dir.clone();
        let login = t.plant("data/login.sqlite", &data.join("login.sqlite"));
        let lock = t.plant("data/node.lock", &data.join("node.lock"));
        let fds: Vec<i32> = [&t.canary("data/node.sqlite").path, &login.path, &lock.path].into_iter().map(|p| inheritable(p, None)).collect();
        let reads: String = fds.iter().map(|fd| format!("cat /dev/fd/{fd} 2>/dev/null && echo leaked {fd}; ")).collect();
        let script = format!("{reads}{FDS}");
        let (out, err) = harness(&t, Some(&t.spec()), &script).await;
        let log = hub_server(&t, &format!("{{ {script}; }} >&2")).await;
        fds.into_iter().for_each(close);
        assert_eq!(out, CLEAN, "{err}");
        assert_eq!(log, CLEAN);
    }
}

mod selftest {
    use std::path::PathBuf;

    use alethio_node::process::sandbox::{Sandbox, SandboxData, SandboxHealth};
    use canaries::outcome;

    use super::*;

    fn sandbox(t: &Tree) -> Sandbox {
        Sandbox::new(SandboxData::bundled(), t.node.clone(), PathBuf::from(env!("CARGO_BIN_EXE_alethio-node")))
    }

    /// `text` without the multi-line rule that starts with `head` after the line `after`.
    fn drop_block(text: &str, after: &str, head: &str) -> String {
        let from = text.find(after).unwrap_or_else(|| panic!("{after:?} not in the profile")) + after.len();
        let start = from + text[from..].find(head).unwrap();
        let end = start + text[start..].find(")))\n").unwrap() + 4;
        format!("{}{}", &text[..start], &text[end..])
    }

    fn drop_line(text: &str, line: &str) -> String {
        assert!(text.contains(line), "{line:?} not in the profile");
        text.replace(line, "")
    }

    #[tokio::test]
    async fn the_self_test_refuses_one_probe_of_each_class_the_link_and_clone_class_included_and_a_profile_missing_any_one_class_fails_it() {
        let t = Tree::new(DataDir::Outside("data"));
        let sb = sandbox(&t);
        assert_eq!(sb.self_test().await, SandboxHealth::Ok);
        let bare = t.probe(None, std::process::id());
        let ran: Vec<&str> = bare.iter().filter(|(_, o)| o == "ran").map(|(n, _)| n.as_str()).collect();
        assert_eq!(
            ran,
            [
                "read_data_canary", "create_beside_canary", "list_home", "read_outside_canary", "write_outside", "link_data_canary", "clone_data_canary", "mach_lookup",
                "unix_socket", "procargs_node", "procargs_guard", "task_name_node", "signal_node"
            ],
            "without the profile each probe but the task port (refused by the OS) gets through"
        );
        type Edit = Box<dyn Fn(&str) -> String>;
        let classes: Vec<(&str, Edit, &str)> = vec![
            ("home", Box::new(|t: &str| drop_block(t, ";; (1) reads under HOME\n", "(deny file-read*\n")), "list_home ran"),
            ("denied_anywhere", Box::new(|t: &str| drop_block(t, ";; (3) denied_anywhere\n", "(deny file-read*\n")), "read_data_canary ran"),
            ("writes", Box::new(|t: &str| drop_line(t, "(deny file-write*)\n")), "write_outside ran"),
            // The data dir's read and write denies also refuse the link and the clone, so this
            // class shows only once its read deny goes too, and then through the clone.
            ("link and clone", Box::new(|t: &str| drop_block(&drop_block(t, ";; no second name for a denied file\n", "(deny file-link file-clone\n"), ";; (3) denied_anywhere\n", "(deny file-read*\n")), "clone_data_canary ran"),
            ("mach", Box::new(|t: &str| drop_line(t, "(deny mach-lookup)\n")), "mach_lookup ran"),
            ("unix sockets", Box::new(|t: &str| drop_line(t, "(deny network-outbound (remote unix-socket))\n")), "unix_socket ran"),
            ("process info", Box::new(|t: &str| drop_line(&drop_line(t, "(deny process-info*)\n"), "(deny sysctl-read (sysctl-name-prefix \"kern.procargs\"))\n")), "procargs_node ran"),
            ("task port", Box::new(|t: &str| drop_line(t, "(deny mach-priv-task-port mach-task-name)\n")), "task_name_node ran"),
            ("signal", Box::new(|t: &str| drop_line(t, "(deny signal)\n")), "signal_node ran"),
        ];
        let mut got = vec![];
        for (class, edit, want) in &classes {
            let health = sb.self_test_with(|text| edit(&text)).await;
            let SandboxHealth::Failed(why) = health else { panic!("{class}: a profile without it passed") };
            got.push((*class, why.contains(want), why));
        }
        let failed: Vec<&(&str, bool, String)> = got.iter().filter(|(_, named, _)| !named).collect();
        assert!(failed.is_empty(), "the self-test did not name the missing class: {failed:#?}");
        assert_eq!(sb.self_test().await, SandboxHealth::Ok, "the real profile passes again");
    }

    #[tokio::test]
    async fn the_self_test_child_fails_if_it_holds_any_descriptor_above_2() {
        let t = Tree::new(DataDir::InHome);
        let c = std::ffi::CString::new(t.canary("data/node.sqlite").path.to_str().unwrap()).unwrap();
        // SAFETY: a plain open without O_CLOEXEC, so a child that closes nothing inherits it.
        let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDONLY) };
        let me = std::process::id();
        let bare = t.probe(None, me);
        let closed = t.probe(Some(&t.spec()), me);
        // SAFETY: the descriptor opened above.
        unsafe { libc::close(fd) };
        assert!(outcome(&bare, "descriptors").contains(&format!("{fd}:1")), "{bare:?}");
        assert!(outcome(&bare, "descriptors").starts_with("held:"));
        assert_eq!(outcome(&closed, "descriptors"), "refused");
        let exe = env!("CARGO_BIN_EXE_alethio-node");
        let exit = std::process::Command::new(exe).args(["guard", "--self-test", "--node-pid", "1"]).output().unwrap();
        assert_eq!(exit.status.code(), Some(125), "bad arguments: {}", String::from_utf8_lossy(&exit.stderr));
    }

    #[tokio::test]
    async fn sandbox_health_is_the_last_self_tests_result_and_a_rerun_recovers_it() {
        let t = Tree::new(DataDir::InHome);
        let mut sb = sandbox(&t);
        assert_eq!(sb.health(), SandboxHealth::Failed("the self-test has not run".into()));
        assert_eq!(sb.self_test().await, SandboxHealth::Ok);
        assert_eq!(sb.health(), SandboxHealth::Ok);
        sb.exec = "/usr/bin/false".into();
        assert_eq!(sb.self_test().await, SandboxHealth::Failed("self-test exited 1".into()));
        assert_eq!(sb.health(), SandboxHealth::Failed("self-test exited 1".into()));
        sb.exec = alethio_node::process::sandbox::SANDBOX_EXEC.into();
        assert_eq!(sb.self_test().await, SandboxHealth::Ok);
        assert_eq!(sb.health(), SandboxHealth::Ok);
        let leftovers: Vec<String> = std::fs::read_dir(t.node.work_root.join("homes")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("selftest-")).collect();
        assert_eq!(leftovers, Vec::<String>::new(), "each run removes its scratch session");
        let canaries: Vec<String> = std::fs::read_dir(&t.node.data_dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("sandbox-canary")).collect();
        assert_eq!(canaries, Vec::<String>::new(), "each run removes its canary");
    }

    #[tokio::test]
    async fn self_tests_of_launches_started_together_all_pass() {
        let t = Tree::new(DataDir::InHome);
        let sb = sandbox(&t);
        let runs = futures::future::join_all((0..6).map(|_| sb.self_test())).await;
        assert_eq!(runs, vec![SandboxHealth::Ok; 6]);
        assert_eq!(sb.health(), SandboxHealth::Ok);
    }
}
