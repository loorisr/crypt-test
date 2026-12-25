import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { BlobFile } from '../src/core/blobfile.ts';
import { EditableVault } from '../src/core/editor.ts';
import { BlobSource } from '../src/core/source.ts';
import { Vault } from '../src/core/vault.ts';
import { PASSWORD, fastKdf, fileOf, noise, prose, reopen, sha, snapshot, tempDir } from './helpers.ts';

const files = () => [
  fileOf('Photos/plage.jpg', noise(20_000_000)), // several pieces
  fileOf('note.txt', prose(3_000_000)),
  fileOf('vide.txt', new Uint8Array(0)),
  fileOf('note.txt', prose(10)), // phones give the same name to several pictures
];

test('a vault made in the browser is read there, then changed by the application', async (t) => {
  const target = new BlobFile();
  const vault = await EditableVault.create(target, PASSWORD, { compress: true }, fastKdf);
  const given = files();
  const added = await vault.add(given);
  assert.deepEqual(added, ['Photos/plage.jpg', 'note.txt', 'vide.txt', 'note (2).txt']);

  const blob = target.blob();
  assert.equal(blob.size, target.size);
  const read = await Vault.open(new BlobSource(blob), PASSWORD, fastKdf);
  assert.equal(read.recovered, false);
  const content = await snapshot(read);
  for (const [i, path] of added.entries()) {
    assert.equal(content.get(path), sha(new Uint8Array(await new Response(await given[i]!.open()).arrayBuffer())));
  }

  const path = join(await tempDir(t), 'web.coffre');
  await writeFile(path, new Uint8Array(await blob.arrayBuffer()));
  const onDisk = await reopen(t, path);
  await onDisk.add([fileOf('ajout.txt', prose(1000))]);
  assert.equal((await snapshot(await reopen(t, path))).size, content.size + 1);
});

test('a failed addition in the browser leaves the vault as it was', async () => {
  const target = new BlobFile();
  const vault = await EditableVault.create(target, PASSWORD, { compress: false }, fastKdf);
  await vault.add([fileOf('a.txt', prose(100))]);
  const { size } = target;
  const broken = { path: 'b.bin', mtime: 0, open: () => { throw new Error('unreadable'); } };
  await assert.rejects(vault.add([fileOf('c.bin', noise(9_000_000)), broken]), /unreadable/);
  assert.equal(target.size, size);
  await vault.compact();
  const read = await Vault.open(new BlobSource(target.blob()), PASSWORD, fastKdf);
  assert.deepEqual([...(await snapshot(read)).keys()], ['a.txt']);
});
