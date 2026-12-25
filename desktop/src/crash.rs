//! Crashes of the web engine. They happen: its media players work in the same process as the page.

use tauri::{Manager, WebviewWindow};

use crate::commands::Files;

/// A copy of the memory of a crashed process would put decrypted files and the password on the disk. To be called
/// before anything else: the processes of the web engine inherit it.
#[cfg(target_os = "linux")]
pub fn leave_no_dump() {
    // Nothing of the memory goes in the copy, whoever collects it.
    let _ = std::fs::write("/proc/self/coredump_filter", "0");
    // No copy at all. Unlike 0, 1 also stops those handed to a program (apport, systemd-coredump): see core(5).
    let none = libc::rlimit { rlim_cur: 1, rlim_max: 1 };
    // SAFETY: the pointer is valid during the call.
    unsafe { libc::setrlimit(libc::RLIMIT_CORE, &none) };
}

#[cfg(windows)]
pub fn leave_no_dump() {
    use windows_sys::Win32::System::Diagnostics::Debug::{SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SetErrorMode};
    // Windows Error Reporting stays out of it.
    // SAFETY: no memory involved.
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };
}

/// The keys died with the page: releases the files, and starts again from the first screen.
fn recover(window: &WebviewWindow) {
    window.state::<Files>().crashed();
    if window.reload().is_err() {
        window.app_handle().exit(1);
    }
}

#[cfg(target_os = "linux")]
pub fn watch(window: &WebviewWindow) -> tauri::Result<()> {
    use webkit2gtk::WebViewExt;

    let ours = window.clone();
    window.with_webview(move |webview| {
        webview.inner().connect_web_process_terminated(move |_, _| recover(&ours));
    })
}

#[cfg(windows)]
pub fn watch(window: &WebviewWindow) -> tauri::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    };
    use webview2_com::ProcessFailedEventHandler;

    let ours = window.clone();
    window.with_webview(move |webview| {
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, failure| {
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            if let Some(failure) = failure {
                // SAFETY: the pointer is valid during the call.
                unsafe { failure.ProcessFailedKind(&mut kind)? };
            }
            match kind {
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => recover(&ours),
                // The whole engine is gone, the window with it.
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => ours.app_handle().request_restart(),
                // The others are started again by the engine.
                _ => {}
            }
            Ok(())
        }));
        // SAFETY: called on the thread of the window.
        let _ = unsafe { webview.controller().CoreWebView2().and_then(|view| view.add_ProcessFailed(&handler, &mut 0)) };
    })
}

/// Crashes the page. On Linux, the test does it with a signal.
#[cfg(all(windows, feature = "e2e"))]
pub fn cause(window: &WebviewWindow) {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows_core::w;

    let done = window.with_webview(|webview| {
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
        // SAFETY: called on the thread of the window.
        unsafe {
            let view = webview.controller().CoreWebView2().unwrap();
            view.CallDevToolsProtocolMethod(w!("Page.crash"), w!("{}"), &handler).unwrap();
        }
    });
    done.unwrap();
}
