//! What the page can ask for. It only knows numbers: a path always comes from a dialog, a drop or the command line.

use std::collections::HashMap;
use std::path::{Path, PathBuf, absolute};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use coffre_files::{Chosen, Container, Export, Result, list};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeBody, Request, Response};
use tauri::{State, WebviewWindow};

use crate::dialogs::{self, Kind};

pub const EXTENSION: &str = "coffre";

struct Table<T>(Mutex<HashMap<u32, Arc<T>>>);

impl<T> Default for Table<T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<T> Table<T> {
    fn add(&self, value: T) -> u32 {
        static NEXT: AtomicU32 = AtomicU32::new(1);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        lock(&self.0).insert(id, Arc::new(value));
        id
    }

    fn get(&self, id: u32) -> Result<Arc<T>> {
        lock(&self.0).get(&id).cloned().ok_or_else(|| "Fichier inconnu.".into())
    }

    fn remove(&self, id: u32) -> Option<Arc<T>> {
        lock(&self.0).remove(&id)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
pub struct Files {
    chosen: Table<Chosen>,
    vaults: Table<Mutex<Container>>,
    folders: Table<PathBuf>,
    exports: Table<Mutex<Option<Export>>>,
    dropped: Mutex<Vec<PathBuf>>,
    launched: AtomicBool,
    crashed: AtomicBool,
    page: Mutex<Option<Channel<Event>>>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Event {
    /// The computer is about to sleep, or its session was locked.
    Lock,
    /// Files were dropped on the window: `dropped` gives them.
    Drop,
    /// The former page crashed.
    Crash,
}

impl Files {
    pub fn tell(&self, event: Event) {
        if let Some(page) = &*lock(&self.page) {
            let _ = page.send(event);
        }
    }

    pub fn drop(&self, paths: Vec<PathBuf>) {
        *lock(&self.dropped) = paths;
        self.tell(Event::Drop);
    }

    pub fn close(&self) {
        for (_, vault) in lock(&self.vaults.0).drain() {
            lock(&vault).close();
        }
        for (_, export) in lock(&self.exports.0).drain() {
            lock(&export).take();
        }
    }

    /// The page crashed, another one is about to take its place.
    pub fn crashed(&self) {
        self.close();
        lock(&self.chosen.0).clear();
        lock(&self.folders.0).clear();
        *lock(&self.page) = None;
        self.crashed.store(true, Ordering::Relaxed);
    }

    fn keep(&self, paths: &[PathBuf]) -> Result<Picked> {
        let (files, skipped) = list(paths)?;
        let files = files.into_iter().map(|f| PickedFile { path: f.name.clone(), size: f.size, mtime: f.modified, id: self.chosen.add(f) });
        Ok(Picked { files: files.collect(), skipped })
    }

    fn vault<T>(&self, id: u32, work: impl FnOnce(&mut Container) -> Result<T>) -> Result<T> {
        work(&mut lock(&*self.vaults.get(id)?))
    }
}

#[derive(Serialize)]
pub struct PickedFile {
    id: u32,
    path: String,
    size: u64,
    mtime: i64,
}

#[derive(Default, Serialize)]
pub struct Picked {
    files: Vec<PickedFile>,
    skipped: u32,
}

#[derive(Serialize)]
pub struct Opened {
    id: u32,
    name: String,
    size: u64,
}

fn name_of(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

fn is_vault(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case(EXTENSION))
}

/// Raw bytes sent by the page, with numbers in the headers.
struct Raw<'a> {
    request: &'a Request<'a>,
}

impl Raw<'_> {
    fn number<T: std::str::FromStr>(&self, name: &str) -> Result<T> {
        let text = self.request.headers().get(name).and_then(|v| v.to_str().ok());
        text.and_then(|t| t.parse().ok()).ok_or_else(|| format!("Demande incorrecte : {name}."))
    }

    fn bytes(&self) -> Result<std::borrow::Cow<'_, [u8]>> {
        match self.request.body() {
            InvokeBody::Raw(bytes) => Ok(bytes.into()),
            // The slow way, when the web engine does not pass bytes.
            InvokeBody::Json(json) => Ok(Vec::<u8>::deserialize(json).map_err(|_| "Demande incorrecte.")?.into()),
        }
    }
}

// ─── Files the user chose ───────────────────────────────────────────────────

#[tauri::command]
pub fn watch(files: State<Files>, page: Channel<Event>) {
    *lock(&files.page) = Some(page);
    if files.crashed.swap(false, Ordering::Relaxed) {
        files.tell(Event::Crash);
    }
}

#[tauri::command]
pub async fn pick(window: WebviewWindow, files: State<'_, Files>, kind: Kind) -> Result<Picked> {
    match dialogs::open(&window, kind).await {
        Some(paths) => files.keep(&paths),
        None => Ok(Picked::default()),
    }
}

#[tauri::command(async)]
pub fn dropped(files: State<Files>) -> Result<Picked> {
    let paths = std::mem::take(&mut *lock(&files.dropped));
    files.keep(&paths)
}

/// The file given on the command line (double click on a vault). Only once.
#[tauri::command(async)]
pub fn launched(files: State<Files>) -> Result<Picked> {
    if files.launched.swap(true, Ordering::Relaxed) {
        return Ok(Picked::default());
    }
    let path = std::env::args_os().skip(1).filter_map(|a| absolute(a).ok()).find(|p| is_vault(p) && p.is_file());
    files.keep(path.as_slice())
}

#[tauri::command(async)]
pub fn chosen_read(files: State<Files>, id: u32, start: u64, end: u64) -> Result<Response> {
    files.chosen.get(id)?.read(start, end).map(Response::new)
}

#[tauri::command]
pub fn chosen_forget(files: State<Files>, ids: Vec<u32>) {
    for id in ids {
        files.chosen.remove(id);
    }
}

// ─── Vaults ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn vault_new(window: WebviewWindow, files: State<'_, Files>, name: String) -> Result<Option<Opened>> {
    let Some(mut path) = dialogs::save(&window, "Créer un coffre", &name, true).await else { return Ok(None) };
    if !is_vault(&path) {
        path.as_mut_os_string().push(format!(".{EXTENSION}"));
        // The dialog asked about the name without the extension.
        if path.exists() {
            return Err(format!("« {} » existe déjà.", name_of(&path)));
        }
    }
    let name = name_of(&path);
    Ok(Some(Opened { id: files.vaults.add(Mutex::new(Container::create(path))), name, size: 0 }))
}

/// Makes a vault of a chosen file, which `vault_reopen` opens.
#[tauri::command]
pub fn vault_from(files: State<Files>, chosen: u32) -> Result<Opened> {
    let path = files.chosen.get(chosen)?.path.clone();
    files.chosen.remove(chosen);
    let name = name_of(&path);
    Ok(Opened { id: files.vaults.add(Mutex::new(Container::create(path))), name, size: 0 })
}

#[tauri::command(async)]
pub fn vault_reopen(files: State<Files>, id: u32) -> Result<Opened> {
    files.vault(id, |vault| {
        vault.close();
        *vault = Container::open(vault.path())?;
        Ok(Opened { id, name: name_of(vault.path()), size: vault.size() })
    })
}

/// Releases the file; `vault_reopen` brings it back.
#[tauri::command(async)]
pub fn vault_close(files: State<Files>, id: u32) -> Result<()> {
    files.vault(id, |vault| {
        vault.close();
        Ok(())
    })
}

#[tauri::command(async)]
pub fn vault_read(files: State<Files>, id: u32, start: u64, end: u64) -> Result<Response> {
    files.vault(id, |vault| vault.read(start, end)).map(Response::new)
}

#[tauri::command(async)]
pub fn vault_write(files: State<Files>, request: Request) -> Result<()> {
    let raw = Raw { request: &request };
    files.vault(raw.number("id")?, |vault| vault.write(raw.number("position")?, &raw.bytes()?))
}

/// Adds to the replacement of the vault.
#[tauri::command(async)]
pub fn vault_append(files: State<Files>, request: Request) -> Result<()> {
    let raw = Raw { request: &request };
    files.vault(raw.number("id")?, |vault| vault.replace_append(&raw.bytes()?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "do")]
pub enum Operation {
    Truncate { size: u64 },
    Sync,
    ReplaceBegin,
    ReplaceCopy { start: u64, end: u64 },
    ReplaceCommit,
    ReplaceAbort,
}

#[tauri::command(async)]
pub fn vault_do(files: State<Files>, id: u32, operation: Operation) -> Result<()> {
    files.vault(id, |vault| match operation {
        Operation::Truncate { size } => vault.truncate(size),
        Operation::Sync => vault.sync(),
        Operation::ReplaceBegin => vault.replace_begin(),
        Operation::ReplaceCopy { start, end } => vault.replace_copy(start, end),
        Operation::ReplaceCommit => vault.replace_commit(),
        Operation::ReplaceAbort => {
            vault.replace_abort();
            Ok(())
        }
    })
}

// ─── Exports, in clear ──────────────────────────────────────────────────────

#[tauri::command]
pub async fn export_pick(window: WebviewWindow, files: State<'_, Files>, name: String) -> Result<Option<u32>> {
    let Some(path) = dialogs::save(&window, "Exporter en clair", &name, false).await else { return Ok(None) };
    // A slip must not destroy a vault.
    if is_vault(&path) && path.exists() {
        return Err("Ce fichier est un coffre : choisis un autre nom.".into());
    }
    Ok(Some(files.exports.add(Mutex::new(Some(Export::create(path)?)))))
}

#[tauri::command]
pub async fn export_pick_folder(window: WebviewWindow, files: State<'_, Files>) -> Result<Option<u32>> {
    let folder = dialogs::open(&window, Kind::Destination).await.and_then(|mut paths| paths.pop());
    Ok(folder.map(|path| files.folders.add(path)))
}

#[tauri::command(async)]
pub fn export_into(files: State<Files>, folder: u32, path: String) -> Result<u32> {
    let export = Export::create_in(&*files.folders.get(folder)?, &path)?;
    Ok(files.exports.add(Mutex::new(Some(export))))
}

#[tauri::command(async)]
pub fn export_write(files: State<Files>, request: Request) -> Result<()> {
    let raw = Raw { request: &request };
    let export = files.exports.get(raw.number("id")?)?;
    lock(&export).as_mut().ok_or("L’export est terminé.")?.write(&raw.bytes()?)
}

/// `complete: false` removes the partial file.
#[tauri::command(async)]
pub fn export_end(files: State<Files>, id: u32, complete: bool) {
    let export = files.exports.remove(id).and_then(|e| lock(&e).take());
    if let Some(export) = export
        && complete
    {
        export.finish();
    }
}
