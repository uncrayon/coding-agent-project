use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use alethio_desktop::{app::App, credential::Held, scheme, workspaces};
use serde::Deserialize;
use tauri::{AppHandle, Manager, http::{Request, Response, StatusCode, HeaderMap, HeaderValue}};

static WORKSPACE_ACTION: Mutex<()> = Mutex::new(());

fn json(status: u16, value: serde_json::Value) -> Response<Vec<u8>> {
    let mut headers = HeaderMap::new();
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    scheme::reply(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &headers, value.to_string().into_bytes())
}
fn failure(status: u16, reason: impl ToString) -> Response<Vec<u8>> {
    json(status, serde_json::json!({"error":"workspace_unavailable","reason":reason.to_string()}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewAction { session: String, base: String }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AttemptLink { parent: String, session: String }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RefreshProject { id: String }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenSettings { page: super::SettingsPage }

fn valid_session(session: &str) -> bool {
    session.len() == 26 && session.bytes().all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b))
}

fn attempt_group(root: &std::path::Path, session: &str, parent: Option<&str>) -> Result<serde_json::Value, String> {
    if !valid_session(session) || parent.is_some_and(|p| !valid_session(p)) { return Err("Choose a recorded task.".into()); }
    let _guard = WORKSPACE_ACTION.lock().map_err(|e| e.to_string())?;
    let dir = root.join("attempts");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?; }
    let group_of = |id: &str| -> String { std::fs::read_to_string(dir.join(format!("{id}.json"))).ok().and_then(|s| serde_json::from_str::<String>(&s).ok()).filter(|s| valid_session(s)).unwrap_or_else(|| id.into()) };
    let group = group_of(parent.unwrap_or(session));
    if parent.is_some() {
        alethio_desktop::dirs::write_atomic(&dir.join(format!("{session}.json")), &serde_json::to_vec(&group).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    }
    let mut sessions = vec![group.clone()];
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() { continue; }
        if let Some(id) = path.file_stem().and_then(|s| s.to_str()) && valid_session(id) && group_of(id) == group { sessions.push(id.to_string()); }
    }
    sessions.sort(); sessions.dedup();
    Ok(serde_json::json!({"root":group,"sessions":sessions}))
}

pub async fn handle<R: tauri::Runtime>(handle: &AppHandle<R>, label: &str, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    if label != "main" { return failure(403, "This action is available only in the app's main window."); }
    let core = handle.state::<Arc<App>>().inner().clone();
    if req.uri().path() == "/desktop/appearance" {
        return appearance(&core, &req);
    }
    if req.uri().path() == "/desktop/settings" {
        if req.method() != "POST" || req.body().len() > 128 { return failure(400, "Choose a Settings page."); }
        let action: OpenSettings = match serde_json::from_slice(req.body()) { Ok(action) => action, Err(_) => return failure(400, "Choose a Settings page.") };
        return match super::TauriWindows::new(handle.clone(), &core).open_settings(action.page) { Ok(()) => json(200, serde_json::json!({"ok":true})), Err(e) => failure(500, e) };
    }
    let held = core.held();
    let Held::Desktop(credential) = &held else { return failure(403, "Full control is needed on this computer."); };
    let client = handle.state::<reqwest::Client>();
    let me = client.get(core.target().url("/api/me")).header("cookie", alethio_desktop::cp::cookie(credential)).send().await;
    let permitted = match me {
        Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await.ok().and_then(|v| v.get("permissions").and_then(|p| p.as_array()).map(|p| p.iter().any(|v| v == "act"))).unwrap_or(false),
        _ => false,
    };
    if !permitted { return failure(403, "This computer no longer has permission to start work."); }
    let path = req.uri().path();
    let method = req.method().as_str();
    let root = core.dirs.work.clone();
    let node = core.status.snapshot().node.node;
    if path == "/desktop/workspaces" && method == "GET" {
        return match workspaces::list(&root) { Ok(items) => json(200, serde_json::json!({"workspaces":items,"node":node})), Err(e) => failure(500, e) };
    }
    if path == "/desktop/workspaces/context" && method == "GET" {
        let session = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).find(|(key, _)| key == "session").map(|(_, value)| value.into_owned()).unwrap_or_default();
        if !valid_session(&session) { return failure(400, "Choose a recorded task."); }
        return match tauri::async_runtime::spawn_blocking(move || workspaces::context(&root, &session)).await {
            Ok(Ok(context)) => match serde_json::to_value(context) { Ok(value) => json(200, value), Err(error) => failure(500, error) },
            Ok(Err(reason)) => failure(404, reason),
            Err(error) => failure(500, error),
        };
    }
    if path == "/desktop/workspaces/refresh" && method == "POST" && req.body().len() <= 1024 {
        let action: RefreshProject = match serde_json::from_slice(req.body()) { Ok(action) => action, Err(_) => return failure(400, "Choose a registered project.") };
        return match tauri::async_runtime::spawn_blocking(move || {
            let _guard = WORKSPACE_ACTION.lock().map_err(|e| e.to_string())?;
            let project = workspaces::list(&root)?.into_iter().find(|p| p.id == action.id).ok_or("Choose the project folder again.")?;
            workspaces::register(&root, std::path::Path::new(&project.source)).and_then(|value| serde_json::to_value(value).map_err(|e| e.to_string()))
        }).await { Ok(Ok(v)) => json(200, v), Ok(Err(e)) => failure(400, e), Err(e) => failure(500, e) };
    }
    if path == "/desktop/workspaces/pick" && method == "POST" {
        let handle = handle.clone();
        return match tauri::async_runtime::spawn_blocking(move || {
            let _guard = WORKSPACE_ACTION.lock().map_err(|_| "Another project operation failed.".to_string())?;
            let Some(selected) = choose_folder(&handle)? else { return Ok(serde_json::json!({"cancelled":true})); };
            workspaces::register(&root, &selected).map(|workspace| serde_json::json!({"cancelled":false,"workspace":workspace,"node":node}))
        }).await {
            Ok(Ok(value)) => json(200, value), Ok(Err(e)) => failure(400, e), Err(e) => failure(500, e),
        };
    }
    if path == "/desktop/workspaces/attempts" {
        let action = if method == "GET" {
            let session = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).find(|(k, _)| k == "session").map(|(_, v)| v.into_owned()).unwrap_or_default();
            AttemptLink { session, parent: String::new() }
        } else if method == "POST" && req.body().len() <= 1024 {
            match serde_json::from_slice(req.body()) { Ok(v) => v, Err(_) => return failure(400, "Choose the original and new task.") }
        } else { return failure(404, "Unknown desktop action."); };
        return match attempt_group(&root, &action.session, if method == "POST" { Some(&action.parent) } else { None }) { Ok(v) => json(200, v), Err(e) => failure(400, e) };
    }
    let action = if path == "/desktop/workspaces/review" && method == "GET" {
        let session = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).find(|(k, _)| k == "session").map(|(_, v)| v.into_owned()).unwrap_or_default();
        ReviewAction { session, base: String::new() }
    } else if ["/desktop/workspaces/accept", "/desktop/workspaces/drop"].contains(&path) && method == "POST" {
        if req.body().len() > 1024 { return failure(413, "The review request is too large."); }
        match serde_json::from_slice(req.body()) { Ok(action) => action, Err(_) => return failure(400, "Choose a recorded task and revision.") }
    } else { return failure(404, "Unknown desktop action."); };
    if method == "POST" {
        let response = client.get(core.target().url("/api/sessions")).header("cookie", alethio_desktop::cp::cookie(credential)).send().await;
        let ended = match response {
            Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await.ok().and_then(|v| v.as_array().map(|all| all.iter().any(|s| s.get("session").and_then(|v| v.as_str()) == Some(&format!("session:{}", action.session)) && matches!(s.get("state").and_then(|v| v.as_str()), Some("done" | "failed" | "cancelled"))))).unwrap_or(false),
            _ => false,
        };
        if !ended { return failure(409, "End the session before accepting or dropping its changes."); }
        let tree = client.get(core.target().url(&format!("/api/trees/{}", action.session))).header("cookie", alethio_desktop::cp::cookie(credential)).send().await;
        let settled = match tree {
            Ok(r) if r.status() == StatusCode::NOT_FOUND => true,
            Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await.ok().and_then(|v| v.get("agents").and_then(|a| a.as_array()).map(|agents| agents.iter().all(|a| matches!(a.get("state").and_then(|s| s.as_str()), Some("done" | "failed" | "cancelled"))))).unwrap_or(false),
            _ => false,
        };
        if !settled { return failure(409, "Wait for this task's helpers to stop before reviewing their files."); }
    }
    let path = path.to_string();
    match tauri::async_runtime::spawn_blocking(move || {
        let _guard = WORKSPACE_ACTION.lock().map_err(|_| "Another project operation failed.".to_string())?;
        let review = match path.as_str() {
            "/desktop/workspaces/accept" => workspaces::accept(&root, &action.session, &action.base),
            "/desktop/workspaces/drop" => workspaces::drop_attempt(&root, &action.session, &action.base),
            _ => workspaces::review(&root, &action.session),
        }?;
        serde_json::to_value(review).map_err(|e| e.to_string())
    }).await { Ok(Ok(v)) => json(200, v), Ok(Err(e)) => failure(409, e), Err(e) => failure(500, e) }
}

fn appearance(core: &App, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if req.method() == "PUT" && req.body().len() <= 128 {
        let appearance = match serde_json::from_slice::<alethio_desktop::config::Appearance>(req.body()) {
            Ok(value) => value,
            Err(_) => return failure(400, "Choose a complete appearance, text size and spacing preference."),
        };
        if let Err(error) = core.set_appearance(appearance) { return failure(500, error); }
    } else if req.method() != "GET" {
        return failure(400, "Choose a complete appearance, text size and spacing preference.");
    }
    json(200, serde_json::json!(core.appearance()))
}

#[cfg(target_os = "macos")]
fn choose_folder<R: tauri::Runtime>(handle: &AppHandle<R>) -> Result<Option<PathBuf>, String> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    handle.run_on_main_thread(move || {
        use objc2::MainThreadMarker;
        use objc2_app_kit::{NSOpenPanel, NSModalResponseOK};
        use objc2_foundation::NSString;
        let selected = MainThreadMarker::new().and_then(|main| {
            let panel = NSOpenPanel::openPanel(main);
            panel.setCanChooseFiles(false);
            panel.setCanChooseDirectories(true);
            panel.setAllowsMultipleSelection(false);
            panel.setTitle(Some(&NSString::from_str("Choose a project")));
            panel.setPrompt(Some(&NSString::from_str("Use project")));
            if panel.runModal() == NSModalResponseOK { panel.URL().and_then(|u| u.path()).map(|p| PathBuf::from(p.to_string())) } else { None }
        });
        let _ = tx.send(selected);
    }).map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
fn choose_folder<R: tauri::Runtime>(_: &AppHandle<R>) -> Result<Option<PathBuf>, String> {
    Err("Choose a project from the macOS desktop app. Native folder selection is not available on this platform yet.".into())
}
