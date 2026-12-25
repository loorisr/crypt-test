import { createHash, randomFillSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { DiskFile } from '../desktop/files.ts';
import { EditableVault, type NewFile } from '../src/core/editor.ts';
import type { Kdf } from '../src/core/kdf.ts';
import { readAll, type Bytes } from '../src/core/source.ts';
import { StoredFile } from '../src/core/storage.ts';
import type { Vault } from '../src/core/vault.ts';

/** Instant stand-in for Argon2id, which has its own test. */
export const fastKdf: Kdf = async (password, { salt }) =>
  new Uint8Array(createHash('sha256').update(salt).update(password).digest());

export const PASSWORD = 'correct horse battery staple';

export function noise(size: number): Bytes {
  const out = new Uint8Array(size);
  for (let pos = 0; pos < size; pos += 65536) randomFillSync(out, pos, Math.min(65536, size - pos));
  return out;
}

export const prose = (size: number): Bytes => {
  const line = new TextEncoder().encode('Le coffre garde les fichiers à l’abri des regards indiscrets. ');
  return Uint8Array.from({ length: size }, (_, i) => line[(i + (i >> 12)) % line.length]!);
};

export const fileOf = (path: string, data: Bytes): NewFile => ({
  path,
  mtime: 1_700_000_000_000,
  // Awkward piece sizes, like real streams.
  open: () => new Blob([data]).stream(),
});

export async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'coffre-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function newVault(t: TestContext, options = { compress: false }) {
  const path = join(await tempDir(t), 'test.coffre');
  const disk = DiskFile.create(path);
  t.after(() => disk.close());
  const vault = await EditableVault.create(new StoredFile(disk, 0), PASSWORD, options, fastKdf);
  return { path, vault };
}

export async function reopen(t: TestContext, path: string, password = PASSWORD) {
  const { file, size } = await DiskFile.open(path);
  t.after(() => file.close());
  return EditableVault.open(new StoredFile(file, size), password, fastKdf);
}

export async function snapshot(vault: Vault): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const e of vault.entries()) {
    out.set(e.path, e.kind === 'dir' ? 'dir' : sha(await readAll(vault.source(e.path))));
  }
  return new Map([...out].sort());
}

export const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
