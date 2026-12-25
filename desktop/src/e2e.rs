//! Lets a test drive the application: orders come as lines of JSON on the standard input, answers go out the same way.
//!   {"run": "script"}   runs it in the page, and answers with its value
//!   {"files": ["path"]} what the next file dialog will answer, without being shown; null to cancel
//!   {"drop": ["path"]}  as if these files were dropped on the window
//!   "crash"             crashes the page (Windows)

use std::collections::VecDeque;
use std::io::stdin;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::Deserialize;
use tauri::{Manager, WebviewWindow};

use crate::commands::Files;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Order {
    Run(String),
    Files(Option<Vec<PathBuf>>),
    Drop(Vec<PathBuf>),
    #[cfg(windows)]
    Crash,
}

static ANSWERS: Mutex<VecDeque<Option<Vec<PathBuf>>>> = Mutex::new(VecDeque::new());

pub fn answer() -> Option<Option<Vec<PathBuf>>> {
    ANSWERS.lock().unwrap().pop_front()
}

pub fn listen(window: WebviewWindow) {
    std::thread::spawn(move || {
        for line in stdin().lines().map_while(Result::ok) {
            match serde_json::from_str(&line).expect("order") {
                Order::Run(script) => window.eval_with_callback(script, |value| println!("{value}")).unwrap(),
                Order::Files(paths) => ANSWERS.lock().unwrap().push_back(paths),
                Order::Drop(paths) => window.state::<Files>().drop(paths),
                #[cfg(windows)]
                Order::Crash => crate::crash::cause(&window),
            }
        }
        window.app_handle().exit(0);
    });
}
