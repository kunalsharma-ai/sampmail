//! SampMail desktop: a window onto the person's SampMail server (Cloud, or their organisation's own Core).
//!
//! The first time, a bundled page asks for the server address (the one they'd open in a browser); after that the
//! window opens it directly. The server's own pages run as they do in a browser (sign-in, SSO, passkeys and offline
//! mail all work as on the web) and get no access to app commands. The app adds: mailto: links open a new message,
//! links to other sites open in the default browser, one window at a time, and the window's size is remembered.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

/// Server address built in for this deployment (`SAMPMAIL_WEB_URL=https://mail.example.com npm run build`).
const BUILT_IN_SERVER: Option<&str> = option_env!("SAMPMAIL_WEB_URL");
const EXTERNAL_MARK: &str = "sampmail-external";

/// Runs in every page before its own scripts: tells the web app it's in the desktop app, and sends links to other
/// sites (and new windows) to the default browser instead of replacing SampMail.
const INIT_SCRIPT: &str = r##"
(() => {
  window.SampMailApp = Object.freeze({ platform: "desktop", version: "__VERSION__" });
  const mark = "#sampmail-external";
  const away = (href) => { try { const u = new URL(href, location.href); return /^https?:$/.test(u.protocol) && u.origin !== location.origin ? u : null; } catch { return null; } };
  document.addEventListener("click", (e) => {
    const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a || e.defaultPrevented) return;
    const u = away(a.href);
    if (u && (a.target === "_blank" || location.protocol !== "tauri:")) { e.preventDefault(); location.href = u.href.split("#")[0] + mark; }
  }, true);
  const open = window.open;
  window.open = function (href, ...rest) { const u = href && away(String(href)); if (u) { location.href = u.href.split("#")[0] + mark; return null; } return open.call(window, href, ...rest); };
})();
"##;

#[derive(Serialize, Deserialize, Default)]
struct Saved {
    server: Option<String>,
}

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("server.json"))
}

fn saved_server(app: &AppHandle) -> Option<String> {
    let p = config_path(app)?;
    let s: Saved = serde_json::from_str(&fs::read_to_string(p).ok()?).ok()?;
    s.server
}

/// Accepts https addresses, and http only for this computer (for testing). Returns the cleaned address.
pub fn clean_server(input: &str) -> Result<Url, String> {
    let t = input.trim();
    let with_scheme = if t.contains("://") { t.to_string() } else { format!("https://{t}") };
    let mut u = Url::parse(&with_scheme).map_err(|_| "That isn't a web address. It looks like https://mail.example.com".to_string())?;
    let local = matches!(u.host_str(), Some("localhost") | Some("127.0.0.1") | Some("[::1]"));
    match u.scheme() {
        "https" => {}
        "http" if local => {}
        "http" => return Err("Use the https:// address. SampMail doesn't open servers over plain http.".into()),
        _ => return Err("Use the https:// address of your SampMail server.".into()),
    }
    if u.host_str().unwrap_or("").is_empty() { return Err("Add the server's name, like mail.example.com.".into()); }
    u.set_fragment(None);
    u.set_query(None);
    if !u.path().ends_with('/') { let p = format!("{}/", u.path()); u.set_path(&p); }
    Ok(u)
}

/// What the server picker shows: the address in use (if any) and the one built in.
#[tauri::command]
fn server_info(app: AppHandle) -> serde_json::Value {
    serde_json::json!({ "saved": saved_server(&app), "builtIn": BUILT_IN_SERVER, "version": app.package_info().version.to_string() })
}

/// Saves the server address and opens it in the window.
#[tauri::command]
fn open_server(app: AppHandle, window: WebviewWindow, address: String) -> Result<String, String> {
    let u = clean_server(&address)?;
    if let Some(p) = config_path(&app) {
        if let Some(dir) = p.parent() { let _ = fs::create_dir_all(dir); }
        fs::write(&p, serde_json::to_string(&Saved { server: Some(u.to_string()) }).unwrap_or_default()).map_err(|e| format!("Couldn't save the address: {e}"))?;
    }
    window.navigate(u.clone()).map_err(|e| e.to_string())?;
    Ok(u.to_string())
}

fn launcher_url() -> Url {
    // Bundled pages are served from tauri://localhost (macOS, Linux) or http://tauri.localhost (Windows).
    Url::parse(if cfg!(windows) { "http://tauri.localhost/index.html?change=1" } else { "tauri://localhost/index.html?change=1" }).expect("valid")
}

/// Opens a mailto: link as a new message in My Email.
fn open_mailto(app: &AppHandle, link: &str) {
    let Some(w) = app.get_webview_window("main") else { return };
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    if saved_server(app).is_none() { return; }
    let js = format!("location.hash = {};", serde_json::to_string(link).unwrap_or_else(|_| "\"\"".into()));
    let _ = w.eval(&js);
}

/// Decides each navigation: the app's own pages and web pages stay in the window (sign-in pages of identity providers
/// included); links marked by the init script, and other kinds of link, go to the system.
fn on_navigation(app: &AppHandle, url: &Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "mailto" => { open_mailto(app, url.as_str()); false }
        "http" | "https" => {
            if url.host_str() == Some("tauri.localhost") { return true; }
            if url.fragment() == Some(EXTERNAL_MARK) {
                let mut clean = url.clone();
                clean.set_fragment(None);
                let _ = app.opener().open_url(clean.as_str(), None::<&str>);
                return false;
            }
            true
        }
        "about" | "data" | "blob" => true,
        _ => { let _ = app.opener().open_url(url.as_str(), None::<&str>); false }
    }
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    let change = MenuItem::with_id(app, "change-server", "Change server…", true, None::<&str>)?;
    let reload = MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))?;
    let server = Submenu::with_items(app, "Server", true, &[&reload, &PredefinedMenuItem::separator(app)?, &change])?;
    menu.append(&server)?;
    Ok(menu)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // A second launch (or a mailto: link while running) goes to the window that's already open.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            for a in argv.iter().filter(|a| a.to_ascii_lowercase().starts_with("mailto:")) { open_mailto(app, a); }
            if let Some(w) = app.get_webview_window("main") { let _ = w.unminimize(); let _ = w.show(); let _ = w.set_focus(); }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .invoke_handler(tauri::generate_handler![server_info, open_server])
        .menu(|app| build_menu(app))
        .on_menu_event(|app, e| {
            let Some(w) = app.get_webview_window("main") else { return };
            match e.id().as_ref() {
                "change-server" => { let _ = w.navigate(launcher_url()); }
                "reload" => { let _ = w.eval("location.reload()"); }
                _ => {}
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let start = match saved_server(&handle).and_then(|s| Url::parse(&s).ok()) {
                Some(u) => WebviewUrl::External(u),
                None => WebviewUrl::App("index.html".into()),
            };
            let nav = handle.clone();
            WebviewWindowBuilder::new(app, "main", start)
                .title("SampMail")
                .inner_size(1280.0, 820.0)
                .min_inner_size(880.0, 600.0)
                .initialization_script(&INIT_SCRIPT.replace("__VERSION__", &handle.package_info().version.to_string()))
                .on_navigation(move |u| on_navigation(&nav, u))
                .build()?;
            // mailto: links the system hands over while SampMail is running (macOS) or that started it.
            #[cfg(any(windows, target_os = "linux"))]
            { let _ = app.deep_link().register_all(); }
            let dl = handle.clone();
            app.deep_link().on_open_url(move |e| {
                for u in e.urls() { if u.scheme() == "mailto" { open_mailto(&dl, u.as_str()); } }
            });
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                let first = handle.clone();
                let links: Vec<String> = urls.iter().filter(|u| u.scheme() == "mailto").map(|u| u.to_string()).collect();
                // Give the page a moment to load before filling in the message.
                std::thread::spawn(move || { std::thread::sleep(std::time::Duration::from_secs(4)); for l in links { open_mailto(&first, &l); } });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running SampMail");
}

#[cfg(test)]
mod tests {
    use super::clean_server;

    #[test]
    fn server_addresses() {
        assert_eq!(clean_server("mail.example.com").unwrap().as_str(), "https://mail.example.com/");
        assert_eq!(clean_server(" https://mail.example.com/app#inbox ").unwrap().as_str(), "https://mail.example.com/app/");
        assert_eq!(clean_server("http://127.0.0.1:8766").unwrap().as_str(), "http://127.0.0.1:8766/");
        assert!(clean_server("http://mail.example.com").is_err());
        assert!(clean_server("ftp://mail.example.com").is_err());
        assert!(clean_server("not a url at all").is_err());
    }
}
