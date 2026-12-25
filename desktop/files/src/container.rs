use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::Duration;

use same_file::Handle;

use crate::{Result, length, read_at, readable, write_at};

const HEADER: usize = 4096;
const COPY_BUFFER: usize = 4 * 1024 * 1024;
const CLOSED: &str = "Le coffre est fermé.";
const CHANGED: &str = "Le fichier du coffre a été modifié ou déplacé par un autre programme. Verrouille puis rouvre le coffre.";

/// A container on the disk. Only ever sees encrypted data.
pub struct Container {
    path: PathBuf,
    open: Option<Open>,
    replacement: Option<(File, u64)>,
}

struct Open {
    file: Handle,
    known: Fingerprint,
}

/// Changes whenever another program saves the vault. The date is left out on purpose: Windows updates it late,
/// while the file is still open.
#[derive(PartialEq)]
struct Fingerprint {
    size: u64,
    header: Vec<u8>,
}

impl Fingerprint {
    fn of(file: &File) -> io::Result<Self> {
        let size = file.metadata()?.len();
        let mut header = vec![0; HEADER.min(size as usize)];
        read_at(file, &mut header, 0)?;
        Ok(Self { size, header })
    }
}

impl Open {
    fn new(path: &Path) -> io::Result<Self> {
        let file = OpenOptions::new().read(true).write(true).open(path).or_else(|error| match error.kind() {
            // A vault on a read-only medium can still be read.
            ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => File::open(path),
            _ => Err(error),
        })?;
        let known = Fingerprint::of(&file)?;
        Ok(Self { file: Handle::from_file(file)?, known })
    }

    /// Refuses to write over a change made by another program (cloud sync, second computer…).
    fn check_unchanged(&self, path: &Path) -> Result<()> {
        // The path may lead to another file by now: saving often means replacing.
        let same = Handle::from_path(path).is_ok_and(|now| now == self.file);
        if same && Fingerprint::of(self.file.as_file()).is_ok_and(|now| now == self.known) {
            Ok(())
        } else {
            Err(CHANGED.into())
        }
    }

    fn change(&mut self, path: &Path, work: impl FnOnce(&File) -> io::Result<()>) -> Result<()> {
        self.check_unchanged(path)?;
        let file = self.file.as_file();
        work(file).map_err(readable)?;
        self.known = Fingerprint::of(file).map_err(readable)?;
        Ok(())
    }
}

impl Container {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        let open = Some(Open::new(&path).map_err(readable)?);
        Ok(Self { path, open, replacement: None })
    }

    /// Nothing is written before the first `replace_commit`, even when `path` already exists.
    pub fn create(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into(), open: None, replacement: None }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn size(&self) -> u64 {
        self.open.as_ref().map_or(0, |o| o.known.size)
    }

    fn current(&mut self) -> Result<&mut Open> {
        self.open.as_mut().ok_or_else(|| CLOSED.into())
    }

    fn temporary(&self) -> PathBuf {
        let mut name = self.path.clone().into_os_string();
        name.push(".tmp");
        name.into()
    }

    pub fn read(&mut self, start: u64, end: u64) -> Result<Vec<u8>> {
        let mut bytes = vec![0; length(start, end)?];
        read_at(self.current()?.file.as_file(), &mut bytes, start).map_err(readable)?;
        Ok(bytes)
    }

    pub fn write(&mut self, position: u64, bytes: &[u8]) -> Result<()> {
        let path = self.path.clone();
        self.current()?.change(&path, |file| write_at(file, bytes, position))
    }

    pub fn truncate(&mut self, size: u64) -> Result<()> {
        let path = self.path.clone();
        self.current()?.change(&path, |file| file.set_len(size))
    }

    pub fn sync(&mut self) -> Result<()> {
        self.current()?.file.as_file().sync_all().map_err(readable)
    }

    pub fn replace_begin(&mut self) -> Result<()> {
        if let Some(open) = &self.open {
            open.check_unchanged(&self.path)?;
        }
        self.replacement = Some((File::create(self.temporary()).map_err(readable)?, 0));
        Ok(())
    }

    pub fn replace_append(&mut self, bytes: &[u8]) -> Result<()> {
        let (file, size) = self.replacement.as_mut().ok_or(CLOSED)?;
        write_at(file, bytes, *size).map_err(readable)?;
        *size += bytes.len() as u64;
        Ok(())
    }

    /// Copies a part of the current container to the replacement.
    pub fn replace_copy(&mut self, start: u64, end: u64) -> Result<()> {
        let mut from = start;
        while from < end {
            let to = end.min(from + COPY_BUFFER as u64);
            let part = self.read(from, to)?;
            self.replace_append(&part)?;
            from = to;
        }
        Ok(())
    }

    /// The replacement takes the place of the container in one step.
    pub fn replace_commit(&mut self) -> Result<()> {
        self.replacement.as_ref().ok_or(CLOSED)?.0.sync_all().map_err(readable)?;
        if let Some(open) = &self.open {
            open.check_unchanged(&self.path)?;
        }
        // Windows refuses to replace an open file.
        self.replacement = None;
        self.open = None;
        let swapped = swap(&self.temporary(), &self.path);
        if swapped.is_err() {
            let _ = fs::remove_file(self.temporary());
        }
        // Whatever happened, one of the two versions is there.
        let reopened = Open::new(&self.path).map(|open| self.open = Some(open));
        swapped.and(reopened).map_err(readable)?;
        sync_parent(&self.path);
        Ok(())
    }

    pub fn replace_abort(&mut self) {
        if self.replacement.take().is_some() {
            let _ = fs::remove_file(self.temporary());
        }
    }

    pub fn close(&mut self) {
        self.replace_abort();
        self.open = None;
    }
}

impl Drop for Container {
    fn drop(&mut self) {
        self.close();
    }
}

/// An antivirus or an indexer can briefly hold the file on Windows.
fn swap(from: &Path, to: &Path) -> io::Result<()> {
    let mut attempt = 1;
    loop {
        match fs::rename(from, to) {
            Err(_) if cfg!(windows) && attempt < 5 => std::thread::sleep(Duration::from_millis(100 * attempt)),
            result => return result,
        }
        attempt += 1;
    }
}

/// Makes a rename durable. Windows has no equivalent, and some network disks refuse: the content itself is safe already.
fn sync_parent(path: &Path) {
    if cfg!(unix)
        && let Some(Ok(parent)) = path.parent().map(File::open)
    {
        let _ = parent.sync_all();
    }
}
