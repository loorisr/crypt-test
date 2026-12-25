import { CHUNK, TAG } from './crypto.ts';
import { VaultError, damaged } from './errors.ts';
import { kdfAcceptable, type KdfParams } from './kdf.ts';
import { isValidPath, parentOf } from './paths.ts';
import type { Bytes } from './source.ts';

// On-disk layout, documented in docs/FORMAT.md. Any change here needs a new version number.

export const HEAD_SIZE = 84;
export const SLOT_SIZE = 56;
export const DATA_START = 4096;
export const slotPosition = (seq: number) => 512 * (1 + (seq % 2));

const MAX_INDEX = 256 * 1024 * 1024;
const MAGIC = 'COFFRE';
const VERSION = '01';
const KDF_ARGON2ID = 1;

export interface Head {
  kdf: KdfParams;
  commitment: Bytes;
}

export interface Slot {
  seq: number;
  offset: number;
  length: number;
  salt: Bytes;
}

export interface DirEntry {
  kind: 'dir';
  path: string;
  mtime: number;
}

export interface FileEntry {
  kind: 'file';
  path: string;
  mtime: number;
  size: number;
  offset: number;
  key: Bytes;
  /** Stored length of each chunk; only present when the file is compressed. */
  chunks?: number[];
}

export type Entry = DirEntry | FileEntry;

export interface Index {
  compress: boolean;
  entries: Map<string, Entry>;
}

const view = (b: Bytes) => new DataView(b.buffer, b.byteOffset, b.byteLength);

export function encodeHead(head: Head): Bytes {
  const out = new Uint8Array(HEAD_SIZE);
  const v = view(out);
  out.set(new TextEncoder().encode(MAGIC + VERSION), 0);
  out[8] = KDF_ARGON2ID;
  out[9] = head.kdf.parallelism;
  v.setUint32(12, head.kdf.iterations, true);
  v.setUint32(16, head.kdf.memoryKiB, true);
  out.set(head.kdf.salt, 20);
  out.set(head.commitment, 52);
  return out;
}

export function decodeHead(bytes: Bytes): Head {
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (bytes.length < HEAD_SIZE || !magic.startsWith(MAGIC)) {
    throw new VaultError('not-a-vault', 'Ce fichier n’est pas un coffre.');
  }
  const v = view(bytes);
  if (magic !== MAGIC + VERSION || bytes[8] !== KDF_ARGON2ID) {
    throw new VaultError('unsupported', 'Ce coffre vient d’une version plus récente de l’application.');
  }
  const kdf = {
    parallelism: bytes[9]!,
    iterations: v.getUint32(12, true),
    memoryKiB: v.getUint32(16, true),
    salt: bytes.slice(20, 52),
  };
  if (!kdfAcceptable(kdf)) throw damaged('en-tête');
  return { kdf, commitment: bytes.slice(52, 84) };
}

export function encodeSlot(slot: Slot): Bytes {
  const out = new Uint8Array(SLOT_SIZE);
  const v = view(out);
  v.setBigUint64(0, BigInt(slot.seq), true);
  v.setBigUint64(8, BigInt(slot.offset), true);
  v.setUint32(16, slot.length, true);
  out.set(slot.salt, 24);
  return out;
}

/** Returns null for a slot that was never written, 'invalid' for one that cannot be right. */
export function decodeSlot(bytes: Bytes, fileSize: number): Slot | null | 'invalid' {
  if (bytes.every((b) => b === 0)) return null;
  const v = view(bytes);
  const seq = Number(v.getBigUint64(0, true));
  const offset = Number(v.getBigUint64(8, true));
  const length = v.getUint32(16, true);
  const ok =
    Number.isSafeInteger(seq) && Number.isSafeInteger(offset) &&
    offset >= DATA_START && length > TAG && length <= MAX_INDEX && offset + length <= fileSize;
  return ok ? { seq, offset, length, salt: bytes.slice(24, 56) } : 'invalid';
}

export const chunkCount = (size: number) => Math.max(1, Math.ceil(size / CHUNK));

export const storedSize = (f: FileEntry) =>
  f.chunks ? f.chunks.reduce((a, b) => a + b, 0) : f.size + TAG * chunkCount(f.size);

const toBase64 = (b: Bytes) => btoa(String.fromCharCode(...b));
const fromBase64 = (s: string): Bytes => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const PAD = 4096;

export function encodeIndex(index: Index): Bytes {
  const entries = [...index.entries.values()].map((e) =>
    e.kind === 'dir'
      ? { path: e.path, mtime: e.mtime }
      : { path: e.path, mtime: e.mtime, size: e.size, offset: e.offset, key: toBase64(e.key), chunks: e.chunks },
  );
  const json = new TextEncoder().encode(JSON.stringify({ version: 1, compress: index.compress, entries }));
  // Trailing spaces hide the exact length of the file names.
  const out = new Uint8Array(Math.ceil((json.length + 1) / PAD) * PAD).fill(0x20);
  out.set(json);
  return out;
}

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/** Strict on purpose: everything else in the application relies on these invariants. */
export function decodeIndex(bytes: Bytes, fileSize: number): Index {
  const bad = damaged('sommaire');
  let raw: any;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw bad;
  }
  if (raw?.version !== 1) throw new VaultError('unsupported', 'Ce coffre vient d’une version plus récente de l’application.');
  if (typeof raw.compress !== 'boolean' || !Array.isArray(raw.entries)) throw bad;

  const entries = new Map<string, Entry>();
  for (const e of raw.entries) {
    if (typeof e?.path !== 'string' || !isValidPath(e.path) || entries.has(e.path) || !Number.isFinite(e.mtime)) throw bad;
    if (e.size === undefined) {
      entries.set(e.path, { kind: 'dir', path: e.path, mtime: e.mtime });
      continue;
    }
    if (!isCount(e.size) || !isCount(e.offset) || typeof e.key !== 'string') throw bad;
    const file: FileEntry = {
      kind: 'file', path: e.path, mtime: e.mtime, size: e.size, offset: e.offset, key: fromBase64(e.key),
    };
    if (e.chunks !== undefined) {
      if (!Array.isArray(e.chunks) || e.chunks.length !== chunkCount(e.size)) throw bad;
      if (!e.chunks.every((n: unknown) => isCount(n) && n >= TAG && n <= CHUNK + TAG)) throw bad;
      file.chunks = e.chunks;
    }
    if (file.key.length !== 32 || file.offset < DATA_START || file.offset + storedSize(file) > fileSize) throw bad;
    entries.set(file.path, file);
  }
  for (const path of entries.keys()) {
    const parent = parentOf(path);
    if (parent && entries.get(parent)?.kind !== 'dir') throw bad;
  }
  return { compress: raw.compress, entries };
}
