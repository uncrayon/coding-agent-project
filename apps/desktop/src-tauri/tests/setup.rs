use std::path::Path;
use std::time::SystemTime;

use alethio_desktop::app::{NO_NETWORK, PhoneInput, phone_view};
use alethio_desktop::dirs::AppDirs;
use alethio_desktop::keys;
use alethio_desktop::stack::{HostEnv, Paths};
use alethio_protocol::{DeleteProviderKeyReply, DeleteProviderKeyRequest, PhonePairing, PhoneState, ProviderId, ProviderKeyHealth, ProviderKeyView, SetProviderKeyReply, SetProviderKeyRequest};

const KEY: &str = "sk-test-0123456789abcdef0123456789abcdef";

fn providers() -> Vec<ProviderId> {
    vec![ProviderId::parse("deepseek").unwrap(), ProviderId::parse("openrouter").unwrap()]
}

#[test]
fn set_provider_key_request_debug_prints_redacted() {
    let r = SetProviderKeyRequest { provider: ProviderId::parse("deepseek").unwrap(), key: KEY.into() };
    let d = format!("{r:?}");
    assert!(d.contains("<redacted>") && !d.contains(KEY), "{d}");
}

/// A fake `alethio-node` that records its argv, environment and stdin.
fn fake_node(dir: &Path) -> Paths {
    let bin = dir.join("alethio-node");
    let rec = dir.join("rec");
    std::fs::write(&bin, format!("#!/bin/sh\nprintf '%s\\n' \"$@\" > {r}/argv\nenv > {r}/env\ncat > {r}/stdin\n", r = rec.display())).unwrap();
    std::fs::set_permissions(&bin, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    std::fs::create_dir_all(&rec).unwrap();
    Paths {
        alethio_node: bin,
        workerd: "/nonexistent".into(),
        node_runtime: "/nonexistent/node".into(),
        cp_config: "/nonexistent".into(),
        codes_mjs: "/nonexistent".into(),
        harness: "/nonexistent".into(),
        gateway_models: vec![],
    }
}

#[test]
fn set_provider_key_writes_the_key_only_to_the_childs_stdin() {
    let d = tempfile::tempdir().unwrap();
    let paths = fake_node(d.path());
    let dirs = AppDirs::new(&d.path().join("data"));
    let host = HostEnv::read(|k| (k == "HOME").then(|| "/home/u".into()));
    let reply = keys::set(&paths, &dirs, &host, SetProviderKeyRequest { provider: ProviderId::parse("deepseek").unwrap(), key: format!("  {KEY}\n") }, &providers());
    assert_eq!(reply, SetProviderKeyReply::Saved { provider: ProviderId::parse("deepseek").unwrap() });
    let rec = d.path().join("rec");
    assert_eq!(std::fs::read_to_string(rec.join("stdin")).unwrap(), KEY);
    let argv = std::fs::read_to_string(rec.join("argv")).unwrap();
    assert_eq!(argv.lines().collect::<Vec<_>>(), ["secrets", "set", "provider/deepseek", "--stdin", "--data", dirs.node.to_str().unwrap()]);
    let env = std::fs::read_to_string(rec.join("env")).unwrap();
    assert!(!env.contains(KEY) && !argv.contains(KEY));
    for line in env.lines() {
        let k = line.split('=').next().unwrap();
        assert!(alethio_desktop::stack::NODE_ENV.contains(&k) || k == "PWD" || k == "SHLVL" || k == "_", "unexpected variable {k}");
    }
}

#[test]
fn a_refused_key_never_reaches_the_node() {
    let d = tempfile::tempdir().unwrap();
    let paths = fake_node(d.path());
    let dirs = AppDirs::new(&d.path().join("data"));
    for (provider, key) in [("anthropic", KEY), ("deepseek", ""), ("deepseek", "two words"), ("deepseek", "a\nb")] {
        let reply = keys::set(&paths, &dirs, &HostEnv::default(), SetProviderKeyRequest { provider: ProviderId::parse(provider).unwrap(), key: key.into() }, &providers());
        assert!(matches!(&reply, SetProviderKeyReply::Rejected { reason } if !reason.contains(KEY)), "{provider} {key:?}: {reply:?}");
    }
    assert!(!d.path().join("rec/stdin").exists(), "the node was started for a refused key");
}

#[test]
fn key_views_name_providers_never_values() {
    let v = keys::views(&[ProviderKeyView { provider: ProviderId::parse("deepseek").unwrap(), set: true, health: ProviderKeyHealth::Billing }], &providers());
    assert_eq!(serde_json::to_string(&v).unwrap(), r#"[{"provider":"deepseek","set":true,"health":"billing"},{"provider":"openrouter","set":false,"health":"unchecked"}]"#);
}

#[test]
fn delete_provider_key_addresses_only_a_supported_provider() {
    let d = tempfile::tempdir().unwrap();
    let paths = fake_node(d.path());
    let dirs = AppDirs::new(&d.path().join("data"));
    let id = ProviderId::parse("deepseek").unwrap();
    let reply = keys::delete(&paths, &dirs, &HostEnv::default(), DeleteProviderKeyRequest { provider: id.clone() }, &providers());
    assert_eq!(reply, DeleteProviderKeyReply::Deleted { provider: id });
    let argv = std::fs::read_to_string(d.path().join("rec/argv")).unwrap();
    assert_eq!(argv.lines().collect::<Vec<_>>(), ["secrets", "delete", "provider/deepseek", "--data", dirs.node.to_str().unwrap()]);
    assert!(std::fs::read_to_string(d.path().join("rec/stdin")).unwrap().is_empty());
    std::fs::remove_file(d.path().join("rec/argv")).unwrap();
    let reply = keys::delete(&paths, &dirs, &HostEnv::default(), DeleteProviderKeyRequest { provider: ProviderId::parse("anthropic").unwrap() }, &providers());
    assert!(matches!(reply, DeleteProviderKeyReply::Rejected { .. }));
    assert!(!d.path().join("rec/argv").exists(), "unsupported provider must not start the node");
}

#[test]
fn failed_key_deletion_does_not_report_success() {
    let d = tempfile::tempdir().unwrap();
    let paths = fake_node(d.path());
    std::fs::write(&paths.alethio_node, "#!/bin/sh\nexit 1\n").unwrap();
    let dirs = AppDirs::new(&d.path().join("data"));
    let reply = keys::delete(&paths, &dirs, &HostEnv::default(), DeleteProviderKeyRequest { provider: ProviderId::parse("deepseek").unwrap() }, &providers());
    assert_eq!(reply, DeleteProviderKeyReply::Rejected { reason: "the node did not delete the key".into() });
}

fn input() -> PhoneInput {
    PhoneInput {
        phone: PhoneState::Unpaired,
        asked: true,
        lan: Some("192.168.1.20".parse().unwrap()),
        host: Some("192.168.1.20".into()),
        port: 4000,
        code: Some("1234-567890123456".into()),
        expires_at: Some("2099-01-01T00:00:00Z".into()),
    }
}

#[test]
fn every_phone_pairing_variant() {
    let now = SystemTime::now();
    assert_eq!(phone_view(PhoneInput { asked: false, code: None, ..input() }, now), PhonePairing::NotStarted);
    assert_eq!(phone_view(PhoneInput { lan: None, host: None, code: None, ..input() }, now), PhonePairing::NoNetwork { reason: NO_NETWORK.into() });
    assert_eq!(phone_view(PhoneInput { expires_at: Some("2001-01-01T00:00:00Z".into()), ..input() }, now), PhonePairing::Expired);
    assert_eq!(phone_view(PhoneInput { phone: PhoneState::Paired, ..input() }, now), PhonePairing::Paired);
    assert_eq!(phone_view(PhoneInput { phone: PhoneState::Locked, asked: false, code: None, ..input() }, now), PhonePairing::Locked);
    match phone_view(input(), now) {
        PhonePairing::Pairing { code, url, qr_svg, expires_at } => {
            assert_eq!(code, "1234-567890123456");
            assert_eq!(url, "http://192.168.1.20:4000/#pair=1234-567890123456");
            assert!(qr_svg.starts_with("<?xml") && qr_svg.contains("<svg"));
            assert_eq!(expires_at, "2099-01-01T00:00:00Z");
        }
        other => panic!("{other:?}"),
    }
    let mac = phone_view(PhoneInput { host: Some("studio.local".into()), ..input() }, now);
    assert!(matches!(mac, PhonePairing::Pairing { url, .. } if url == "http://studio.local:4000/#pair=1234-567890123456"));
}

#[test]
fn the_qr_svg_decodes_to_the_pairing_url() {
    let d = tempfile::tempdir().unwrap();
    let url = "http://192.168.1.20:41234/#pair=0042-123456789012";
    let file = d.path().join("qr.svg");
    std::fs::write(&file, alethio_desktop::qr::svg(url)).unwrap();
    let helper = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/qr-decode.mjs");
    let out = std::process::Command::new("node").arg(helper).arg(&file).output().unwrap();
    assert!(out.status.success(), "qr-decode: {}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(String::from_utf8(out.stdout).unwrap(), url);
}
