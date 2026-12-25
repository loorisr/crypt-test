import assert from 'node:assert/strict';
import { appendFile, copyFile, readFile, rename, stat } from 'node:fs/promises';
import { test } from 'node:test';
import { CHUNK } from '../src/core/crypto.ts';
import { DATA_START, decodeIndex, encodeHead, encodeIndex, type Entry } from '../src/core/format.ts';
import { deriveRoot } from '../src/core/kdf.ts';
import { BytesSource, readAll } from '../src/core/source.ts';
import { Vault } from '../src/core/vault.ts';
import { PASSWORD, fastKdf, fileOf, newVault, noise, prose, reopen, sha, snapshot } from './helpers.ts';

const SIZES = [0, 1, 1000, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK, 3 * CHUNK + 12345];

for (const compress of [false, true]) {
  test(`files of all sizes survive a round trip (compression ${compress ? 'on' : 'off'})`, async (t) => {
    const { path, vault } = await newVault(t, { compress });
    const data = new Map(
      SIZES.flatMap((n) => [[`bruit/${n}.bin`, noise(n)] as const, [`texte/${n}.txt`, prose(n)] as const]),
    );
    await vault.add([...data].map(([p, d]) => fileOf(p, d)));

    const again = await reopen(t, path);
    assert.equal(again.recovered, false);
    assert.equal(again.compress, compress);
    assert.deepEqual(again.list('').map((e) => e.path).sort(), ['bruit', 'texte']);
    for (const [p, d] of data) {
      const source = again.source(p);
      assert.equal(source.size, d.length);
      assert.equal(sha(await readAll(source)), sha(d), p);
      for (let i = 0; i < 20 && d.length; i++) {
        const a = Math.floor(Math.random() * d.length);
        const b = a + Math.floor(Math.random() * (d.length - a + 1));
        assert.equal(sha(await source.read(a, b)), sha(d.subarray(a, b)), `${p} ${a}-${b}`);
      }
    }
  });
}

test('compression shrinks text, leaves incompressible data alone', async (t) => {
  const { path, vault } = await newVault(t, { compress: true });
  await vault.add([fileOf('a.txt', prose(4 * CHUNK))]);
  assert.ok((await stat(path)).size < CHUNK);
  await vault.add([fileOf('b.bin', noise(4 * CHUNK))]);
  const b = vault.get('b.bin');
  assert.ok(b?.kind === 'file' && b.chunks === undefined);
});

test('data that turns incompressible halfway is still read back', async (t) => {
  const { vault } = await newVault(t, { compress: true });
  const data = new Uint8Array([...prose(CHUNK), ...noise(CHUNK), ...prose(CHUNK)]);
  await vault.add([fileOf('mixte', data)]);
  assert.equal(sha(await readAll(vault.source('mixte'))), sha(data));
});

test('neither names nor contents appear in the container', async (t) => {
  const { path, vault } = await newVault(t);
  await vault.add([fileOf('Dossier-Secret/NOM-TRES-RECONNAISSABLE.txt', prose(50_000))]);
  const raw = await readFile(path);
  for (const needle of ['Dossier-Secret', 'RECONNAISSABLE', 'regards indiscrets', PASSWORD]) {
    assert.equal(raw.includes(needle), false, needle);
  }
});

test('wrong password and foreign files are reported as such', async (t) => {
  const { path } = await newVault(t);
  await assert.rejects(reopen(t, path, 'autre'), { code: 'wrong-password' });
  await assert.rejects(Vault.open(new BytesSource(noise(5000)), 'x', fastKdf), { code: 'not-a-vault' });
  await assert.rejects(Vault.open(new BytesSource(new Uint8Array(0)), 'x', fastKdf), { code: 'not-a-vault' });
});

test('any modified byte is detected', async (t) => {
  const { path, vault } = await newVault(t);
  await vault.add([fileOf('a', noise(3000)), fileOf('b', prose(3000))]);
  const expected = await snapshot(vault);
  const raw = new Uint8Array(await readFile(path));

  let silent = 0;
  const positions = new Set<number>();
  for (let i = 0; i < 84; i++) positions.add(i); // head
  for (const slot of [512, 1024]) for (let i = 0; i < 56; i++) positions.add(slot + i);
  for (let i = DATA_START; i < raw.length; i += 37) positions.add(i);
  for (const i of positions) {
    const bent = raw.slice();
    bent[i]! ^= 0x10;
    try {
      const v = await Vault.open(new BytesSource(bent), PASSWORD, fastKdf);
      const got = await snapshot(v);
      // Fine: a valid version (the previous one or, if only its slot was hit, the current one) announced
      // as recovered, or the current one when the area was not in use.
      if (v.recovered) assert.ok(got.size === 0 || (i >= 1024 && i < 1024 + 56), `byte ${i}`);
      else {
        assert.deepEqual(got, expected);
        silent++;
      }
    } catch (error) {
      assert.match((error as Error).name, /VaultError/, `byte ${i}: ${error}`);
    }
  }
  assert.ok(silent < positions.size / 2, `${silent}/${positions.size} changes without effect`);
});

test('a truncated container never yields wrong data', async (t) => {
  const { path, vault } = await newVault(t);
  await vault.add([fileOf('a', noise(5000))]);
  await vault.add([fileOf('b', noise(5000))]);
  const expected = await snapshot(vault);
  const raw = new Uint8Array(await readFile(path));
  for (let size = 0; size < raw.length; size += 101) {
    try {
      const v = await Vault.open(new BytesSource(raw.slice(0, size)), PASSWORD, fastKdf);
      assert.equal(v.recovered, true);
      for (const [p, h] of await snapshot(v)) assert.equal(h, expected.get(p));
    } catch (error) {
      assert.match((error as Error).name, /VaultError/, `${size}: ${error}`);
    }
  }
});

test('folders: create, move, rename, delete', async (t) => {
  const { path, vault } = await newVault(t);
  const a = noise(100);
  await vault.add([fileOf('x/y/a.txt', a), fileOf('x/b.txt', a), fileOf('xylophone.txt', a)]);
  await vault.makeDir('vide');
  await vault.move('x', 'vide/z');
  assert.deepEqual([...(await snapshot(vault)).keys()], ['vide', 'vide/z', 'vide/z/b.txt', 'vide/z/y', 'vide/z/y/a.txt', 'xylophone.txt']);
  await assert.rejects(vault.move('vide', 'vide/z/w'), { code: 'bad-name' });
  await assert.rejects(vault.move('xylophone.txt', 'vide'), { code: 'exists' });
  await assert.rejects(vault.makeDir('vide'), { code: 'exists' });
  assert.deepEqual(await vault.add([fileOf('vide/z/b.txt', a)]), ['vide/z/b (2).txt']);
  await vault.remove(['vide/z/y', 'xylophone.txt']);
  const again = await reopen(t, path);
  assert.deepEqual([...(await snapshot(again)).keys()], ['vide', 'vide/z', 'vide/z/b (2).txt', 'vide/z/b.txt']);
  assert.equal(sha(await readAll(again.source('vide/z/b.txt'))), sha(a));
});

test('compacting gives the space back and keeps everything else', async (t) => {
  const { path, vault } = await newVault(t);
  for (const n of ['a', 'b', 'c', 'd']) await vault.add([fileOf(n, noise(CHUNK + 7))]);
  await vault.remove(['b']);
  const expected = await snapshot(vault);
  assert.ok(vault.garbage > CHUNK);
  await vault.compact();
  assert.equal(vault.garbage, 0);
  assert.ok((await stat(path)).size < 3.1 * CHUNK);
  assert.deepEqual(await snapshot(vault), expected);
  await vault.add([fileOf('e', noise(10))]);
  assert.equal((await snapshot(await reopen(t, path))).size, 4);
});

test('changing the password', async (t) => {
  const { path, vault } = await newVault(t);
  await vault.add([fileOf('a', noise(CHUNK * 2))]);
  const expected = await snapshot(vault);
  await assert.rejects(vault.changePassword('faux', 'nouveau', fastKdf), { code: 'wrong-password' });
  await vault.changePassword(PASSWORD, 'nouveau', fastKdf);
  assert.deepEqual(await snapshot(vault), expected);
  await assert.rejects(reopen(t, path, PASSWORD), { code: 'wrong-password' });
  assert.deepEqual(await snapshot(await reopen(t, path, 'nouveau')), expected);
});

test('a cancelled or failed batch changes nothing', async (t) => {
  const { path, vault } = await newVault(t);
  await vault.add([fileOf('a', noise(1000))]);
  const before = await readFile(path);
  const abort = new AbortController();
  await assert.rejects(
    vault.add([fileOf('b', noise(3 * CHUNK)), fileOf('c', noise(3 * CHUNK))], {
      signal: abort.signal,
      onProgress: (_n, p) => p === 'c' && abort.abort(),
    }),
    { code: 'aborted' },
  );
  assert.deepEqual(await readFile(path), before);
  const broken = { path: 'd', mtime: 0, open: () => new ReadableStream({ pull: () => Promise.reject(new Error('illisible')) }) };
  await assert.rejects(vault.add([fileOf('b', noise(10)), broken]), /illisible/);
  assert.deepEqual(await readFile(path), before);
  assert.deepEqual([...(await snapshot(vault)).keys()], ['a']);
  await vault.add([fileOf('b', noise(10))]);
  assert.equal((await reopen(t, path)).entries().length, 2);
});

test('refuses to write over a change made by another program', async (t) => {
  const refused = /autre programme/;
  const one = await newVault(t);
  await appendFile(one.path, 'x');
  await assert.rejects(one.vault.makeDir('d'), refused);

  // Saved by a second instance.
  const two = await newVault(t);
  await (await reopen(t, two.path)).makeDir('ailleurs');
  await assert.rejects(two.vault.makeDir('ici'), refused);
  await assert.rejects(two.vault.compact(), refused);
  assert.deepEqual([...(await snapshot(await reopen(t, two.path))).keys()], ['ailleurs']);

  // Replaced by an identical copy, as synchronisation tools do: our handle points to a file that is gone.
  const three = await newVault(t);
  await copyFile(three.path, `${three.path}.copy`);
  await rename(`${three.path}.copy`, three.path);
  await assert.rejects(three.vault.makeDir('d'), refused);
});

test('hostile indexes and headers are refused', () => {
  const file: Entry = { kind: 'file', path: 'a', mtime: 0, size: 10, offset: DATA_START, key: noise(32) };
  const make = (...entries: Entry[]) =>
    encodeIndex({ compress: false, entries: new Map(entries.map((e, i) => [String(i), e])) });
  assert.equal(decodeIndex(make(file), 5000).entries.size, 1);
  for (const bad of [
    { ...file, path: '../a' }, { ...file, path: '/a' }, { ...file, path: 'a//b' }, { ...file, path: 'a\\b' },
    { ...file, path: '' }, { ...file, path: 'd/a' }, { ...file, size: -1 }, { ...file, size: 1e9 },
    { ...file, offset: 10 }, { ...file, key: noise(31) }, { ...file, chunks: [] }, { ...file, chunks: [5] },
  ]) {
    assert.throws(() => decodeIndex(make(bad), 5000), { code: 'damaged' }, JSON.stringify(bad.path));
  }
  assert.throws(() => decodeIndex(make(file, { ...file }), 5000), { code: 'damaged' });
});

test('an absurd memory cost is refused before any computation', async () => {
  const page = new Uint8Array(DATA_START);
  page.set(encodeHead({ kdf: { iterations: 3, memoryKiB: 0xffffffff, parallelism: 1, salt: noise(32) }, commitment: noise(32) }));
  await assert.rejects(Vault.open(new BytesSource(page), 'x', () => assert.fail('called')), { code: 'damaged' });
});

test('Argon2id matches the reference implementation, accents included', async () => {
  const params = { iterations: 3, memoryKiB: 8192, parallelism: 1, salt: new TextEncoder().encode('0123456789abcdef') };
  const composed = await deriveRoot('\u00e9t\u00e9', params);
  assert.deepEqual(await deriveRoot('e\u0301te\u0301', params), composed);
  // Computed with argon2-cffi (the C reference library).
  assert.equal(Buffer.from(composed).toString('hex'), '04d243dc50637846487555ce5fae785eaeb7c088c58ffd7a3727678d1973bb19');
});
