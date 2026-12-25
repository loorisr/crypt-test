//! Files of the desktop application: containers, exports and the files to add.

mod chosen;
mod container;
mod export;

use std::fs::File;
use std::io;

pub use chosen::{Chosen, list};
pub use container::Container;
pub use export::{Export, safe_name};

/// What the user reads when something goes wrong.
pub type Result<T> = std::result::Result<T, String>;

pub(crate) fn readable(error: io::Error) -> String {
    use io::ErrorKind::*;
    match error.kind() {
        NotFound => "Le fichier est introuvable : il a été déplacé, renommé ou supprimé.".into(),
        PermissionDenied => "L’accès au fichier est refusé.".into(),
        ReadOnlyFilesystem => "Le support est en lecture seule.".into(),
        StorageFull | QuotaExceeded => "Il n’y a plus assez de place sur le disque.".into(),
        FileTooLarge => "Le fichier est trop gros pour ce support (4 Go au plus en FAT32).".into(),
        UnexpectedEof => "Lecture impossible : le fichier est plus court que prévu.".into(),
        _ => format!("Le système a refusé l’opération : {error}"),
    }
}

/// Reads exactly `buffer.len()` bytes.
pub(crate) fn read_at(file: &File, buffer: &mut [u8], position: u64) -> io::Result<()> {
    #[cfg(unix)]
    return std::os::unix::fs::FileExt::read_exact_at(file, buffer, position);
    #[cfg(windows)]
    {
        let mut done = 0;
        while done < buffer.len() {
            match std::os::windows::fs::FileExt::seek_read(file, &mut buffer[done..], position + done as u64) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(n) => done += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}

pub(crate) fn write_at(file: &File, bytes: &[u8], position: u64) -> io::Result<()> {
    #[cfg(unix)]
    return std::os::unix::fs::FileExt::write_all_at(file, bytes, position);
    #[cfg(windows)]
    {
        let mut done = 0;
        while done < bytes.len() {
            match std::os::windows::fs::FileExt::seek_write(file, &bytes[done..], position + done as u64) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => done += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}

/// Length of `start..end`, refusing what no caller has a reason to ask for.
pub(crate) fn length(start: u64, end: u64) -> Result<usize> {
    const MOST: u64 = 256 * 1024 * 1024;
    match end.checked_sub(start) {
        Some(n) if n <= MOST => Ok(n as usize),
        _ => Err("Lecture refusée : étendue incorrecte.".into()),
    }
}
