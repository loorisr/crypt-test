use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use crate::{Result, readable};

/// File name accepted by Windows and Linux.
pub fn safe_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c < ' ' { '_' } else { c })
        .collect();
    let clean = clean.trim_end_matches(['.', ' ']);
    if clean.is_empty() {
        return "_".into();
    }
    let stem = clean.split('.').next().unwrap_or_default().to_ascii_lowercase();
    let numbered = |prefix| stem.strip_prefix(prefix).is_some_and(|n: &str| n.len() == 1 && n.as_bytes()[0].is_ascii_digit());
    if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul") || numbered("com") || numbered("lpt") {
        format!("_{clean}")
    } else {
        clean.into()
    }
}

/// A file being exported, in clear, at the user's request. Removed when it is dropped before `finish`.
pub struct Export {
    path: PathBuf,
    file: Option<File>,
}

impl Export {
    pub fn create(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        let file = Some(File::create(&path).map_err(readable)?);
        Ok(Self { path, file })
    }

    /// Creates `relative` (a vault path) under `dir`, without ever leaving it or overwriting anything.
    pub fn create_in(dir: &Path, relative: &str) -> Result<Self> {
        let mut parts: Vec<String> = relative.split('/').map(safe_name).collect();
        let name = parts.pop().unwrap_or_else(|| "_".into());
        let parent = dir.join(parts.iter().collect::<PathBuf>());
        fs::create_dir_all(&parent).map_err(readable)?;
        let (stem, extension) = match name.rfind('.') {
            Some(dot) if dot > 0 => name.split_at(dot),
            _ => (name.as_str(), ""),
        };
        let mut n = 1;
        loop {
            let path = parent.join(if n == 1 { name.clone() } else { format!("{stem} ({n}){extension}") });
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(file) => return Ok(Self { path, file: Some(file) }),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => n += 1,
                Err(error) => return Err(readable(error)),
            }
        }
    }

    pub fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.file.as_mut().ok_or("L’export est terminé.")?.write_all(bytes).map_err(readable)
    }

    pub fn finish(mut self) {
        self.file = None;
    }
}

impl Drop for Export {
    fn drop(&mut self) {
        if self.file.take().is_some() {
            let _ = fs::remove_file(&self.path);
        }
    }
}
