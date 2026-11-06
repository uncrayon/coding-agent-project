use tauri_build::{AppManifest, Attributes};

fn main() {
    tauri_build::try_build(Attributes::new().app_manifest(AppManifest::new().commands(&["ping", "secret"])))
        .expect("tauri-build");
}
