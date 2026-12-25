#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Desktop application: a window that shows the page, and access to the files the user chose.
//! Encryption happens in the page (src/core); nothing here sees a password or a key.

mod commands;
mod crash;
mod dialogs;
#[cfg(feature = "e2e")]
mod e2e;
mod sleep;

use commands::Files;
use tauri::webview::NewWindowResponse;
use tauri::{DragDropEvent, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// WebView2 only. The first line repeats what Tauri asks for by default.
const BROWSER: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required \
    --disable-breakpad --disable-crash-reporter --disable-gpu-shader-disk-cache --disable-background-networking";

/// The page itself, wherever the system serves it from.
fn is_ours(url: &tauri::Url) -> bool {
    matches!((url.scheme(), url.host_str()), ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost")))
}

fn main() {
    crash::leave_no_dump();
    let builder = tauri::Builder::default().manage(Files::default()).invoke_handler(tauri::generate_handler![
        commands::watch,
        commands::pick,
        commands::dropped,
        commands::launched,
        commands::chosen_read,
        commands::chosen_forget,
        commands::vault_new,
        commands::vault_from,
        commands::vault_reopen,
        commands::vault_close,
        commands::vault_read,
        commands::vault_write,
        commands::vault_append,
        commands::vault_do,
        commands::export_pick,
        commands::export_pick_folder,
        commands::export_into,
        commands::export_write,
        commands::export_end,
    ]);

    let app = builder
        .setup(|app| {
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Coffre")
                .inner_size(1000.0, 720.0)
                .min_inner_size(380.0, 480.0)
                // Cache, storage and history stay in memory.
                .incognito(true)
                .additional_browser_args(BROWSER)
                .general_autofill_enabled(false)
                .browser_accelerator_keys(false) // printing, saving the page…
                .devtools(cfg!(debug_assertions))
                .on_navigation(is_ours)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .build()?;
            crash::watch(&window)?;
            sleep::watch(&window);
            #[cfg(feature = "e2e")]
            e2e::listen(window);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                window.state::<Files>().drop(paths.clone());
            }
        })
        .build(tauri::generate_context!())
        .expect("the window could not be created");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            // Removes the exports and the replacements left unfinished.
            app.state::<Files>().close();
        }
    });
}
