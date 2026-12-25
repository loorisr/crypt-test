import { cleanPath, freePath, parentOf } from '../core/paths.ts';
import { type Bytes, type Source } from '../core/source.ts';
import { VaultError } from '../core/errors.ts';

export interface Item {
  kind: 'dir' | 'file';
  path: string;
  mtime: number;
  size?: number;
}

/** A foreign archive (ZIP, 7z…), read-only and entirely handled in memory. */
export interface Archive {
  items: Item[];
  stream(path: string): Promise<ReadableStream<Uint8Array>>;
  close(): void;
}

/** Asks the user for the password of an archive. `retry` is true when the previous one was wrong. */
export type AskPassword = (retry: boolean) => Promise<string>;

/** Largest archive member (or 7z archive stored in a vault) we accept to hold in memory. */
export const MEMORY_LIMIT = 1024 * 1024 * 1024;

export const tooBig = () =>
  new VaultError('unsupported', 'Trop volumineux pour être ouvert en mémoire (1 Go maximum).');

const EXTENSIONS = /\.(zip|7z|rar|tar|tgz|tbz2?|txz|tar\.\w+|gz|bz2|xz|cab|iso)$/i;
export const looksLikeArchive = (name: string) => EXTENSIONS.test(name);

export interface RawItem extends Item {
  /** Name inside the archive, to be used to read it. */
  raw: string;
}

/** Cleans untrusted names, adds the missing folders and makes every path unique. */
export function normalizeItems(raw: RawItem[]): Map<string, RawItem> {
  const out = new Map<string, RawItem>();
  const addDir = (path: string, mtime: number): string => {
    if (!path) return '';
    const parent = addDir(parentOf(path), mtime);
    const wanted = parent + path.slice(parentOf(path).length);
    if (out.get(wanted)?.kind === 'dir') return wanted;
    const free = freePath(wanted, (p) => out.has(p));
    out.set(free, { kind: 'dir', path: free, mtime, raw: '' });
    return free;
  };
  // Folders first, so that a file with the same name gets the "(2)".
  for (const item of raw) if (item.kind === 'dir') addDir(cleanPath(item.path) ?? '', item.mtime);
  for (const item of raw) if (item.kind === 'file') addDir(parentOf(cleanPath(item.path) ?? ''), item.mtime);
  for (const item of raw) {
    const path = item.kind === 'file' ? cleanPath(item.path) : null;
    if (!path) continue;
    const free = freePath(path, (p) => out.has(p));
    out.set(free, { ...item, path: free });
  }
  return out;
}

export async function openArchive(name: string, source: Source, ask: AskPassword): Promise<Archive> {
  const head = await source.read(0, Math.min(4, source.size));
  const isZip = head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5);
  return isZip
    ? (await import('./zip.ts')).openZip(source, ask)
    : (await import('./sevenzip.ts')).openSevenZip(name, source, ask);
}

/** Reads a stream in memory, refusing anything above the limit (including lying headers and "bombs"). */
export async function collect(stream: ReadableStream<Uint8Array>, limit = MEMORY_LIMIT): Promise<Bytes> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}
