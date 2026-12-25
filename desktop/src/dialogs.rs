use std::path::PathBuf;

use coffre_files::safe_name;
use rfd::{AsyncFileDialog, FileHandle};
use serde::Deserialize;
use tauri::{Manager, WebviewWindow};

use crate::commands::EXTENSION;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Vault,
    Files,
    Folder,
    /// Folder that receives an export.
    #[serde(skip)]
    Destination,
}

pub async fn open(window: &WebviewWindow, kind: Kind) -> Option<Vec<PathBuf>> {
    #[cfg(feature = "e2e")]
    if let Some(answer) = crate::e2e::answer() {
        return answer;
    }
    let dialog = AsyncFileDialog::new().set_parent(window);
    let one = |file: Option<FileHandle>| file.map(|f| vec![f]);
    let files = match kind {
        Kind::Vault => {
            let dialog = dialog.set_title("Ouvrir un coffre").add_filter("Coffre", &[EXTENSION]);
            one(dialog.add_filter("Tous les fichiers", &["*"]).pick_file().await)
        }
        Kind::Files => dialog.set_title("Ajouter des fichiers").pick_files().await,
        Kind::Folder => one(dialog.set_title("Ajouter un dossier").pick_folder().await),
        Kind::Destination => one(dialog.set_title("Exporter en clair dans…").set_can_create_directories(true).pick_folder().await),
    };
    files.map(|files| files.iter().map(|f| f.path().into()).collect())
}

/// Asks before replacing a file that exists.
pub async fn save(window: &WebviewWindow, title: &str, name: &str, vault: bool) -> Option<PathBuf> {
    #[cfg(feature = "e2e")]
    if let Some(answer) = crate::e2e::answer() {
        return answer?.pop();
    }
    let paths = window.path();
    let mut dialog = AsyncFileDialog::new().set_parent(window).set_title(title).set_file_name(safe_name(name));
    if let Ok(folder) = if vault { paths.document_dir() } else { paths.download_dir() } {
        dialog = dialog.set_directory(folder);
    }
    if vault {
        dialog = dialog.add_filter("Coffre", &[EXTENSION]);
    }
    dialog.save_file().await.map(|f| f.path().into())
}
