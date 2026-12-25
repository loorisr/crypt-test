import { deflate } from './compress.ts';
import { CHUNK, TAG, commitment, importFileKey, importRoot, indexKey, random, sealChunk, sealIndex } from './crypto.ts';
import { VaultError } from './errors.ts';
import {
  DATA_START, encodeHead, encodeIndex, encodeSlot, slotPosition, storedSize,
  type Entry, type FileEntry, type Head, type Index, type Slot,
} from './format.ts';
import { KDF_DEFAULTS, type Kdf } from './kdf.ts';
import { freePath, isInside, isValidPath, parentOf } from './paths.ts';
import { blocks, type Bytes, type Source } from './source.ts';
import { Vault, indexAad, loadVault, unlock, type VaultState } from './vault.ts';

/** Sequential writer for the file that will replace the current one. */
export interface Replacement {
  append(bytes: Bytes): Promise<void>;
  /** Copies a range of the current file. */
  copy(start: number, end: number): Promise<void>;
}

/** Storage of a container. Implemented by the desktop application. */
export interface WritableFile extends Source {
  write(position: number, bytes: Bytes): Promise<void>;
  truncate(size: number): Promise<void>;
  /** Resolves once everything written so far is on the disk. */
  sync(): Promise<void>;
  /** Builds a new file next to the current one, then swaps them atomically. */
  replace(build: (out: Replacement) => Promise<void>): Promise<void>;
}

export interface NewFile {
  path: string;
  mtime: number;
  open(): Promise<ReadableStream<Uint8Array>> | ReadableStream<Uint8Array>;
}

export interface AddOptions {
  signal?: AbortSignal;
  /** Called with the number of bytes read since the start. */
  onProgress?(bytes: number, path: string): void;
}

const COPY_STEP = 16 * 1024 * 1024;
const GARBAGE_MIN = 16 * 1024 * 1024;
/** Below this gain on the first chunk the file is stored as is (photos, videos, archives…). */
const WORTH_COMPRESSING = 0.95;

interface Target {
  head: Head;
  root: CryptoKey;
}

async function newTarget(password: string, kdf: Kdf): Promise<Target> {
  const params = { ...KDF_DEFAULTS, salt: random(32) };
  const root = await importRoot(await kdf(password, params));
  return { root, head: { kdf: params, commitment: await commitment(root) } };
}

async function seal({ head, root }: Target, index: Index, seq: number, offset: number): Promise<{ slot: Slot; sealed: Bytes }> {
  const plain = encodeIndex(index);
  const slot: Slot = { seq, offset, length: plain.length + TAG, salt: random(32) };
  return { slot, sealed: await sealIndex(await indexKey(root, slot.salt), indexAad(head, slot), plain) };
}

function headerPage(head: Head, slot: Slot): Bytes {
  const page = new Uint8Array(DATA_START);
  page.set(encodeHead(head));
  page.set(encodeSlot(slot), slotPosition(slot.seq));
  return page;
}

function addParents(entries: Map<string, Entry>, path: string, mtime: number): void {
  const parent = parentOf(path);
  if (!parent) return;
  const existing = entries.get(parent);
  if (existing?.kind === 'dir') return;
  if (existing) throw new VaultError('exists', `« ${parent} » est un fichier, pas un dossier.`);
  addParents(entries, parent, mtime);
  entries.set(parent, { kind: 'dir', path: parent, mtime });
}

/**
 * An unlocked vault that can be modified.
 *
 * New data and the new index are always written after everything the current version uses; the change
 * only takes effect when the small header slot is written. An interruption leaves the previous version intact.
 */
export class EditableVault extends Vault {
  declare protected readonly file: WritableFile;
  #busy = false;

  static async create(file: WritableFile, password: string, options: { compress: boolean }, kdf: Kdf): Promise<EditableVault> {
    const target = await newTarget(password, kdf);
    const index: Index = { compress: options.compress, entries: new Map() };
    const { slot, sealed } = await seal(target, index, 1, DATA_START);
    await file.replace(async (out) => {
      await out.append(headerPage(target.head, slot));
      await out.append(sealed);
    });
    return new EditableVault(file, { ...target, index, slot, recovered: false });
  }

  static override async open(file: WritableFile, password: string, kdf: Kdf): Promise<EditableVault> {
    return new EditableVault(file, await loadVault(file, password, kdf));
  }

  /** First byte after everything the current version needs. */
  get #end(): number {
    const { index, slot } = this.state;
    let end = slot.offset + slot.length;
    for (const e of index.entries.values()) {
      if (e.kind === 'file') end = Math.max(end, e.offset + storedSize(e));
    }
    return end;
  }

  /** Bytes still occupied by deleted files and old indexes. */
  get garbage(): number {
    return this.#end - DATA_START - this.state.slot.length - this.liveSize();
  }

  async #exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.#busy) throw new Error('another change is in progress');
    this.#busy = true;
    try {
      return await work();
    } finally {
      this.#busy = false;
    }
  }

  async #commit(index: Index, position: number): Promise<void> {
    const { slot, sealed } = await seal(this.state, index, this.state.slot.seq + 1, position);
    await this.file.write(position, sealed);
    await this.file.sync();
    await this.file.write(slotPosition(slot.seq), encodeSlot(slot));
    await this.file.sync();
    this.state = { ...this.state, index, slot, recovered: false };
    const end = position + sealed.length;
    if (this.file.size > end) await this.file.truncate(end);
  }

  #update(change: (entries: Map<string, Entry>) => void): Promise<void> {
    return this.#exclusive(async () => {
      const entries = new Map(this.state.index.entries);
      change(entries);
      await this.#commit({ ...this.state.index, entries }, this.#end);
    });
  }

  /** Adds a batch of files: all of them or, on failure or cancellation, none. Returns the paths actually used. */
  add(files: NewFile[], { signal, onProgress }: AddOptions = {}): Promise<string[]> {
    return this.#exclusive(async () => {
      const entries = new Map(this.state.index.entries);
      const start = this.#end;
      const added: string[] = [];
      let position = start;
      let total = 0;
      try {
        for (const file of files) {
          if (!isValidPath(file.path)) throw new VaultError('bad-name', `Nom inutilisable : « ${file.path} ».`);
          addParents(entries, file.path, file.mtime);
          const path = freePath(file.path, (p) => entries.has(p));
          const entry: FileEntry = { kind: 'file', path, mtime: file.mtime, size: 0, offset: position, key: random(32) };
          const key = await importFileKey(entry.key, 'encrypt');
          const chunks: number[] = [];
          let compress = this.compress;

          const store = async (data: Bytes, last: boolean) => {
            if (signal?.aborted) throw new VaultError('aborted', 'Opération annulée.');
            const small = compress ? await deflate(data) : null;
            if (chunks.length === 0) compress = small !== null && small.length < data.length * WORTH_COMPRESSING;
            const sealed = await sealChunk(key, chunks.length, last, compress && small ? small : data);
            await this.file.write(position, sealed);
            position += sealed.length;
            chunks.push(sealed.length);
            entry.size += data.length;
            total += data.length;
            onProgress?.(total, path);
          };

          // One block of look-ahead, to know which one is the last.
          let previous: Bytes | null = null;
          for await (const block of blocks(await file.open(), CHUNK)) {
            if (previous) await store(previous, false);
            previous = block;
          }
          await store(previous ?? new Uint8Array(0), true);

          if (compress) entry.chunks = chunks;
          entries.set(path, entry);
          added.push(path);
        }
        await this.#commit({ ...this.state.index, entries }, position);
      } catch (error) {
        if (this.state.index.entries !== entries) await this.file.truncate(start).catch(() => {});
        throw error;
      }
      return added;
    });
  }

  makeDir(path: string): Promise<void> {
    return this.#update((entries) => {
      if (entries.has(path)) throw new VaultError('exists', 'Ce nom existe déjà ici.');
      addParents(entries, path, Date.now());
      entries.set(path, { kind: 'dir', path, mtime: Date.now() });
    });
  }

  remove(paths: string[]): Promise<void> {
    return this.#update((entries) => {
      for (const key of [...entries.keys()]) {
        if (paths.some((p) => key === p || isInside(key, p))) entries.delete(key);
      }
    });
  }

  /** Renames or moves a file or a whole folder. */
  move(from: string, to: string): Promise<void> {
    if (from === to) return Promise.resolve();
    return this.#update((entries) => {
      if (!entries.has(from)) throw new VaultError('not-found', 'Élément introuvable dans le coffre.');
      if (entries.has(to)) throw new VaultError('exists', 'Ce nom existe déjà à cet endroit.');
      if (isInside(to, from)) throw new VaultError('bad-name', 'Un dossier ne peut pas être déplacé dans lui-même.');
      addParents(entries, to, Date.now());
      for (const [path, entry] of [...entries]) {
        if (path !== from && !isInside(path, from)) continue;
        const target = to + path.slice(from.length);
        entries.delete(path);
        entries.set(target, { ...entry, path: target });
      }
    });
  }

  /** Applies to the files added from now on. */
  setCompress(compress: boolean): Promise<void> {
    return this.#exclusive(() => this.#commit({ ...this.state.index, compress }, this.#end));
  }

  get shouldCompact(): boolean {
    return this.garbage > GARBAGE_MIN && this.garbage > this.liveSize() / 3;
  }

  /** Rewrites the container without the space left by deleted files. */
  compact(onProgress?: (done: number, total: number) => void): Promise<void> {
    return this.#exclusive(() => this.#rewrite(this.state, onProgress));
  }

  async changePassword(current: string, next: string, kdf: Kdf, onProgress?: (done: number, total: number) => void): Promise<void> {
    await this.#exclusive(async () => {
      await unlock(this.state.head, current, kdf);
      // A full rewrite, so that no index readable with the old password stays in the file.
      await this.#rewrite(await newTarget(next, kdf), onProgress);
    });
  }

  async #rewrite(target: Target, onProgress?: (done: number, total: number) => void): Promise<void> {
    const entries = new Map<string, Entry>(this.state.index.entries);
    const files = this.entries()
      .filter((e): e is FileEntry => e.kind === 'file')
      .sort((a, b) => a.offset - b.offset);

    const ranges: { start: number; end: number }[] = [];
    let position = DATA_START;
    for (const f of files) {
      const length = storedSize(f);
      const previous = ranges.at(-1);
      if (previous?.end === f.offset) previous.end += length;
      else ranges.push({ start: f.offset, end: f.offset + length });
      entries.set(f.path, { ...f, offset: position });
      position += length;
    }

    const index: Index = { ...this.state.index, entries };
    const { slot, sealed } = await seal(target, index, this.state.slot.seq + 1, position);
    const total = position - DATA_START;
    let done = 0;
    await this.file.replace(async (out) => {
      await out.append(headerPage(target.head, slot));
      for (const { start, end } of ranges) {
        for (let pos = start; pos < end; pos += COPY_STEP) {
          const stop = Math.min(pos + COPY_STEP, end);
          await out.copy(pos, stop);
          done += stop - pos;
          onProgress?.(done, total);
        }
      }
      await out.append(sealed);
    });
    const state: VaultState = { head: target.head, root: target.root, index, slot, recovered: false };
    this.state = state;
  }
}
