import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import type { Bytes, Source } from '../core/source.ts';
import { StoredFile } from '../core/storage.ts';

/** A file chosen by the user. `path` is its name, after its folders when a whole folder was chosen. */
export interface PickedFile {
  id: number;
  path: string;
  size: number;
  mtime: number;
}

export interface Picked {
  files: PickedFile[];
  /** Links and special files that were left out. */
  skipped: number;
}

export interface OpenedFile {
  id: number;
  name: string;
  size: number;
}

/** Runs a command of desktop/src/commands.rs, which fails with a text to show. */
async function ask<T>(command: string, args?: object | Bytes, numbers?: Record<string, number>): Promise<T> {
  try {
    const headers = Object.fromEntries(Object.entries(numbers ?? {}).map(([k, v]) => [k, String(v)]));
    return await invoke<T>(command, args as Record<string, unknown>, { headers });
  } catch (error) {
    throw typeof error === 'string' ? new Error(error) : error;
  }
}

const bytes = async (command: string, args: object): Promise<Bytes> => new Uint8Array(await ask<ArrayBuffer>(command, args));

/** What the desktop application adds to the page. */
const api = {
  pick: (kind: 'vault' | 'files' | 'folder') => ask<Picked>('pick', { kind }),
  /** File given on the command line (double click on a vault). */
  launched: () => ask<Picked>('launched'),
  source: ({ id, size }: PickedFile): Source => ({ size, read: (start, end) => bytes('chosen_read', { id, start, end }) }),
  forget: (files: PickedFile[]) => ask<void>('chosen_forget', { ids: files.map((f) => f.id) }),

  newVault: (name: string) => ask<OpenedFile | null>('vault_new', { name }),
  vaultFrom: ({ id }: PickedFile) => ask<OpenedFile>('vault_from', { chosen: id }),
  reopen: (id: number) => ask<OpenedFile>('vault_reopen', { id }),
  /** Releases the file; reopen() brings it back. */
  close: (id: number) => ask<void>('vault_close', { id }),

  pickExport: (name: string) => ask<number | null>('export_pick', { name }),
  pickExportFolder: () => ask<number | null>('export_pick_folder'),
  exportInto: (folder: number, path: string) => ask<number>('export_into', { folder, path }),
  exportWrite: (id: number, data: Bytes) => ask<void>('export_write', data, { id }),
  exportEnd: (id: number, complete: boolean) => ask<void>('export_end', { id, complete }),

  /** `lock`: the computer is about to sleep, or its session was locked. `crash`: this page replaces one that crashed. */
  watch(on: { lock(): void; crash(): void; drop(picked: Picked): void }): void {
    const page = new Channel<'lock' | 'crash' | 'drop'>((event) => {
      if (event === 'lock') on.lock();
      else if (event === 'crash') on.crash();
      else void ask<Picked>('dropped').then(on.drop);
    });
    void ask('watch', { page });
  },
};

export const desktop = isTauri() ? api : undefined;

export function storedFile({ id, size }: OpenedFile): StoredFile {
  const run = (operation: { do: string } & Record<string, unknown>) => ask<void>('vault_do', { id, operation });
  return new StoredFile(
    {
      read: (start, end) => bytes('vault_read', { id, start, end }),
      write: (position, data) => ask('vault_write', data, { id, position }),
      truncate: (size) => run({ do: 'truncate', size }),
      sync: () => run({ do: 'sync' }),
      replaceBegin: () => run({ do: 'replaceBegin' }),
      replaceAppend: (data) => ask('vault_append', data, { id }),
      replaceCopy: (start, end) => run({ do: 'replaceCopy', start, end }),
      replaceCommit: () => run({ do: 'replaceCommit' }),
      replaceAbort: () => run({ do: 'replaceAbort' }),
    },
    size,
  );
}
