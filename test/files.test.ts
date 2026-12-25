import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { DiskFile, ExportFile, safeName } from '../desktop/files.ts';
import { cleanPath, freePath } from '../src/core/paths.ts';
import { tempDir } from './helpers.ts';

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
  const file = DiskFile.create(join(dir, 'v.coffre'));
  await file.replaceBegin();
  await file.replaceAppend(new Uint8Array(10));
  await file.close();
  assert.deepEqual(await readdir(dir), []);
});

test('names', () => {
  assert.equal(safeName('nul.txt'), '_nul.txt');
  assert.equal(safeName('fin. .'), 'fin');
  assert.equal(safeName('..'), '_');
  assert.equal(cleanPath('/../a/./b\\c'), 'a/b/c');
  assert.equal(cleanPath('../..'), null);
  const taken = new Set(['d/a.txt', 'd/a (2).txt', '.env']);
  assert.equal(freePath('d/a.txt', (p) => taken.has(p)), 'd/a (3).txt');
  assert.equal(freePath('.env', (p) => taken.has(p)), '.env (2)');
});
