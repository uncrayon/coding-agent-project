// P0 probe app (docs/M5-PLAN.md §5 rows 1 to 5, macOS row M6). Three windows: `local` (the bundled
// page, the only window its capability names), `local2` (the bundled page, no capability) and
// `remote` (a page served by the probe on 127.0.0.1). Environment, set only by the probe:
// PROBE_PORT (the probe server), PROBE_DATA_DIR (webview data directory), PROBE_WIDEN=1 (a runtime
// capability granting both commands to every window and to 127.0.0.1), PROBE_NO_GUARD=1 (skip the
// in-command guard), PROBE_EXIT_AFTER_MS (quit by itself).
use std::io::Write;
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

fn guard(w: &WebviewWindow) -> Result<(), String> {
    if std::env::var_os("PROBE_NO_GUARD").is_some() {
        return Ok(());
    }
    let url = w.url().map_err(|e| e.to_string())?;
    let bundled = matches!((url.scheme(), url.host_str()), ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost")));
    if w.label() == "local" && bundled { Ok(()) } else { Err(format!("guard refused label={} url={url}", w.label())) }
}

#[tauri::command]
fn ping(window: WebviewWindow) -> Result<String, String> {
    guard(&window)?;
    Ok(format!("pong {}", window.label()))
}

#[tauri::command]
fn secret(window: WebviewWindow) -> Result<String, String> {
    guard(&window)?;
    Ok("secret-ok".into())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![ping, secret])
        .setup(|app| {
            let cfg = app.config();
            let exe = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default();
            println!("HELLO identifier={} product={} pid={} exe={exe}", cfg.identifier, cfg.product_name.clone().unwrap_or_default(), std::process::id());
            std::io::stdout().flush().ok();
            if std::env::var_os("PROBE_WIDEN").is_some() {
                app.add_capability(r#"{"identifier":"widened","windows":["*"],"remote":{"urls":["http://127.0.0.1:*/*","http://localhost:*/*"]},"permissions":["allow-ping","allow-secret"]}"#)?;
            }
            let port = std::env::var("PROBE_PORT").unwrap_or_else(|_| "9".into());
            let host = std::env::var("PROBE_HOST").unwrap_or_else(|_| "127.0.0.1".into());
            let data = std::env::var_os("PROBE_DATA_DIR").map(std::path::PathBuf::from);
            let windows = [
                ("local", WebviewUrl::App("index.html".into())),
                ("local2", WebviewUrl::App("index.html?w=2".into())),
                ("remote", WebviewUrl::External(format!("http://{host}:{port}/remote").parse()?)),
            ];
            for (label, url) in windows {
                let mut b = WebviewWindowBuilder::new(app, label, url).title(label).inner_size(480.0, 360.0);
                if let Some(d) = &data {
                    b = b.data_directory(d.clone());
                }
                b.build()?;
            }
            if let Some(ms) = std::env::var("PROBE_EXIT_AFTER_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(ms));
                    handle.exit(0);
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("tauri-hello");
}
