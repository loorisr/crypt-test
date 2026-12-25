import { BlobFile } from '../core/blobfile.ts';
import { EditableVault, type NewFile } from '../core/editor.ts';
import { VaultError } from '../core/errors.ts';
import { checkName, cleanPath, nameOf } from '../core/paths.ts';
import { BlobSource } from '../core/source.ts';
import { Vault } from '../core/vault.ts';
import { form, withProgress, type Progress } from './dialogs.ts';
import { formatSize, h, plural } from './dom.ts';
import { kdf } from './kdf.ts';
import { WARNING, checkPassword, newVaultFields } from './password.ts';

const STEP = 1024 * 1024;

export interface CreatedVault {
  blob: File;
  vault: Vault;
}

/** Buttons to choose files, as many times as needed: photos and documents rarely come from the same place. */
function filePicker(): { element: HTMLElement; files: File[] } {
  const files: File[] = [];
  const status = h('p', { className: 'detail', role: 'status' });
  const none = h('button', { type: 'button', textContent: 'Tout retirer' });
  const update = () => {
    const names = files.slice(0, 3).map((f) => f.name).join(', ');
    const size = formatSize(files.reduce((sum, f) => sum + f.size, 0));
    status.textContent = files.length ? `${plural(files.length, 'fichier')}, ${size} : ${names}${files.length > 3 ? '…' : ''}` : 'Aucun fichier choisi.';
    none.hidden = files.length === 0;
  };
  const choose = (label: string, folder: boolean) => {
    const button = h('button', { type: 'button', textContent: label });
    button.onclick = () => {
      const input = h('input', { type: 'file', multiple: true, webkitdirectory: folder });
      input.onchange = () => {
        files.push(...(input.files ?? []));
        update();
      };
      input.click();
    };
    return button;
  };
  none.onclick = () => {
    files.length = 0;
    update();
  };
  update();
  // Phones either ignore the choice of a folder or do it badly.
  const folders = 'webkitdirectory' in HTMLInputElement.prototype && !matchMedia('(pointer: coarse)').matches;
  const buttons = h('div', { className: 'choices' }, choose('Choisir des fichiers', false), folders && choose('Choisir un dossier', true), none);
  return { element: h('div', { className: 'field' }, buttons, status), files };
}

const toNewFile = (file: File): NewFile => ({
  path: cleanPath(file.webkitRelativePath || file.name) ?? 'Sans nom',
  mtime: file.lastModified,
  open: () => file.stream(),
});

async function build(name: string, files: File[], password: string, compress: boolean, { signal, report }: Progress): Promise<CreatedVault> {
  report(null, 'Préparation de la clé…');
  const target = new BlobFile();
  const writer = await EditableVault.create(target, password, { compress }, kdf);
  const total = files.reduce((sum, f) => sum + f.size, 0) || 1;
  // Half of the bar for writing, half for reading back.
  await writer.add(files.map(toNewFile), { signal, onProgress: (bytes, path) => report(bytes / total / 2, nameOf(path)) });
  writer.close();

  // The originals may well be deleted right after: everything is read back from what is about to be saved.
  const blob = new File([target.blob()], name, { type: 'application/octet-stream' });
  report(0.5, 'Vérification…');
  const vault = await Vault.open(new BlobSource(blob), password, kdf);
  const written = vault.entries().filter((e) => e.kind === 'file');
  let read = 0;
  for (const entry of written) {
    const source = vault.source(entry.path);
    let position = 0;
    do {
      if (signal.aborted) throw new VaultError('aborted', 'Opération annulée.');
      const end = Math.min(position + STEP, source.size);
      await source.read(position, end);
      read += end - position;
      position = end;
      report(0.5 + read / total / 2, `Vérification de ${nameOf(entry.path)}`);
    } while (position < source.size);
  }
  if (written.length !== files.length) throw new VaultError('damaged', 'Le coffre créé est incomplet. Recommence.');
  return { blob, vault };
}

/** Creates a vault without a disk to write on: it is encrypted in the page, and the user saves the result. */
export async function createInBrowser(): Promise<CreatedVault> {
  const { element, files } = filePicker();
  const asked = await form({
    title: 'Créer un coffre',
    intro: WARNING,
    content: element,
    fields: [
      ...newVaultFields,
      { name: 'name', label: 'Nom du coffre', value: 'Mon coffre', hint: 'Il restera visible sans le mot de passe.' },
    ],
    action: 'Créer le coffre',
    submit({ password, again, compress, name }) {
      if (files.length === 0) throw new VaultError('bad-name', 'Choisis au moins un fichier.');
      checkPassword(password!, again!);
      // Characters that Windows refuses, or that downloads replace.
      const clean = checkName(name!.replace(/\.coffre$/i, '').replace(/[<>:"/\\|?*]/g, '-'));
      return { password: password!, compress: compress === 'on', name: `${clean}.coffre` };
    },
  });
  return withProgress('Création du coffre…', (progress) => build(asked.name, files, asked.password, asked.compress, progress));
}
