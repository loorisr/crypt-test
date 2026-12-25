import { inflate } from './compress.ts';
import { CHUNK, TAG, commitment, importFileKey, importRoot, indexKey, openChunk, openIndex } from './crypto.ts';
import { VaultError, damaged } from './errors.ts';
import {
  DATA_START, HEAD_SIZE, SLOT_SIZE, chunkCount, decodeHead, decodeIndex, decodeSlot, encodeHead, encodeSlot,
  slotPosition, storedSize, type Entry, type FileEntry, type Head, type Index, type Slot,
} from './format.ts';
import type { Kdf } from './kdf.ts';
import { nameOf, parentOf } from './paths.ts';
import type { Bytes, Source } from './source.ts';

export interface VaultState {
  head: Head;
  root: CryptoKey;
  index: Index;
  slot: Slot;
  /** The latest version could not be read, the previous one was opened. */
  recovered: boolean;
}

export const sameBytes = (a: Bytes, b: Bytes) => a.length === b.length && a.every((x, i) => x === b[i]);

export async function unlock(head: Head, password: string, kdf: Kdf): Promise<CryptoKey> {
  const root = await importRoot(await kdf(password, head.kdf));
  if (!sameBytes(await commitment(root), head.commitment)) {
    throw new VaultError('wrong-password', 'Mot de passe incorrect.');
  }
  return root;
}

export async function loadVault(file: Source, password: string, kdf: Kdf): Promise<VaultState> {
  const page = await file.read(0, Math.min(DATA_START, file.size));
  const head = decodeHead(page);
  if (page.length < DATA_START) throw damaged('fichier incomplet');
  const root = await unlock(head, password, kdf);

  const slots = [0, 1].map((i) => decodeSlot(page.slice(slotPosition(i), slotPosition(i) + SLOT_SIZE), file.size));
  let recovered = slots.includes('invalid');
  const candidates = slots
    .filter((s): s is Slot => s !== null && s !== 'invalid')
    .sort((a, b) => b.seq - a.seq);

  for (const slot of candidates) {
    const sealed = await file.read(slot.offset, slot.offset + slot.length);
    let plain: Bytes;
    try {
      plain = await openIndex(await indexKey(root, slot.salt), indexAad(head, slot), sealed);
    } catch {
      recovered = true;
      continue;
    }
    return { head, root, slot, recovered, index: decodeIndex(plain, file.size) };
  }
  throw damaged('sommaire');
}

/** Binds the index to the header it was written with. */
export function indexAad(head: Head, slot: Slot): Bytes {
  const aad = new Uint8Array(HEAD_SIZE + SLOT_SIZE);
  aad.set(encodeHead(head));
  aad.set(encodeSlot(slot), HEAD_SIZE);
  return aad;
}

const CACHED_CHUNKS = 4;

/** Random access to one file of the vault. Only the chunks that are read get decrypted. */
class VaultFileSource implements Source {
  readonly size: number;
  readonly #file: Source;
  readonly #entry: FileEntry;
  readonly #key: Promise<CryptoKey>;
  readonly #offsets: number[];
  readonly #cache = new Map<number, Promise<Bytes>>();

  constructor(file: Source, entry: FileEntry) {
    this.size = entry.size;
    this.#file = file;
    this.#entry = entry;
    this.#key = importFileKey(entry.key, 'decrypt');
    const count = chunkCount(entry.size);
    this.#offsets = [entry.offset];
    for (let i = 0; i < count; i++) {
      this.#offsets.push(this.#offsets[i]! + (entry.chunks?.[i] ?? this.#plainSize(i) + TAG));
    }
  }

  #plainSize = (i: number) => Math.min(CHUNK, this.size - i * CHUNK);

  async #load(i: number): Promise<Bytes> {
    const sealed = await this.#file.read(this.#offsets[i]!, this.#offsets[i + 1]!);
    const last = i === this.#offsets.length - 2;
    const data = await openChunk(await this.#key, i, last, sealed);
    const expected = this.#plainSize(i);
    // A compressed chunk is always strictly smaller than the data, so the length tells them apart.
    if (data.length === expected) return data;
    if (!this.#entry.chunks || data.length > expected) throw damaged(nameOf(this.#entry.path));
    return inflate(data, expected);
  }

  #chunk(i: number): Promise<Bytes> {
    const hit = this.#cache.get(i);
    this.#cache.delete(i);
    const chunk = hit ?? this.#load(i);
    this.#cache.set(i, chunk);
    if (!hit) chunk.catch(() => this.#cache.delete(i));
    if (this.#cache.size > CACHED_CHUNKS) this.#cache.delete(this.#cache.keys().next().value!);
    return chunk;
  }

  async read(start: number, end: number): Promise<Bytes> {
    if (start < 0 || end > this.size || start > end) throw new RangeError('read out of bounds');
    if (this.size === 0) return (await this.#chunk(0)).slice();
    const out = new Uint8Array(end - start);
    for (let pos = start; pos < end; ) {
      const i = Math.floor(pos / CHUNK);
      const from = pos - i * CHUNK;
      const part = (await this.#chunk(i)).subarray(from, from + end - pos);
      out.set(part, pos - start);
      pos += part.length;
    }
    return out;
  }
}

/** An unlocked vault, read-only. */
export class Vault {
  protected readonly file: Source;
  protected state: VaultState;

  constructor(file: Source, state: VaultState) {
    this.file = file;
    this.state = state;
  }

  static async open(file: Source, password: string, kdf: Kdf): Promise<Vault> {
    return new Vault(file, await loadVault(file, password, kdf));
  }

  get compress(): boolean {
    return this.state.index.compress;
  }

  get recovered(): boolean {
    return this.state.recovered;
  }

  get(path: string): Entry | undefined {
    return this.state.index.entries.get(path);
  }

  entries(): Entry[] {
    return [...this.state.index.entries.values()];
  }

  list(dir: string): Entry[] {
    return this.entries().filter((e) => parentOf(e.path) === dir);
  }

  source(path: string): Source {
    const entry = this.get(path);
    if (entry?.kind !== 'file') throw new VaultError('not-found', 'Fichier introuvable dans le coffre.');
    return new VaultFileSource(this.file, entry);
  }

  /** Forgets the keys. The object cannot be used afterwards. */
  close(): void {
    for (const e of this.entries()) if (e.kind === 'file') e.key.fill(0);
    this.state = { ...this.state, index: { ...this.state.index, entries: new Map() } };
  }

  /** Bytes of the container used by current files. */
  protected liveSize(): number {
    return this.entries().reduce((sum, e) => sum + (e.kind === 'file' ? storedSize(e) : 0), 0);
  }
}
