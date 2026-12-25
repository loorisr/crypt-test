import { mkdir, open, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FileOps } from '../src/core/storage.ts';
import type { Bytes } from '../src/core/source.ts';

const COPY_BUFFER = 4 * 1024 * 1024;

async function readFully(handle: FileHandle, buffer: Bytes, position: number): Promise<void> {
  for (let done = 0; done < buffer.length; ) {
    const { bytesRead } = await handle.read(buffer, done, buffer.length - done, position + done);
    if (bytesRead === 0) throw new Error('Lecture impossible : le fichier est plus court que prévu.');
    done += bytesRead;
  }
}

async function writeFully(handle: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  for (let done = 0; done < bytes.length; ) {
    done += (await handle.write(bytes, done, bytes.length - done, position + done)).bytesWritten;
  }
}

/** Makes a rename durable. Windows has no equivalent and does not need it. */
async function syncDir(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const dir = await open(path, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

const HEADER = 4096;

/**
 * Changes whenever another program saves the vault or replaces the file. The date is left out on purpose:
 * Windows updates it late, while the file is still open.
 */
async function fingerprint(path: string, handle: FileHandle): Promise<string> {
  const { ino, size } = await stat(path, { bigint: true });
  const header = Buffer.alloc(HEADER);
  await handle.read(header, 0, HEADER, 0);
  return `${ino}:${size}:${header.toString('base64')}`;
}

/** A container on the disk. Only ever sees encrypted data. */
export class DiskFile implements FileOps {
  readonly path: string;
  #handle: FileHandle | null = null;
  #replacement: { handle: FileHandle; size: number } | null = null;
  #known = '';

  private constructor(path: string) {
    this.path = path;
  }

  static async open(path: string): Promise<{ file: DiskFile; size: number }> {
    const file = new DiskFile(path);
    await file.#reopen();
    return { file, size: (await file.#handle!.stat()).size };
  }

  /** Nothing is written before the first replaceCommit(), even when `path` already exists. */
  static create(path: string): DiskFile {
    return new DiskFile(path);
  }

  get #tmp(): string {
    return `${this.path}.tmp`;
  }

  async #reopen(): Promise<void> {
    // A vault on a read-only medium can still be read.
    this.#handle = await open(this.path, 'r+').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EACCES' || error.code === 'EROFS' || error.code === 'EPERM') return open(this.path, 'r');
      throw error;
    });
    this.#known = await fingerprint(this.path, this.#handle);
  }

  get #current(): FileHandle {
    if (!this.#handle) throw new Error('Le coffre est fermé.');
    return this.#handle;
  }

  /** Refuses to write over a change made by another program (cloud sync, second computer…). */
  async #checkUnchanged(): Promise<void> {
    if ((await fingerprint(this.path, this.#current).catch(() => '')) !== this.#known) {
      throw new Error('Le fichier du coffre a été modifié ou déplacé par un autre programme. Verrouille puis rouvre le coffre.');
    }
  }

  async read(start: number, end: number): Promise<Bytes> {
    const bytes = new Uint8Array(end - start);
    await readFully(this.#current, bytes, start);
    return bytes;
  }

  async write(position: number, bytes: Uint8Array): Promise<void> {
    await this.#checkUnchanged();
    await writeFully(this.#current, bytes, position);
    this.#known = await fingerprint(this.path, this.#current);
  }

  async truncate(size: number): Promise<void> {
    await this.#checkUnchanged();
    await this.#current.truncate(size);
    this.#known = await fingerprint(this.path, this.#current);
  }

  async sync(): Promise<void> {
    await this.#current.sync();
  }

  async replaceBegin(): Promise<void> {
    if (this.#handle) await this.#checkUnchanged();
    this.#replacement = { handle: await open(this.#tmp, 'w'), size: 0 };
  }

  async replaceAppend(bytes: Uint8Array): Promise<void> {
    const out = this.#replacement!;
    await writeFully(out.handle, bytes, out.size);
    out.size += bytes.length;
  }

  async replaceCopy(start: number, end: number): Promise<void> {
    const buffer = new Uint8Array(Math.min(COPY_BUFFER, end - start));
    for (let pos = start; pos < end; ) {
      const part = buffer.subarray(0, Math.min(buffer.length, end - pos));
      await readFully(this.#current, part, pos);
      await this.replaceAppend(part);
      pos += part.length;
    }
  }

  async replaceCommit(): Promise<void> {
    const out = this.#replacement!;
    await out.handle.sync();
    await out.handle.close();
    if (this.#handle) {
      await this.#checkUnchanged();
      await this.#handle.close(); // Windows refuses to replace an open file
      this.#handle = null;
    }
    try {
      await this.#swap();
    } finally {
      await this.#reopen();
    }
    this.#replacement = null;
    await syncDir(dirname(this.path));
  }

  /** An antivirus or an indexer can briefly hold the file on Windows. */
  async #swap(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await rename(this.#tmp, this.path);
      } catch (error) {
        if (process.platform !== 'win32' || attempt === 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
  }

  async replaceAbort(): Promise<void> {
    if (!this.#replacement) return;
    await this.#replacement.handle.close().catch(() => {});
    this.#replacement = null;
    await rm(this.#tmp, { force: true });
  }

  async close(): Promise<void> {
    await this.replaceAbort();
    await this.#handle?.close();
    this.#handle = null;
  }
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** File name accepted by Windows and Linux. */
export function safeName(name: string): string {
  const clean = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
  if (!clean || clean === '.' || clean === '..') return '_';
  return RESERVED.test(clean) ? `_${clean}` : clean;
}

/** A file being exported, in clear, at the user's request. */
export class ExportFile {
  readonly #path: string;
  readonly #handle: FileHandle;
  #size = 0;

  private constructor(path: string, handle: FileHandle) {
    this.#path = path;
    this.#handle = handle;
  }

  static async create(path: string): Promise<ExportFile> {
    return new ExportFile(path, await open(path, 'w'));
  }

  /** Creates `relative` (a vault path) under `dir`, without ever leaving it or overwriting anything. */
  static async createIn(dir: string, relative: string): Promise<ExportFile> {
    const parts = relative.split('/').map(safeName);
    const name = parts.pop()!;
    const parent = join(dir, ...parts);
    await mkdir(parent, { recursive: true });
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let i = 1; ; i++) {
      const path = join(parent, i === 1 ? name : `${stem} (${i})${ext}`);
      try {
        return new ExportFile(path, await open(path, 'wx'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  async write(bytes: Uint8Array): Promise<void> {
    await writeFully(this.#handle, bytes, this.#size);
    this.#size += bytes.length;
  }

  /** `complete: false` removes the partial file. */
  async end(complete: boolean): Promise<void> {
    await this.#handle.close();
    if (!complete) await rm(this.#path, { force: true });
  }
}
