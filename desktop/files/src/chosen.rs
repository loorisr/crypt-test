use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use crate::{Result, length, read_at, readable};

/// A file the user chose: picked, dropped on the window or given on the command line.
pub struct Chosen {
    pub path: PathBuf,
    /// Name, preceded by its folders when a whole folder was chosen. Always with "/".
    pub name: String,
    pub size: u64,
    /// Milliseconds since 1970.
    pub modified: i64,
    /// Kept open between two reads.
    file: Mutex<Option<File>>,
}

impl Chosen {
    pub fn new(path: PathBuf, name: String) -> Result<Self> {
        let about = fs::metadata(&path).map_err(|e| format!("« {name} » : {}", readable(e)))?;
        let modified = about.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok());
        Ok(Self { path, name, size: about.len(), modified: modified.map_or(0, |d| d.as_millis() as i64), file: Mutex::new(None) })
    }

    pub fn read(&self, start: u64, end: u64) -> Result<Vec<u8>> {
        let mut bytes = vec![0; length(start, end)?];
        let mut slot = self.file.lock().unwrap_or_else(|e| e.into_inner());
        let file = match slot.take() {
            Some(file) => file,
            None => File::open(&self.path).map_err(readable)?,
        };
        if file.metadata().map_err(readable)?.len() != self.size {
            return Err(format!("« {} » a été modifié pendant l’opération. Recommence.", self.name));
        }
        read_at(&file, &mut bytes, start).map_err(readable)?;
        // Closed at the end, so that adding thousands of files does not keep them all open.
        if end < self.size {
            *slot = Some(file);
        }
        Ok(bytes)
    }
}

/// The files behind `paths`, with the content of the folders. Also returns how many links and special files were
/// left out, for the user must know what is missing before deleting the originals.
pub fn list(paths: &[PathBuf]) -> Result<(Vec<Chosen>, u32)> {
    let mut files = Vec::new();
    let mut skipped = 0;
    for path in paths {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        visit(path, name, true, &mut files, &mut skipped)?;
    }
    Ok((files, skipped))
}

fn visit(path: &Path, name: String, chosen: bool, files: &mut Vec<Chosen>, skipped: &mut u32) -> Result<()> {
    let explain = |e| format!("« {name} » : {}", readable(e));
    let link = fs::symlink_metadata(path).map_err(explain)?.is_symlink();
    let Ok(about) = fs::metadata(path) else {
        *skipped += 1; // broken link
        return Ok(());
    };
    if about.is_file() {
        files.push(Chosen::new(path.into(), name)?);
    } else if about.is_dir() && (chosen || !link) {
        let mut content = fs::read_dir(path).map_err(explain)?.collect::<std::io::Result<Vec<_>>>().map_err(explain)?;
        content.sort_by_key(|e| e.file_name());
        for entry in content {
            let below = entry.file_name().to_string_lossy().into_owned();
            let below = if name.is_empty() { below } else { format!("{name}/{below}") };
            visit(&entry.path(), below, false, files, skipped)?;
        }
    } else {
        *skipped += 1; // a link to a folder could go round in circles; a pipe would never end
    }
    Ok(())
}
