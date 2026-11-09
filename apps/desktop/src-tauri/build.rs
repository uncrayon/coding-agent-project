use std::path::Path;

use tauri_build::{AppManifest, Attributes};

/// The setup window's commands, declared in an app manifest so that each one needs an
/// `allow-<command>` permission; only `capabilities/setup.json` grants them, to the bundled setup
/// window. M5.1 adds `claim_code`, `set_view_only` and `retry_credential`.
const COMMANDS: &[&str] = &["desktop_status", "set_provider_key", "pair_phone", "reset_pairing", "set_lan", "open_main", "claim_code", "set_view_only", "retry_credential"];

/// The display name and identifier live only in the repo's `product.json` (docs/M5-PLAN.md §1.1).
/// They reach the compiled config through `TAURI_CONFIG`, which `generate_context!` merges.
fn product_config() -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../product.json");
    println!("cargo:rerun-if-changed={}", path.display());
    let text = std::fs::read_to_string(&path).expect("product.json");
    let p: serde_json::Value = serde_json::from_str(&text).expect("product.json parses");
    let (name, id) = (p["name"].as_str().expect("product.json name"), p["identifier"].as_str().expect("product.json identifier"));
    serde_json::json!({ "productName": name, "identifier": id }).to_string()
}

fn main() {
    // `scheme.rs` embeds the one CSP (docs/M5.1-PLAN.md §1.5).
    println!("cargo:rerun-if-changed={}", Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/csp.txt").display());
    let config = product_config();
    println!("cargo:rustc-env=TAURI_CONFIG={config}");
    // SAFETY: the build script is single-threaded here; tauri_build reads the same merge.
    unsafe { std::env::set_var("TAURI_CONFIG", &config) };
    tauri_build::try_build(Attributes::new().app_manifest(AppManifest::new().commands(COMMANDS))).expect("tauri-build");
}
