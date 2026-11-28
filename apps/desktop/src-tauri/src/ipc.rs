//! Native Settings commands remain restricted to the bundled document, even though Tasks
//! and Settings now share a physical window.

use std::sync::Arc;

use alethio_desktop::app::App;
use alethio_desktop::logins::{OpenLinkRequest, SignInReply};
use alethio_protocol::{ChatgptSignInRequest, ChatgptSignOutRequest, ClaimCodeReply, ClaimCodeRequest, DeleteProviderKeyReply, DeleteProviderKeyRequest, DesktopStatus, ProductInfo, SetLoginOutcome, SetLoginRequest, SetProviderKeyReply, SetProviderKeyRequest};
use tauri::{Manager, Runtime, State, WebviewWindow};

/// The bundled page's origin: `tauri://localhost`, or `http(s)://tauri.localhost` where Tauri
/// serves it that way.
pub fn allows(label: &str, url: &tauri::Url) -> bool {
    let bundled = match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        _ => false,
    };
    let appearance = matches!(url.query(), None | Some("theme=dark" | "theme=light" | "theme=system"));
    label == "main" && bundled && matches!(url.path(), "" | "/" | "/index.html") && appearance && url.username().is_empty() && url.password().is_none()
}

pub fn guard<R: Runtime>(w: &WebviewWindow<R>) -> Result<(), String> {
    let url = w.url().map_err(|e| format!("refused: no url: {e}"))?;
    if allows(w.label(), &url) { Ok(()) } else { Err(format!("refused: {} at {}://{}", w.label(), url.scheme(), url.host_str().unwrap_or(""))) }
}

type Core<'a> = State<'a, Arc<App>>;

#[derive(serde::Serialize)]
pub struct OnboardingStatus { complete: bool, ready: bool }

#[derive(serde::Serialize)]
pub struct SettingsStatus {
    #[serde(flatten)]
    status: DesktopStatus,
    onboarding: OnboardingStatus,
    appearance: alethio_desktop::config::Appearance,
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn desktop_status<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, product: State<'_, ProductInfo>) -> Result<SettingsStatus, String> {
    guard(&window)?;
    let (core, product) = (core.inner().clone(), product.inner().clone());
    blocking(move || {
        let status = core.desktop_status(product);
        let onboarding = OnboardingStatus { complete: core.onboarding_complete(), ready: core.onboarding_ready(&status) };
        SettingsStatus { status, onboarding, appearance: core.appearance() }
    }).await
}

#[tauri::command]
pub async fn set_provider_key<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, req: SetProviderKeyRequest) -> Result<SetProviderKeyReply, String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.set_provider_key(req)).await
}

#[tauri::command]
pub async fn delete_provider_key<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, req: DeleteProviderKeyRequest) -> Result<DeleteProviderKeyReply, String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.delete_provider_key(req)).await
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
    let core = window.state::<Arc<App>>();
    crate::TauriWindows::new(window.app_handle().clone(), &core).open_tasks()
}

#[tauri::command]
pub async fn finish_onboarding<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, product: State<'_, ProductInfo>) -> Result<(), String> {
    guard(&window)?;
    let (app, product) = (core.inner().clone(), product.inner().clone());
    blocking(move || app.finish_onboarding(&app.desktop_status(product))).await??;
    crate::TauriWindows::new(window.app_handle().clone(), &core).open_tasks()
}

#[tauri::command]
pub async fn open_app_settings<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, section: crate::AppSettingsSection) -> Result<(), String> {
    guard(&window)?;
    crate::TauriWindows::new(window.app_handle().clone(), &core).open_app_settings(section)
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

/// Opens Terminal on the user's own `claude auth login`; answers once Terminal opened. The node
/// then follows Claude Code's status, which the window reads on its usual poll.
#[tauri::command]
pub async fn claude_sign_in<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>) -> Result<SignInReply, String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.logins().claude_sign_in()).await
}

/// "Stop them" for sessions launched before any login was on.
#[tauri::command]
pub async fn stop_unsandboxed<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>) -> Result<(), String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.logins().stop_unsandboxed()).await?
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

/// Settings' Cloudflare card: one command, the action in the request (docs/CLOUDFLARE-COMPUTE.md).
#[tauri::command]
pub async fn cloudflare<R: Runtime>(window: WebviewWindow<R>, core: Core<'_>, req: alethio_desktop::app::CloudflareRequest) -> Result<serde_json::Value, String> {
    guard(&window)?;
    let core = core.inner().clone();
    blocking(move || core.cloudflare(req)).await?
}

#[macro_export]
macro_rules! setup_commands {
    () => {
        tauri::generate_handler![
            $crate::ipc::desktop_status,
            $crate::ipc::set_provider_key,
            $crate::ipc::delete_provider_key,
            $crate::ipc::pair_phone,
            $crate::ipc::reset_pairing,
            $crate::ipc::set_lan,
            $crate::ipc::open_main,
            $crate::ipc::finish_onboarding,
            $crate::ipc::open_app_settings,
            $crate::ipc::claim_code,
            $crate::ipc::set_view_only,
            $crate::ipc::retry_credential,
            $crate::ipc::set_login,
            $crate::ipc::logins_check,
            $crate::ipc::chatgpt_sign_in,
            $crate::ipc::chatgpt_cancel,
            $crate::ipc::chatgpt_sign_out,
            $crate::ipc::claude_sign_in,
            $crate::ipc::stop_unsandboxed,
            $crate::ipc::login_labels,
            $crate::ipc::open_link,
            $crate::ipc::cloudflare
        ]
    };
}

#[cfg(test)]
#[path = "../tests/common/mod.rs"]
mod window_test_fixture;

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder};
    use tauri::webview::InvokeRequest;
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    const COMMANDS: [(&str, &str); 21] = [
        ("desktop_status", "{}"),
        ("set_provider_key", r#"{"req":{"provider":"deepseek","key":"sk-test"}}"#),
        ("delete_provider_key", r#"{"req":{"provider":"deepseek"}}"#),
        ("pair_phone", "{}"),
        ("reset_pairing", "{}"),
        ("set_lan", r#"{"on":true}"#),
        ("open_main", "{}"),
        ("finish_onboarding", "{}"),
        ("open_app_settings", r#"{"section":"general"}"#),
        ("claim_code", r#"{"req":{"code":"0421-123456789012"}}"#),
        ("set_view_only", r#"{"on":true}"#),
        ("retry_credential", "{}"),
        ("set_login", r#"{"req":{"provider":"openai","action":{"kind":"check"}}}"#),
        ("logins_check", "{}"),
        ("chatgpt_sign_in", r#"{"req":{"consent_background_use":true}}"#),
        ("claude_sign_in", "{}"),
        ("chatgpt_cancel", "{}"),
        ("chatgpt_sign_out", r#"{"req":{"forget_registration":false,"without_revoking":false}}"#),
        ("stop_unsandboxed", "{}"),
        ("login_labels", "{}"),
        ("open_link", r#"{"req":{"link":"manage"}}"#),
        ("cloudflare", r#"{"req":{"action":"status"}}"#),
    ];

    #[test]
    fn only_main_on_the_bundled_settings_document_is_allowed() {
        let u = |s: &str| tauri::Url::parse(s).unwrap();
        assert!(allows("main", &u("tauri://localhost/index.html#onboarding")));
        assert!(allows("main", &u("tauri://localhost")));
        assert!(allows("main", &u("tauri://localhost/#connections")));
        assert!(allows("main", &u("http://tauri.localhost/index.html#access")));
        for theme in ["dark", "light", "system"] { assert!(allows("main", &u(&format!("tauri://localhost/index.html?theme={theme}#connections")))); }
        for (label, url) in [
            ("setup", "tauri://localhost/index.html"),
            ("main", "cp://localhost/"),
            ("main", "cp://localhost/index.html"),
            ("main", "tauri://localhost/other.html"),
            ("main", "tauri://localhost/index.html?remote=1"),
            ("main", "tauri://localhost/index.html?theme=sepia"),
            ("main", "tauri://localhost/index.html?theme=original"),
            ("main", "tauri://localhost/index.html?theme=quiet"),
            ("main", "tauri://localhost/index.html?theme=low-light"),
            ("main", "tauri://localhost/index.html?theme=light&textSize=largest"),
            ("main", "tauri://localhost/index.html?theme=light&remote=1"),
            ("main", "tauri://localhost/index.html?theme=light&theme=dark"),
            ("main", "tauri://user@localhost/index.html"),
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

    #[test]
    fn bundled_main_can_read_settings_without_a_usable_desktop_credential() {
        use alethio_desktop::app::Windows;
        let d = tempfile::tempdir().unwrap();
        let core = core(d.path());
        let app = mock_builder()
            .invoke_handler(crate::setup_commands!())
            .manage(core.clone())
            .manage(ProductInfo { name: "Alethio".into(), identifier: "i".into(), version: "0".into() })
            .build(tauri::generate_context!(test = true)).unwrap();
        let windows = crate::TauriWindows::new(app.handle().clone(), &core);
        windows.open(alethio_desktop::scheme::MAIN_URL, true).unwrap();
        let main = app.get_webview_window("main").unwrap();
        assert_eq!(main.url().unwrap().fragment(), Some("onboarding"));
        assert_eq!(app.webview_windows().len(), 1);
        let status = invoke(&main, "desktop_status", "{}").unwrap();
        assert_eq!(status["product"]["name"], "Alethio");
        assert_eq!(status["onboarding"], serde_json::json!({"complete":false,"ready":false}));
        assert_eq!(status["appearance"], serde_json::json!({"style":"original","textSize":"normal","spacing":"comfortable"}));
        assert!(invoke(&main, "login_labels", "{}").unwrap().get("openai").is_some());
        assert!(invoke(&main, "finish_onboarding", "{}").unwrap_err().contains("Connect a model"));
        windows.open_settings(crate::SettingsPage::Computer).unwrap();
        windows.open_tasks().unwrap();
        assert_eq!(app.webview_windows().len(), 1);
        assert!(app.get_webview_window("setup").is_none());
    }

    #[test]
    fn only_fixed_settings_navigation_and_appearance_precede_the_desktop_credential_gate() {
        use alethio_desktop::app::Windows;
        let d = tempfile::tempdir().unwrap();
        let core = core(d.path());
        let app = mock_builder().manage(core.clone()).build(tauri::generate_context!(test = true)).unwrap();
        crate::TauriWindows::new(app.handle().clone(), &core).open(alethio_desktop::scheme::MAIN_URL, false).unwrap();
        let request = |method: &str, path: &str, body: &str| tauri::http::Request::builder().method(method).uri(path).body(body.as_bytes().to_vec()).unwrap();
        let call = |label, req| tauri::async_runtime::block_on(crate::desktop_routes::handle(app.handle(), label, req));
        assert_eq!(call("main", request("POST", "/desktop/settings", r#"{"page":"access"}"#)).status(), 200);
        let appearance = call("main", request("GET", "/desktop/appearance", ""));
        assert_eq!(appearance.status(), 200);
        assert_eq!(serde_json::from_slice::<serde_json::Value>(appearance.body()).unwrap(), serde_json::json!({"style":"original","textSize":"normal","spacing":"comfortable"}));
        assert_eq!(app.webview_windows().len(), 1);
        for (method, path, body, status) in [
            ("GET", "/desktop/settings", "", 400),
            ("POST", "/desktop/settings", r#"{"page":"https://example.com"}"#, 400),
            ("POST", "/desktop/settings", r#"{"page":"access","command":"set_lan"}"#, 400),
            ("PUT", "/desktop/appearance", r#"{"theme":"sepia"}"#, 400),
            ("PUT", "/desktop/appearance", r#"{"theme":"dark","command":"set_lan"}"#, 400),
            ("POST", "/desktop/appearance", r#"{"theme":"dark"}"#, 400),
            ("POST", "/desktop/workspaces/pick", "{}", 403),
            ("POST", "/desktop/setup", "{}", 403),
        ] { assert_eq!(call("main", request(method, path, body)).status(), status, "{method} {path} {body}"); }
        assert_eq!(call("other", request("POST", "/desktop/settings", r#"{"page":"connections"}"#)).status(), 403);
        assert_eq!(call("other", request("GET", "/desktop/appearance", "")).status(), 403);
        assert!(serde_json::from_str::<crate::AppSettingsSection>(r#""https://example.com""#).is_err());
    }

    #[test]
    fn appearance_route_commits_only_complete_preferences_and_keeps_failed_writes_unchanged() {
        use super::window_test_fixture::{Fixture, Recorder, quit_and_check};
        let fixture = Fixture::new();
        let core = fixture.app();
        core.boot(&Recorder::default()).unwrap();
        let app = mock_builder().manage(core.clone()).build(tauri::generate_context!(test = true)).unwrap();
        let call = |label: &str, method: &str, body: &str| {
            let req = tauri::http::Request::builder().method(method).uri("/desktop/appearance").body(body.as_bytes().to_vec()).unwrap();
            tauri::async_runtime::block_on(crate::desktop_routes::handle(app.handle(), label, req))
        };
        for style in ["original", "quiet", "low-light", "dark", "light", "system"] {
            let body = serde_json::json!({"style":style,"textSize":"largest","spacing":"compact"});
            let response = call("main", "PUT", &body.to_string());
            assert_eq!(response.status(), 200);
            assert_eq!(serde_json::from_slice::<serde_json::Value>(response.body()).unwrap(), body);
            assert_eq!(serde_json::from_slice::<serde_json::Value>(call("main", "GET", "").body()).unwrap(), body);
            assert_eq!(serde_json::to_value(alethio_desktop::config::DesktopConfig::load_or_create(&core.dirs.config_file(), || panic!()).unwrap().appearance).unwrap(), body);
        }
        let committed = std::fs::read(core.dirs.config_file()).unwrap();
        for invalid in [
            "{}", r#"{"theme":"light"}"#, r#"{"style":"quiet"}"#,
            r#"{"style":"quiet","textSize":"largest","spacing":"compact","command":"set_lan"}"#,
            r#"{"style":"quiet","textSize":200,"spacing":"compact"}"#,
            r#"{"style":"quiet","textSize":"largest","spacing":"unknown"}"#,
            r#"{"style":"unknown","textSize":"largest","spacing":"compact"}"#,
        ] {
            assert_eq!(call("main", "PUT", invalid).status(), 400, "{invalid}");
            assert_eq!(std::fs::read(core.dirs.config_file()).unwrap(), committed);
        }
        assert_eq!(call("main", "PUT", &"x".repeat(129)).status(), 400);
        assert_eq!(call("other", "PUT", r#"{"style":"quiet","textSize":"normal","spacing":"comfortable"}"#).status(), 403);
        assert_eq!(std::fs::read(core.dirs.config_file()).unwrap(), committed);
        quit_and_check(&core);
    }

    #[test]
    fn settings_menu_keeps_the_current_native_category_or_guide_and_reuses_main() {
        use alethio_desktop::app::Windows;
        let d = tempfile::tempdir().unwrap();
        let core = core(d.path());
        let app = mock_builder().manage(core.clone()).build(tauri::generate_context!(test = true)).unwrap();
        let windows = crate::TauriWindows::new(app.handle().clone(), &core);
        windows.open(alethio_desktop::scheme::MAIN_URL, true).unwrap();
        let main = app.get_webview_window("main").unwrap();
        for page in ["onboarding", "access", "computer", "connections"] {
            main.navigate(crate::bundled_url(page, alethio_desktop::config::Theme::Dark)).unwrap();
            windows.focus_settings().unwrap();
            assert_eq!(main.url().unwrap(), crate::bundled_url(page, alethio_desktop::config::Theme::Dark));
            assert_eq!(app.webview_windows().len(), 1);
        }
        windows.open_tasks().unwrap();
        windows.focus_settings().unwrap();
        assert_eq!(main.url().unwrap(), crate::bundled_url("connections", alethio_desktop::config::Theme::Light));
        windows.open_settings(crate::SettingsPage::Access).unwrap();
        assert_eq!(main.url().unwrap(), crate::bundled_url("access", alethio_desktop::config::Theme::Light));
        assert_eq!(app.webview_windows().len(), 1);
    }

    #[test]
    fn every_document_navigation_starts_with_the_persisted_appearance() {
        use alethio_desktop::app::Windows;
        use alethio_desktop::config::{Appearance, AppearanceStyle, TextSize, Spacing, Theme};
        use super::window_test_fixture::{Fixture, Recorder, quit_and_check};
        for (style, theme, expected) in [(AppearanceStyle::Original, Theme::Light, "light"), (AppearanceStyle::Quiet, Theme::Light, "light"), (AppearanceStyle::LowLight, Theme::Dark, "dark"), (AppearanceStyle::Dark, Theme::Dark, "dark"), (AppearanceStyle::Light, Theme::Light, "light"), (AppearanceStyle::System, Theme::System, "system")] {
            let fixture = Fixture::new();
            let core = fixture.app();
            core.boot(&Recorder::default()).unwrap();
            let appearance = Appearance { style, text_size: TextSize::Largest, spacing: Spacing::Compact };
            core.set_appearance(appearance).unwrap();
            let app = mock_builder().invoke_handler(crate::setup_commands!()).manage(core.clone())
                .manage(ProductInfo { name: "Alethio".into(), identifier: "i".into(), version: "0".into() })
                .build(tauri::generate_context!(test = true)).unwrap();
            let windows = crate::TauriWindows::new(app.handle().clone(), &core);
            windows.open(alethio_desktop::scheme::MAIN_URL, false).unwrap();
            let main = app.get_webview_window("main").unwrap();
            assert_eq!(main.url().unwrap().as_str(), format!("cp://localhost/?theme={expected}"));
            for (section, fragment) in [
                (crate::AppSettingsSection::Machines, "machines"),
                (crate::AppSettingsSection::Permissions, "permissions"),
                (crate::AppSettingsSection::General, "general"),
            ] {
                windows.open_app_settings(section).unwrap();
                assert_eq!(main.url().unwrap().as_str(), format!("cp://localhost/settings?theme={expected}#{fragment}"));
                windows.navigate_main(alethio_desktop::scheme::MAIN_URL);
                assert_eq!(main.url().unwrap().as_str(), format!("cp://localhost/?theme={expected}"));
            }
            windows.open_settings(crate::SettingsPage::Computer).unwrap();
            let native = crate::bundled_url("computer", theme);
            assert_eq!(main.url().unwrap(), native);
            assert_eq!(invoke(&main, "desktop_status", "{}").unwrap()["appearance"], serde_json::to_value(appearance).unwrap());
            windows.focus_settings().unwrap();
            assert_eq!(main.url().unwrap(), native);
            windows.navigate_main(alethio_desktop::scheme::MAIN_URL);
            assert_eq!(main.url().unwrap(), native);
            windows.open_tasks().unwrap();
            assert_eq!(main.url().unwrap().as_str(), format!("cp://localhost/?theme={expected}"));
            assert_eq!(app.webview_windows().len(), 1);
            quit_and_check(&core);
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
    const WIDENED: &str = r#"{"identifier":"widened","windows":["*"],"webviews":["*"],"remote":{"urls":["http://127.0.0.1:*","cp://localhost/*"]},
        "permissions":["allow-desktop-status","allow-set-provider-key","allow-delete-provider-key","allow-pair-phone","allow-reset-pairing","allow-set-lan","allow-open-main","allow-finish-onboarding","allow-open-app-settings","allow-claim-code","allow-set-view-only","allow-retry-credential","allow-set-login","allow-logins-check","allow-chatgpt-sign-in","allow-chatgpt-cancel","allow-chatgpt-sign-out","allow-claude-sign-in","allow-stop-unsandboxed","allow-login-labels","allow-open-link","allow-cloudflare"]}"#;

    #[test]
    fn every_native_command_rejects_remote_content_even_with_a_widened_capability() {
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

    #[test]
    fn task_content_and_other_bundled_paths_cannot_invoke_any_native_settings_command() {
        for url in ["cp://localhost/", "tauri://localhost/other.html"] {
            let d = tempfile::tempdir().unwrap();
            let app = mock_builder().invoke_handler(crate::setup_commands!()).manage(core(d.path()))
                .manage(ProductInfo { name: "n".into(), identifier: "i".into(), version: "0".into() })
                .build(tauri::generate_context!(test = true)).unwrap();
            app.add_capability(WIDENED).unwrap();
            let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::CustomProtocol(url.parse().unwrap())).build().unwrap();
            for (cmd, body) in COMMANDS {
                let err = invoke(&main, cmd, body).expect_err(&format!("{cmd} from {url} succeeded"));
                assert!(err.contains("refused: main"), "{cmd} from {url}: {err}");
            }
        }
    }
}
