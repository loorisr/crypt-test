import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditableVault } from '../src/core/editor.ts';
import { BytesSource, type Bytes } from '../src/core/source.ts';
import { StoredFile, type FileOps } from '../src/core/storage.ts';
import { Vault } from '../src/core/vault.ts';
import { PASSWORD, fastKdf, fileOf, noise, snapshot } from './helpers.ts';

type Op = { kind: 'write'; position: number; bytes: Bytes } | { kind: 'truncate'; size: number } | { kind: 'sync' };

/** In-memory file that records what is sent to the disk. */
class Recorder implements FileOps {
  data: Bytes = new Uint8Array(0);
  log: Op[] = [];
  #next: Bytes[] = [];

  async read(start: number, end: number) {
    return this.data.slice(start, end);
  }
  async write(position: number, bytes: Bytes) {
    const op: Op = { kind: 'write', position, bytes: bytes.slice() };
    this.log.push(op);
    this.data = apply(this.data, op);
  }
  async truncate(size: number) {
    this.log.push({ kind: 'truncate', size });
    this.data = this.data.slice(0, size);
  }
  async sync() {
    this.log.push({ kind: 'sync' });
  }
  async replaceBegin() {
    this.#next = [];
  }
  async replaceAppend(bytes: Bytes) {
    this.#next.push(bytes.slice());
  }
  async replaceCopy(start: number, end: number) {
    this.#next.push(this.data.slice(start, end));
  }
  async replaceCommit() {
    this.data = new Uint8Array(Buffer.concat(this.#next));
  }
  async replaceAbort() {}
}

function apply(data: Bytes, op: Op): Bytes {
  if (op.kind === 'sync') return data;
  if (op.kind === 'truncate') return data.slice(0, op.size);
  const out = new Uint8Array(Math.max(data.length, op.position + op.bytes.length));
  out.set(data);
  out.set(op.bytes, op.position);
  return out;
}

test('a power cut at any moment leaves the old or the new version', async () => {
  const disk = new Recorder();
  const vault = await EditableVault.create(new StoredFile(disk, 0), PASSWORD, { compress: false }, fastKdf);
  await vault.add([fileOf('a', noise(3000)), fileOf('d/b', noise(3000))]);

  const steps: [string, () => Promise<unknown>][] = [
    ['add', () => vault.add([fileOf('c', noise(1024 * 1024 + 50)), fileOf('d/e', noise(200))])],
    ['remove', () => vault.remove(['d'])],
    ['move', () => vault.move('a', 'f/a')],
    ['add after remove', () => vault.add([fileOf('g', noise(4000))])],
  ];
  let cases = 0;
  for (const [name, step] of steps) {
    const before = { data: disk.data, files: await snapshot(vault) };
    disk.log = [];
    await step();
    const after = await snapshot(vault);
    assert.notDeepEqual(after, before.files);

    const seen = { old: 0, new: 0 };
    const check = async (data: Bytes, when: string) => {
      cases++;
      const opened = await Vault.open(new BytesSource(data), PASSWORD, fastKdf);
      const files = JSON.stringify([...(await snapshot(opened))]);
      if (files === JSON.stringify([...after])) seen.new++;
      else {
        assert.equal(files, JSON.stringify([...before.files]), `${name}, ${when}`);
        seen.old++;
      }
    };

    // What is before the last sync is on the disk. What follows may be there or not, in any order, or in part.
    for (let cut = 0; cut <= disk.log.length; cut++) {
      const lastSync = disk.log.slice(0, cut).findLastIndex((op) => op.kind === 'sync');
      const durable = disk.log.slice(0, lastSync + 1).reduce(apply, before.data);
      const pending = disk.log.slice(lastSync + 1, cut);
      await check(pending.reduce(apply, durable), `cut at ${cut}`);
      for (let i = 0; i < 6; i++) {
        const partial = pending
          .filter(() => Math.random() < 0.5)
          .map((op): Op => {
            if (op.kind !== 'write' || Math.random() < 0.5) return op;
            const keep = Math.floor(Math.random() * op.bytes.length);
            // Part of the bytes made it, the rest of the area is still what it was.
            return { ...op, bytes: op.bytes.slice(0, keep) };
          })
          .sort(() => Math.random() - 0.5);
        await check(partial.reduce(apply, durable), `partial cut at ${cut}`);
      }
    }
    assert.ok(seen.old > 0 && seen.new > 0, `${name}: ${JSON.stringify(seen)}`);
  }
  assert.ok(cases > 100);
});
