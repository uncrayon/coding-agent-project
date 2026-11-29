//! The Tauri shell: windows, the app lifecycle and the boot thread. Everything else is in the
//! library (`lib.rs`), which has no Tauri in it.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ipc;
mod desktop_routes;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use alethio_desktop::app::{App, Options, PairOutcome, SECOND_INSTANCE_EXIT, Windows};
use alethio_desktop::{scheme, session_bus};
use alethio_desktop::signals::{self, Sig};
use alethio_desktop::{claude, stack};
use alethio_protocol::ProductInfo;
use tauri::menu::{Menu, MenuItem, Submenu};
use tauri::http::{Request, Response};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, Runtime, UriSchemeContext, UriSchemeResponder, WebviewUrl, WebviewWindowBuilder, WindowEvent};

static QUITTING: AtomicBool = AtomicBool::new(false);
static QUIT_DONE: AtomicBool = AtomicBool::new(false);

pub(crate) struct TauriWindows<R: Runtime = tauri::Wry> {
    handle: AppHandle<R>,
    title: String,
    webview_dir: PathBuf,
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SettingsPage { Connections, Computer, Access }

impl SettingsPage {
    fn fragment(self) -> &'static str { match self { Self::Connections => "connections", Self::Computer => "computer", Self::Access => "access" } }
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AppSettingsSection { Machines, Permissions, General }

impl AppSettingsSection {
    fn fragment(self) -> &'static str { match self { Self::Machines => "machines", Self::Permissions => "permissions", Self::General => "general" } }
}

fn with_theme(mut url: tauri::Url, theme: alethio_desktop::config::Theme) -> tauri::Url {
    url.set_query(Some(match theme {
        alethio_desktop::config::Theme::Dark => "theme=dark",
        alethio_desktop::config::Theme::Light => "theme=light",
        alethio_desktop::config::Theme::System => "theme=system",
    }));
    url
}

fn bundled_url(fragment: &str, theme: alethio_desktop::config::Theme) -> tauri::Url {
    let origin = if cfg!(target_os = "windows") { "http://tauri.localhost/index.html" } else { "tauri://localhost/index.html" };
    let mut url = with_theme(tauri::Url::parse(origin).expect("fixed bundled URL"), theme);
    url.set_fragment(Some(fragment));
    url
}

impl<R: Runtime> TauriWindows<R> {
    pub(crate) fn new(handle: AppHandle<R>, core: &App) -> Self {
        let title = handle.config().product_name.clone().unwrap_or_else(|| "desktop".into());
        TauriWindows { handle, title, webview_dir: core.dirs.webview.clone() }
    }

    fn open_settings(&self, page: SettingsPage) -> Result<(), String> {
        self.show_page(bundled_url(page.fragment(), self.handle.state::<Arc<App>>().appearance().theme()))
    }

    fn focus_settings(&self) -> Result<(), String> {
        let w = self.handle.get_webview_window("main").ok_or_else(|| format!("{} is still starting. Try again in a moment.", self.title))?;
        if w.url().is_ok_and(|current| ipc::allows("main", &current)) {
            return w.show().and_then(|_| w.unminimize()).and_then(|_| w.set_focus()).map_err(|e| e.to_string());
        }
        self.open_settings(SettingsPage::Connections)
    }

    fn open_tasks(&self) -> Result<(), String> {
        self.show_page(with_theme(scheme::MAIN_URL.parse().expect("fixed task URL"), self.handle.state::<Arc<App>>().appearance().theme()))
    }

    fn open_app_settings(&self, section: AppSettingsSection) -> Result<(), String> {
        let mut url: tauri::Url = scheme::MAIN_URL.parse().expect("fixed app URL");
        url.set_path("/settings");
        url.set_fragment(Some(section.fragment()));
        self.show_page(with_theme(url, self.handle.state::<Arc<App>>().appearance().theme()))
    }

    fn show_page(&self, url: tauri::Url) -> Result<(), String> {
        let w = self.handle.get_webview_window("main").ok_or_else(|| format!("{} is still starting. Try again in a moment.", self.title))?;
        if w.url().map_err(|e| e.to_string())? != url { w.navigate(url).map_err(|e| e.to_string())?; }
        w.show().and_then(|_| w.unminimize()).and_then(|_| w.set_focus()).map_err(|e| e.to_string())
    }
}

impl<R: Runtime> Windows for TauriWindows<R> {
    fn open(&self, main_url: &str, onboarding: bool) -> std::io::Result<()> {
        let theme = self.handle.state::<Arc<App>>().appearance().theme();
        let url = if onboarding { bundled_url("onboarding", theme) } else { with_theme(main_url.parse().map_err(std::io::Error::other)?, theme) };
        let mut main = WebviewWindowBuilder::new(&self.handle, "main", WebviewUrl::CustomProtocol(url))
            .title(&self.title)
            .inner_size(1440.0, 900.0)
            .min_inner_size(640.0, 480.0)
            .on_navigation(|u| {
                let ok = scheme::navigation_allowed(u) || ipc::allows("main", u);
                if !ok {
                    eprintln!("desktop: main window refused navigation to {}://{}", u.scheme(), u.host_str().unwrap_or(""));
                }
                ok
            })
            .on_new_window(|u, _| {
                if scheme::external_allowed(&u) { let _ = alethio_desktop::logins::open_external(u.as_str()); }
                NewWindowResponse::Deny
            });
        if cfg!(not(target_os = "macos")) {
            main = main.data_directory(self.webview_dir.clone());
        }
        no_network_proxy(&main.build().map_err(std::io::Error::other)?).map_err(std::io::Error::other)?;
        Ok(())
    }

    /// Reloads the PWA after the held credential changed, so it reads `/api/me` again.
    fn navigate_main(&self, url: &str) {
        if let (Some(w), Ok(u)) = (self.handle.get_webview_window("main"), url.parse()) {
            if w.url().is_ok_and(|current| scheme::navigation_allowed(&current)) { let _ = w.navigate(with_theme(u, self.handle.state::<Arc<App>>().appearance().theme())); }
        }
    }
}

/// The webviews reach the control plane only through `cp://`, so they need no network proxy;
/// WebKitGTK's default follows `HTTP_PROXY` even to loopback, where a link's target is the shell's
/// own listener.
fn no_network_proxy<R: Runtime>(w: &tauri::WebviewWindow<R>) -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    w.with_webview(|pw| {
        use webkit2gtk::{NetworkProxyMode, WebViewExt, WebsiteDataManagerExt};
        if let Some(m) = pw.inner().website_data_manager() {
            m.set_network_proxy_settings(NetworkProxyMode::NoProxy, None);
        }
    })?;
    #[cfg(not(target_os = "linux"))]
    let _ = w;
    Ok(())
}

/// The `cp://` handler: the webview's requests, with the held credential added, to the listener
/// the shell holds. Answers from the async runtime and never blocks it.
fn cp_request(ctx: UriSchemeContext<'_, tauri::Wry>, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let label = ctx.webview_label().to_string();
    let handle = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move { responder.respond(cp_forward(&handle, &label, req).await) });
}

async fn cp_forward(handle: &AppHandle, label: &str, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let json = |status: u16, error: &str| {
        let mut h = tauri::http::HeaderMap::new();
        h.insert(tauri::http::header::CONTENT_TYPE, tauri::http::HeaderValue::from_static("application/json"));
        scheme::reply(tauri::http::StatusCode::from_u16(status).expect("a status"), &h, format!("{{\"error\":\"{error}\"}}").into_bytes())
    };
    let Some(core) = handle.try_state::<Arc<App>>() else { return json(503, "starting") };
    if req.uri().path().starts_with("/desktop/") { return desktop_routes::handle(handle, label, req).await; }
    let up = match scheme::forward(label, &req, &core.held(), &core.target()) {
        Ok(up) => up,
        Err(refusal) => return refusal.reply(),
    };
    let client = handle.state::<reqwest::Client>();
    let mut r = client.request(up.method, up.url);
    for (k, v) in up.headers {
        r = r.header(k, v);
    }
    match r.body(up.body).send().await {
        Ok(resp) => {
            let (status, headers) = (resp.status(), resp.headers().clone());
            match resp.bytes().await {
                Ok(body) => scheme::reply(status, &headers, body.to_vec()),
                Err(_) => json(502, "upstream"),
            }
        }
        Err(_) => json(502, "upstream"),
    }
}

fn resources(app: &tauri::App) -> tauri::Result<PathBuf> {
    if cfg!(debug_assertions)
        && let Some(dir) = std::env::var_os("ALETHIO_DESKTOP_RESOURCES") {
            return Ok(PathBuf::from(dir));
        }
    // build.mjs maps the staged resources to `resources/`; a bundler that flattens the mapping
    // (macOS keeps them in Contents/Resources) leaves the manifest at the top instead.
    let dir = app.path().resource_dir()?;
    let nested = dir.join("resources");
    Ok(if nested.join("bundle-manifest.json").is_file() { nested } else { dir })
}

fn host_name() -> String {
    session_bus::as_launched(std::process::Command::new("uname").arg("-n"))
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "desktop".into())
}

fn begin_quit(handle: AppHandle, core: Arc<App>) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        core.log("quitting: node, then workerd");
        if !core.quit() {
            core.log("quit: a sidecar did not stop in time");
        }
        QUIT_DONE.store(true, Ordering::SeqCst);
        handle.exit(0);
    });
}

fn boot_loop(core: Arc<App>, windows: TauriWindows) {
    let mut wait = Duration::from_secs(1);
    loop {
        match core.boot(&windows) {
            Ok(()) => break,
            Err(e) if e.is_second_instance() => {
                eprintln!("desktop: {}; exiting", e.error);
                std::process::exit(SECOND_INSTANCE_EXIT);
            }
            Err(e) => {
                core.log(&format!("boot failed at {:?}: {}; retrying in {} s", e.step, e.error, wait.as_secs()));
                std::thread::sleep(wait);
                wait = (wait * 2).min(Duration::from_secs(30));
            }
        }
        if QUITTING.load(Ordering::SeqCst) {
            return;
        }
    }
    core.log(&format!("booted: control plane on 127.0.0.1:{}, main window at {}", core.port(), core.main_url()));
    core.watch_lan();
    core.watch_pair_state();
}

fn open_folder(dir: &std::path::Path) {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let _ = session_bus::as_launched(std::process::Command::new(opener).arg(dir)).spawn();
}

fn menu(app: &tauri::App) -> tauri::Result<Menu<tauri::Wry>> {
    let name = app.config().product_name.clone().unwrap_or_else(|| "desktop".into());
    let settings = MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?;
    let folder = MenuItem::with_id(app, "data-folder", "Open data folder", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, Some("CmdOrCtrl+Q"))?;
    let main = Submenu::with_items(app, name, true, &[&settings, &folder, &quit])?;
    // On macOS, Cmd+C/V/X/A/Z reach a web view only through an Edit menu holding those items:
    // without one, pasting a key into the setup window does nothing.
    #[cfg(target_os = "macos")]
    let edit = {
        use tauri::menu::PredefinedMenuItem as P;
        Submenu::with_items(
            app,
            "Edit",
            true,
            &[&P::undo(app, None)?, &P::redo(app, None)?, &P::separator(app)?, &P::cut(app, None)?, &P::copy(app, None)?, &P::paste(app, None)?, &P::select_all(app, None)?],
        )?
    };
    #[cfg(target_os = "macos")]
    let items: &[&dyn tauri::menu::IsMenuItem<tauri::Wry>] = &[&main, &edit];
    #[cfg(not(target_os = "macos"))]
    let items: &[&dyn tauri::menu::IsMenuItem<tauri::Wry>] = &[&main];
    Menu::with_items(app, items)
}

fn main() {
    #[cfg(target_os = "linux")]
    session_bus::disable_autolaunch();
    let context = tauri::generate_context!();
    let product =
        ProductInfo { name: context.config().product_name.clone().unwrap_or_default(), identifier: context.config().identifier.clone(), version: context.config().version.clone().unwrap_or_default() };
    let app = tauri::Builder::default()
        .manage(product)
        .manage(alethio_desktop::cp::client())
        .register_asynchronous_uri_scheme_protocol(scheme::SCHEME, cp_request)
        .invoke_handler(setup_commands!())
        .on_menu_event(|handle, event| {
            let core = handle.state::<Arc<App>>().inner().clone();
            match event.id().as_ref() {
                "settings" => {
                    let _ = TauriWindows::new(handle.clone(), &core).focus_settings();
                }
                "data-folder" => open_folder(&core.dirs.root),
                "quit" => begin_quit(handle.clone(), core),
                _ => {}
            }
        })
        .setup(move |app| {
            let data_root = app.path().app_data_dir()?;
            let host = stack::HostEnv::read(|k| std::env::var(k).ok());
            let core = App::new(Options {
                data_root,
                resources: resources(app)?,
                claude_candidates: claude::candidates(std::env::var_os("PATH").as_deref(), host.home.as_deref().map(std::path::Path::new)),
                login_shell: std::env::var_os("SHELL").map(PathBuf::from),
                host,
                test_limits: std::env::var(stack::TEST_LIMITS_VAR).ok(),
                node_name: host_name(),
                show_setup: std::env::var("ALETHIO_DESKTOP_SHOW_SETUP").is_ok_and(|v| v == "1"),
                store: Box::new(alethio_desktop::secret_store::open),
                store_service: app.config().identifier.clone(),
            })?;
            core.logins().set_opener(Box::new(alethio_desktop::logins::open_external));
            app.manage(core.clone());
            app.set_menu(menu(app)?)?;
            let handle = app.handle().clone();
            let (c, h) = (core.clone(), handle.clone());
            signals::install(move |s| match s {
                Sig::Quit => begin_quit(h.clone(), c.clone()),
                Sig::DevPair => match c.pair_phone() {
                    Ok(PairOutcome::Pairing { restart }) => c.log(&format!("dev pair: workerd restarted in {} ms", restart.as_millis())),
                    Ok(other) => c.log(&format!("dev pair: {other:?}")),
                    Err(e) => c.log(&format!("dev pair: {e}")),
                },
            });
            let windows = TauriWindows::new(handle, &core);
            std::thread::Builder::new().name("boot".into()).spawn(move || boot_loop(core, windows)).expect("spawn the boot thread");
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let handle = window.app_handle().clone();
                    let core = handle.state::<Arc<App>>().inner().clone();
                    begin_quit(handle, core);
                }
        })
        .build(context)
        .expect("build the app");
    app.run(|handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event
            && !QUIT_DONE.load(Ordering::SeqCst) {
                api.prevent_exit();
                if let Some(core) = handle.try_state::<Arc<App>>() {
                    begin_quit(handle.clone(), core.inner().clone());
                }
            }
    });
}
