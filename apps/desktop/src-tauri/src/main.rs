//! The Tauri shell: windows, the app lifecycle and the boot thread. Everything else is in the
//! library (`lib.rs`), which has no Tauri in it.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ipc;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use alethio_desktop::app::{App, Options, PairOutcome, SECOND_INSTANCE_EXIT, Windows};
use alethio_desktop::signals::{self, Sig};
use alethio_desktop::{claude, stack};
use alethio_protocol::ProductInfo;
use tauri::menu::{Menu, MenuItem, Submenu};
use tauri::{AppHandle, Manager, RunEvent, Runtime, WebviewUrl, WebviewWindowBuilder, WindowEvent};

static QUITTING: AtomicBool = AtomicBool::new(false);
static QUIT_DONE: AtomicBool = AtomicBool::new(false);

pub(crate) struct TauriWindows<R: Runtime = tauri::Wry> {
    handle: AppHandle<R>,
    title: String,
    webview_dir: PathBuf,
}

impl<R: Runtime> TauriWindows<R> {
    pub(crate) fn new(handle: AppHandle<R>, core: &App) -> Self {
        let title = handle.config().product_name.clone().unwrap_or_else(|| "desktop".into());
        TauriWindows { handle, title, webview_dir: core.dirs.webview.clone() }
    }

    fn open_setup(&self) -> tauri::Result<()> {
        if let Some(w) = self.handle.get_webview_window("setup") {
            return w.set_focus();
        }
        let mut s = WebviewWindowBuilder::new(&self.handle, "setup", WebviewUrl::App("index.html".into())).title(format!("{} setup", self.title)).inner_size(480.0, 720.0);
        if cfg!(not(target_os = "macos")) {
            s = s.data_directory(self.webview_dir.clone());
        }
        s.build().map(|_| ())
    }

    fn main_window_allows(port: u16, url: &tauri::Url) -> bool {
        url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port() == Some(port)
    }
}

impl<R: Runtime> Windows for TauriWindows<R> {
    fn open(&self, main_url: &str, setup: bool) -> std::io::Result<()> {
        let url: tauri::Url = main_url.parse().map_err(std::io::Error::other)?;
        let port = url.port().unwrap_or(0);
        let mut main = WebviewWindowBuilder::new(&self.handle, "main", WebviewUrl::External(url)).title(&self.title).inner_size(1200.0, 820.0).on_navigation(move |u| {
            let ok = Self::main_window_allows(port, u);
            if !ok {
                eprintln!("desktop: main window refused navigation to {}://{}", u.scheme(), u.host_str().unwrap_or(""));
            }
            ok
        });
        if cfg!(not(target_os = "macos")) {
            main = main.data_directory(self.webview_dir.clone());
        }
        main.build().map_err(std::io::Error::other)?;
        if setup {
            self.open_setup().map_err(std::io::Error::other)?;
        }
        Ok(())
    }

    fn navigate_main(&self, url: &str) {
        // A new query makes this a new document: a fragment-only change would not reload the PWA,
        // which reads `#view=` once at load.
        let fresh = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or_default();
        let url = match url.split_once('#') {
            Some((base, frag)) => format!("{base}?reload={fresh}#{frag}"),
            None => format!("{url}?reload={fresh}"),
        };
        if let (Some(w), Ok(u)) = (self.handle.get_webview_window("main"), url.parse()) {
            let _ = w.navigate(u);
        }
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
    std::process::Command::new("uname")
        .arg("-n")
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
    core.log(&format!("booted: http://127.0.0.1:{}", core.port()));
    core.watch_lan();
    core.watch_pair_state();
}

fn open_folder(dir: &std::path::Path) {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let _ = std::process::Command::new(opener).arg(dir).spawn();
}

fn menu(app: &tauri::App) -> tauri::Result<Menu<tauri::Wry>> {
    let name = app.config().product_name.clone().unwrap_or_else(|| "desktop".into());
    let setup = MenuItem::with_id(app, "setup", "Setup and pairing", true, None::<&str>)?;
    let folder = MenuItem::with_id(app, "data-folder", "Open data folder", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, Some("CmdOrCtrl+Q"))?;
    Menu::with_items(app, &[&Submenu::with_items(app, name, true, &[&setup, &folder, &quit])?])
}

fn main() {
    let context = tauri::generate_context!();
    let product =
        ProductInfo { name: context.config().product_name.clone().unwrap_or_default(), identifier: context.config().identifier.clone(), version: context.config().version.clone().unwrap_or_default() };
    let app = tauri::Builder::default()
        .manage(product)
        .invoke_handler(setup_commands!())
        .on_menu_event(|handle, event| {
            let core = handle.state::<Arc<App>>().inner().clone();
            match event.id().as_ref() {
                "setup" => {
                    let _ = TauriWindows::new(handle.clone(), &core).open_setup();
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
            })?;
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
