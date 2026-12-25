//! Locks the vault when the computer goes to sleep or its session is locked.

use tauri::{Manager, WebviewWindow};

use crate::commands::{Event, Files};

#[cfg(target_os = "linux")]
pub fn watch(window: &WebviewWindow) {
    use gio::{BusType, DBusSignalFlags, bus_get_sync};

    /// Bus, interface and name of the signals. Desktops do not agree on the interface of the lock screen.
    const SIGNALS: [(BusType, &str, &str); 6] = [
        (BusType::System, "org.freedesktop.login1.Manager", "PrepareForSleep"),
        (BusType::System, "org.freedesktop.login1.Session", "Lock"),
        (BusType::Session, "org.freedesktop.ScreenSaver", "ActiveChanged"),
        (BusType::Session, "org.gnome.ScreenSaver", "ActiveChanged"),
        (BusType::Session, "org.cinnamon.ScreenSaver", "ActiveChanged"),
        (BusType::Session, "org.mate.ScreenSaver", "ActiveChanged"),
    ];
    for (bus, interface, name) in SIGNALS {
        let Ok(connection) = bus_get_sync(bus, gio::Cancellable::NONE) else { continue };
        let window = window.clone();
        let subscription = connection.subscribe_to_signal(None, Some(interface), Some(name), None, None, DBusSignalFlags::NONE, move |signal| {
            // true: starts, false: ends. "Lock" has no value.
            if signal.parameters.try_child_get::<bool>(0).ok().flatten() != Some(false) {
                window.state::<Files>().tell(Event::Lock);
            }
        });
        // For as long as the application runs.
        std::mem::forget((subscription, connection));
    }
}

#[cfg(windows)]
pub fn watch(window: &WebviewWindow) {
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::RemoteDesktop::{NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification};
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{PBT_APMSUSPEND, WM_POWERBROADCAST, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK};

    unsafe extern "system" fn receive(hwnd: HWND, message: u32, w: WPARAM, l: LPARAM, _id: usize, window: usize) -> LRESULT {
        if matches!((message, w as u32), (WM_POWERBROADCAST, PBT_APMSUSPEND) | (WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK)) {
            // SAFETY: made by Box::leak below.
            let window = unsafe { &*(window as *const WebviewWindow) };
            window.state::<Files>().tell(Event::Lock);
        }
        // SAFETY: the arguments are those of the system.
        unsafe { DefSubclassProc(hwnd, message, w, l) }
    }

    let Ok(hwnd) = window.hwnd() else { return };
    let window: &'static WebviewWindow = Box::leak(Box::new(window.clone()));
    // SAFETY: called on the thread of the window, which lasts as long as the application.
    unsafe {
        SetWindowSubclass(hwnd.0 as HWND, Some(receive), 1, window as *const _ as usize);
        WTSRegisterSessionNotification(hwnd.0 as HWND, NOTIFY_FOR_THIS_SESSION);
    }
}
