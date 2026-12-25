import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { EditableVault } from '../src/core/editor.ts';
import { cleanPath, freePath } from '../src/core/paths.ts';
import { StoredFile } from '../src/core/storage.ts';
import { DiskFile, ExportFile, list, newServer, safeName } from './disk.ts';
import { PASSWORD, fastKdf, fileOf, noise, reopen, snapshot, tempDir } from './helpers.ts';

test('exports stay in the chosen folder and never overwrite', async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, 'a.txt'), 'original');
  const names = ['a.txt', '../evil.txt', 'sub/../../evil2.txt', 'sub/con', 'C:/x?.txt'];
  for (const name of names) {
    const out = await ExportFile.createIn(join(dir, 'out'), name);
    await out.write(new TextEncoder().encode(name));
    await out.end(true);
  }
  assert.deepEqual((await readdir(dir)).sort(), ['a.txt', 'out']);
  assert.deepEqual((await readdir(join(dir, 'out'), { recursive: true })).sort(), [
    'C_', 'C_/x_.txt', '_', '_/evil.txt', 'a.txt', 'sub', 'sub/_', 'sub/_/_', 'sub/_/_/evil2.txt', 'sub/_con',
  ]);
  const twice = await ExportFile.createIn(join(dir, 'out'), 'a.txt');
  await twice.end(true);
  assert.equal(await readFile(join(dir, 'out', 'a.txt'), 'utf8'), 'a.txt');
  assert.ok((await readdir(join(dir, 'out'))).includes('a (2).txt'));
});

test('an abandoned export or replacement leaves nothing behind', async (t) => {
  const dir = await tempDir(t);
  const out = await ExportFile.create(join(dir, 'x'));
  await out.write(new Uint8Array(10));
  await out.end(false);
  const file = await DiskFile.create(join(dir, 'v.coffre'));
  await file.replaceBegin();
  await file.replaceAppend(new Uint8Array(10));
  await file.close();
  assert.deepEqual(await readdir(dir), []);
});

test('a folder is listed with its content, and what is left out is counted', async (t) => {
  const dir = join(await tempDir(t), 'Mes été');
  await mkdir(join(dir, 'sous', 'vide'), { recursive: true });
  await writeFile(join(dir, 'b.txt'), 'bonjour');
  await writeFile(join(dir, 'sous', 'a.bin'), noise(3_000_000));
  await writeFile(join(dir, 'zéro'), '');
  // Windows only lets administrators create links.
  const links = await Promise.all([symlink(dir, join(dir, 'sous', 'boucle')), symlink('nulle part', join(dir, 'cassé')), symlink(join(dir, 'b.txt'), join(dir, 'c.txt'))])
    .then(() => true, () => false);
  const { files, skipped } = await list(dir);
  assert.deepEqual(files.map((f) => f.name), ['b.txt', ...(links ? ['c.txt'] : []), 'sous/a.bin', 'zéro'].map((f) => `Mes été/${f}`));
  assert.equal(skipped, links ? 2 : 0);

  const big = files.find((f) => f.name.endsWith('a.bin'))!;
  const read = Buffer.concat([await big.read(0, 1_000_000), await big.read(1_000_000, big.size)]);
  assert.deepEqual(read, await readFile(join(dir, 'sous', 'a.bin')));
  assert.ok(Math.abs(big.modified - Date.now()) < 60_000);
  await writeFile(join(dir, 'b.txt'), 'changé entre-temps');
  await assert.rejects(files[0]!.read(0, files[0]!.size), /a été modifié/);
  await assert.rejects(big.read(5, 1), /étendue/);
  await assert.rejects(big.read(0, 1e12), /étendue/);
});

test('killing the application while it saves leaves a readable vault', async (t) => {
  const path = join(await tempDir(t), 'v.coffre');
  const file = await DiskFile.create(path);
  const vault = await EditableVault.create(new StoredFile(file, 0), PASSWORD, { compress: false }, fastKdf);
  const first = noise(300_000);
  await vault.add([fileOf('first', first)]);
  await file.close();
  const expected = (await snapshot(await reopen(t, path))).get('first');

  let interrupted = 0;
  for (let delay = 0; delay < 60; delay += 3) {
    const server = newServer();
    const { file: disk, size } = await DiskFile.open(path, server);
    const victim = await EditableVault.open(new StoredFile(disk, size), PASSWORD, fastKdf);
    const name = `f${delay}`;
    setTimeout(() => server.kill(), delay);
    const work = delay % 2 ? victim.compact() : victim.add([fileOf(name, noise(2_000_000))]).then(() => victim.remove([name]));
    await work.catch(() => interrupted++);
    server.kill();
    const files = await snapshot(await reopen(t, path));
    assert.equal(files.get('first'), expected, `killed after ${delay} ms`);
  }
  assert.ok(interrupted > 0);
});

test('names', async () => {
  const names = { 'nul.txt': '_nul.txt', COM1: '_COM1', 'com10.txt': 'com10.txt', 'console.log': 'console.log', 'fin. .': 'fin', '..': '_', '': '_', 'été ?.txt': 'été _.txt', '.env': '.env' };
  for (const [name, safe] of Object.entries(names)) assert.equal(await safeName(name), safe);
  assert.equal(cleanPath('/../a/./b\\c'), 'a/b/c');
  assert.equal(cleanPath('../..'), null);
  const taken = new Set(['d/a.txt', 'd/a (2).txt', '.env']);
  assert.equal(freePath('d/a.txt', (p) => taken.has(p)), 'd/a (3).txt');
  assert.equal(freePath('.env', (p) => taken.has(p)), '.env (2)');
});
