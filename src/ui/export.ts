import { nameOf } from '../core/paths.ts';
import { VaultError } from '../core/errors.ts';
import { confirm, form, withProgress, type Progress } from './dialogs.ts';
import { desktop } from './desktop.ts';
import { formatSize } from './dom.ts';
import type { Collection, Item } from './collection.ts';

const WARNING =
  'Il sera enregistré en clair sur cet appareil : toute personne qui y a accès pourra le lire, et l’effacer plus tard peut laisser des traces.';

async function pump(from: ReadableStream<Uint8Array>, progress: Progress, write: (bytes: Uint8Array<ArrayBuffer>) => Promise<unknown> | void, advance: (n: number) => void) {
  const reader = from.getReader();
  try {
    for (;;) {
      if (progress.signal.aborted) throw new VaultError('aborted', 'Export annulé.');
      const { done, value } = await reader.read();
      if (done) return;
      await write(value as Uint8Array<ArrayBuffer>);
      advance(value.length);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Right after a click or a touch: hands a file over to the user. False when they gave up. */
export async function saveFile(file: File): Promise<boolean> {
  const touch = matchMedia('(pointer: coarse)').matches;
  if (touch && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return true;
    } catch (error) {
      if ((error as Error).name === 'AbortError') return false;
      throw error;
    }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  return true;
}

export async function exportFile(collection: Collection, item: Item): Promise<void> {
  const name = nameOf(item.path);
  await confirm(`Exporter « ${name} » ?`, WARNING, 'Exporter en clair');
  const total = item.size || 1;
  let done = 0;
  const advance = (progress: Progress) => (n: number) => progress.report((done += n) / total, formatSize(done));

  if (desktop) {
    const id = await desktop.pickExport(name);
    if (id === null) return;
    let complete = false;
    try {
      await withProgress('Export…', async (progress) => {
        await pump(await collection.stream(item.path), progress, (b) => desktop!.exportWrite(id, b), advance(progress));
      });
      complete = true;
    } finally {
      await desktop.exportEnd(id, complete);
    }
    return;
  }

  // Written directly to the chosen file when the browser allows it.
  const picker = (window as any).showSaveFilePicker as undefined | ((o: object) => Promise<any>);
  if (picker) {
    const handle = await picker({ suggestedName: name }).catch((error: Error) => {
      if (error.name === 'AbortError') return null;
      throw error;
    });
    if (!handle) return;
    const writable = await handle.createWritable();
    try {
      await withProgress('Export…', async (progress) => {
        await pump(await collection.stream(item.path), progress, (b) => writable.write(b), advance(progress));
      });
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => {});
      throw error;
    }
    return;
  }

  const parts: Uint8Array<ArrayBuffer>[] = [];
  await withProgress('Export…', async (progress) => {
    await pump(await collection.stream(item.path), progress, (b) => void parts.push(b), advance(progress));
  });
  const file = new File(parts, name, { type: 'application/octet-stream' });
  // Safari only allows sharing or saving right after a touch, hence this second step.
  await form({
    title: 'Fichier prêt',
    intro: `« ${name} » (${formatSize(file.size)}) peut être enregistré.`,
    fields: [],
    action: 'Enregistrer',
    submit: () => saveFile(file),
  });
}

/** Desktop only: writes a folder ("" for everything) with its tree. */
export async function exportFolder(collection: Collection, dir: string): Promise<void> {
  const files = collection.items().filter((i) => i.kind === 'file' && (dir === '' || i.path.startsWith(`${dir}/`)));
  const parent = dir.slice(0, dir.length - nameOf(dir).length);
  await confirm(
    dir ? `Exporter le dossier « ${nameOf(dir)} » ?` : 'Tout exporter ?',
    WARNING.replace('Il sera enregistré', 'Son contenu sera enregistré'),
    'Exporter en clair',
  );
  const folder = await desktop!.pickExportFolder();
  if (folder === null) return;
  const total = files.reduce((sum, f) => sum + (f.size ?? 0), 0) || 1;
  let done = 0;
  await withProgress('Export…', async (progress) => {
    for (const item of files) {
      const id = await desktop!.exportInto(folder, item.path.slice(parent.length));
      let complete = false;
      try {
        await pump(await collection.stream(item.path), progress, (b) => desktop!.exportWrite(id, b), (n) =>
          progress.report((done += n) / total, nameOf(item.path)),
        );
        complete = true;
      } finally {
        await desktop!.exportEnd(id, complete);
      }
    }
  });
}
