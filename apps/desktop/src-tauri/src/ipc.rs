//! The commands the setup page calls. Only `capabilities/setup.json` grants them, to the
//! `setup` window; each also checks for itself that the caller is that window showing the
//! bundled page, so a capability mistake alone cannot hand them to the PWA's origin.

use std::sync::Arc;

use alethio_desktop::app::App;
use alethio_desktop::logins::{OpenLinkRequest, SignInReply};
use alethio_protocol::{ChatgptSignInRequest, ChatgptSignOutRequest, ClaimCodeReply, ClaimCodeRequest, DesktopStatus, ProductInfo, SetLoginOutcome, SetLoginRequest, SetProviderKeyReply, SetProviderKeyRequest};
use tauri::{Manager, Runtime, State, WebviewWindow};

/// The bundled page's origin: `tauri://localhost`, or `http(s)://tauri.localhost` where Tauri
/// serves it that way.
pub fn allows(label: &str, url: &tauri::Url) -> bool {
    let bundled = match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        _ => false,
    };
    label == "setup" && bundled
}

pub fn guard<R: Runtime>(w: &WebviewWindow<R>) -> Result<(), String> {
    let url = w.url().map_err(|e| format!("refused: no url: {e}"))?;
    if allows(w.label(), &url) { Ok(()) } else { Err(format!("refused: {} at {}://{}", w.label(), url.scheme(), url.host_str().unwrap_or(""))) }
}

type Core<'a> = State<'a, Arc<App>>;

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn desktop_status<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, product: State<'_, ProductInfo>) -> Result<DesktopStatus, String> {
    guard(&window)?;
    let (core, product) = (core.inner().clone(), product.inner().clone());
    blocking(move || core.desktop_status(product)).await
}

#[tauri::command]
pub async fn set_provider_key<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, req: SetProviderKeyRequest) -> Result<SetProviderKeyReply, String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.set_provider_key(req)).await
}

#[tauri::command]
pub async fn pair_phone<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>) -> Result<(), String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.pair_phone().map(|_| ()).map_err(|e| e.to_string())).await?
}

#[tauri::command]
pub async fn reset_pairing<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>) -> Result<(), String> {
    guard(&window)?;
    let core = core.inner().clone();
    let windows = crate::TauriWindows::new(window.app_handle().clone(), &core);
    blocking(move || core.reset_pairing(&windows).map_err(|e| e.to_string())).await?
}

#[tauri::command]
pub async fn set_lan<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, on: bool) -> Result<(), String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.set_lan(on).map_err(|e| e.to_string())).await?
}

#[tauri::command]
pub async fn open_main<R: Runtime>(window: WebviewWindow<R>) -> Result<(), String> {
    guard(&window)?;
    let main = window.app_handle().get_webview_window("main").ok_or("the main window is not open yet")?;
    main.show().and_then(|_| main.unminimize()).and_then(|_| main.set_focus()).map_err(|e| e.to_string())
}

/// A `desktop` code from the phone, typed into the setup window (docs/M5.1-PLAN.md §1.4).
#[tauri::command]
pub async fn claim_code<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, req: ClaimCodeRequest) -> Result<ClaimCodeReply, String> {
    guard(&window)?;
    let core = core.inner().clone();
    let windows = crate::TauriWindows::new(window.app_handle().clone(), &core);
    blocking(move || core.claim_code(req, &windows)).await
}

/// The setup window's **View only on this computer**; refused while no phone is paired.
#[tauri::command]
pub async fn set_view_only<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, on: bool) -> Result<(), String> {
    guard(&window)?;
    let core = core.inner().clone();
    let windows = crate::TauriWindows::new(window.app_handle().clone(), &core);
    blocking(move || core.set_view_only(on, &windows)).await?
}

/// Tries the secret store again after "Keyring locked or unavailable".
#[tauri::command]
pub async fn retry_credential<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>) -> Result<(), String> {
    guard(&window)?;
    let core = core.inner().clone();
    let windows = crate::TauriWindows::new(window.app_handle().clone(), &core);
    blocking(move || core.retry_credential(&windows)).await?
}

/// Runs on the logins CLI, which can take seconds (a sign-in, minutes), so it never blocks the poll.
#[tauri::command]
pub async fn set_login<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, req: SetLoginRequest) -> Result<SetLoginOutcome, String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.logins().set_login(req.provider, req.action)).await?
}

#[tauri::command]
pub async fn logins_check<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>) -> Result<(), String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.logins().check()).await?
}

/// Starts the sign-in, opens the browser on the node's URL, and answers when the attempt ends.
#[tauri::command]
pub async fn chatgpt_sign_in<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, req: ChatgptSignInRequest) -> Result<SignInReply, String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.logins().sign_in(&req)).await
}

#[tauri::command]
pub async fn chatgpt_cancel<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>) -> Result<(), String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.logins().cancel()).await?
}

#[tauri::command]
pub async fn chatgpt_sign_out<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, req: ChatgptSignOutRequest) -> Result<SetLoginOutcome, String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.logins().sign_out(&req)).await?
}

/// "Stop them" for sessions launched before any login was on. The node has no route for it
/// until M5.2 L1b, so the shell answers that it is not there yet.
#[tauri::command]
pub async fn stop_unsandboxed<R: Runtime>(window: WebviewWindow<R>) -> Result<(), String> {
    guard(&window)?;
    Err("not yet: the node cannot stop these sessions from here until M5.2 L1b lands".into())
}

/// `labels` from `login-policy.json`, the only place the login strings live.
#[tauri::command]
pub async fn login_labels<R: Runtime>(window: WebviewWindow<R>) -> Result<serde_json::Value, String> {
    guard(&window)?;
    Ok(alethio_desktop::logins::labels())
}

/// Opens the manage page or the waiting sign-in in the browser. The window names the link and
/// never supplies an address; the shell checks it against the allowlist.
#[tauri::command]
pub async fn open_link<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, req: OpenLinkRequest) -> Result<(), String> {
    guard(&window)?;
    core.logins().open_link(req.link)
}

#[macro_export]
macro_rules! setup_commands {
    () => {
        tauri::generate_handler![
            $crate::ipc::desktop_status,
            $crate::ipc::set_provider_key,
            $crate::ipc::pair_phone,
            $crate::ipc::reset_pairing,
            $crate::ipc::set_lan,
            $crate::ipc::open_main,
            $crate::ipc::claim_code,
            $crate::ipc::set_view_only,
            $crate::ipc::retry_credential,
            $crate::ipc::set_login,
            $crate::ipc::logins_check,
            $crate::ipc::chatgpt_sign_in,
            $crate::ipc::chatgpt_cancel,
            $crate::ipc::chatgpt_sign_out,
            $crate::ipc::stop_unsandboxed,
            $crate::ipc::login_labels,
            $crate::ipc::open_link
        ]
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder};
    use tauri::webview::InvokeRequest;
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    const COMMANDS: [(&str, &str); 17] = [
        ("desktop_status", "{}"),
        ("set_provider_key", r#"{"req":{"provider":"deepseek","key":"sk-test"}}"#),
        ("pair_phone", "{}"),
        ("reset_pairing", "{}"),
        ("set_lan", r#"{"on":true}"#),
        ("open_main", "{}"),
        ("claim_code", r#"{"req":{"code":"0421-123456789012"}}"#),
        ("set_view_only", r#"{"on":true}"#),
        ("retry_credential", "{}"),
        ("set_login", r#"{"req":{"provider":"openai","action":{"kind":"check"}}}"#),
        ("logins_check", "{}"),
        ("chatgpt_sign_in", r#"{"req":{"consent_background_use":true}}"#),
        ("chatgpt_cancel", "{}"),
        ("chatgpt_sign_out", r#"{"req":{"forget_registration":false,"without_revoking":false}}"#),
        ("stop_unsandboxed", "{}"),
        ("login_labels", "{}"),
        ("open_link", r#"{"req":{"link":"manage"}}"#),
    ];

    #[test]
    fn only_the_setup_label_on_the_bundled_origin_is_allowed() {
        let u = |s: &str| tauri::Url::parse(s).unwrap();
        assert!(allows("setup", &u("tauri://localhost/index.html")));
        assert!(allows("setup", &u("http://tauri.localhost/index.html")));
        for (label, url) in [
            ("main", "tauri://localhost/index.html"),
            ("main", "http://127.0.0.1:4000/"),
            ("setup", "http://127.0.0.1:4000/"),
            ("setup", "http://localhost/"),
            ("setup", "tauri://localhost.evil/"),
            ("setup", "http://tauri.localhost:8080/"),
            ("setup", "https://example.com/"),
            ("setup", "file:///index.html"),
            ("Setup", "tauri://localhost/"),
        ] {
            assert!(!allows(label, &u(url)), "{label} {url}");
        }
    }

    fn core(dir: &std::path::Path) -> Arc<App> {
        let res = dir.join("res");
        std::fs::create_dir_all(&res).unwrap();
        std::fs::write(res.join("gateway-profile.json"), r#"{"models":[]}"#).unwrap();
        std::fs::write(res.join("bundle-manifest.json"), r#"{"claude_cli":{"floor":"2.1.316","ceiling":"3.0.0"},"key_providers":["deepseek"]}"#).unwrap();
        App::new(alethio_desktop::app::Options {
            data_root: dir.join("data"),
            resources: res,
            host: Default::default(),
            test_limits: None,
            claude_candidates: vec![],
            login_shell: None,
            node_name: "t".into(),
            show_setup: false,
            store: Box::new(|| Ok(Box::new(alethio_desktop::secret_store::MemoryStore::new(alethio_desktop::secret_store::Residence::CheckedOut)))),
            store_service: "dev.alethio.test".into(),
        })
        .unwrap()
    }

    fn invoke(w: &WebviewWindow<tauri::test::MockRuntime>, cmd: &str, body: &str) -> Result<serde_json::Value, String> {
        let url = w.url().unwrap();
        let req = InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url,
            body: InvokeBody::Json(serde_json::from_str(body).unwrap()),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };
        get_ipc_response(w, req).map(|b| b.deserialize::<serde_json::Value>().unwrap()).map_err(|e| e.to_string())
    }

    /// A capability that grants the commands to every window and to the PWA's origin: with it
    /// the ACL no longer refuses, so what refuses is the guard.
    const WIDENED: &str = r#"{"identifier":"widened","windows":["*"],"webviews":["*"],"remote":{"urls":["http://127.0.0.1:*"]},
        "permissions":["allow-desktop-status","allow-set-provider-key","allow-pair-phone","allow-reset-pairing","allow-set-lan","allow-open-main","allow-claim-code","allow-set-view-only","allow-retry-credential","allow-set-login","allow-logins-check","allow-chatgpt-sign-in","allow-chatgpt-cancel","allow-chatgpt-sign-out","allow-stop-unsandboxed","allow-login-labels","allow-open-link"]}"#;

    #[test]
    fn each_command_from_a_main_window_or_an_off_bundle_setup_window_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let app = mock_builder()
            .invoke_handler(crate::setup_commands!())
            .manage(core(d.path()))
            .manage(ProductInfo { name: "n".into(), identifier: "i".into(), version: "0".into() })
            .build(tauri::generate_context!(test = true))
            .unwrap();
        let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::External("http://127.0.0.1:4000/".parse().unwrap())).build().unwrap();
        let off = WebviewWindowBuilder::new(&app, "setup", WebviewUrl::External("http://127.0.0.1:4000/setup".parse().unwrap())).build().unwrap();
        for (cmd, body) in COMMANDS {
            for (w, who) in [(&main, "main"), (&off, "setup")] {
                let err = invoke(w, cmd, body).expect_err(&format!("{cmd} from {who} succeeded"));
                assert!(err.contains("not allowed"), "{cmd} from {who}: the ACL should refuse first: {err}");
            }
        }
        app.add_capability(WIDENED).unwrap();
        for (cmd, body) in COMMANDS {
            for (w, who) in [(&main, "main"), (&off, "setup")] {
                let err = invoke(w, cmd, body).expect_err(&format!("{cmd} from {who} succeeded with the capability widened"));
                assert!(err.contains(&format!("refused: {who} at http://127.0.0.1")), "{cmd} from {who}: refused for another reason: {err}");
            }
        }
        let setup = WebviewWindowBuilder::new(&app, "setup2", WebviewUrl::App("index.html".into())).build().unwrap();
        let err = invoke(&setup, "desktop_status", "{}").expect_err("a bundled window with another label");
        assert!(err.contains("refused: setup2"), "{err}");
    }
}
