// Looks for decrypted data left on the disk.
//
//   node e2e/leak.mjs desktop|web|control <folder of samples>
//
// Puts the samples in a vault, opens every one of them in the real application, then searches every file written
// on the disk since the start (and the deleted files still held open) for pieces of the samples.
// "control" shows the samples the ordinary way, in a normal web page: the search must find them.
// Linux only. Needs Playwright (and xvfb-run without a screen); run "npm run build" first.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { DiskFile } from '../desktop/files.ts';
import { EditableVault } from '../src/core/editor.ts';
import { deriveRoot } from '../src/core/kdf.ts';
import { StoredFile } from '../src/core/storage.ts';

const { _electron, chromium } = createRequire(import.meta.url)('playwright');
const [mode, samplesDir] = process.argv.slice(2);
const root = resolve(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'leak-'));
const home = join(work, 'home');
const temp = join(work, 'tmp');
mkdirSync(home);
mkdirSync(temp);
const password = randomBytes(16).toString('hex');
// Every run uses names and a text of its own.
const secret = `SECRET${randomBytes(8).toString('hex')}`;

const samples = readdirSync(samplesDir, { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile())
  .map((f) => ({ name: `${secret}-${f.name}`, data: readFileSync(join(f.parentPath, f.name)) }))
  .filter((s) => s.data.length > 0);
samples.push({ name: `${secret}.txt`, data: Buffer.from(`Texte à ne pas retrouver : ${secret}\n`.repeat(200)) });

/** Pieces of 48 bytes, as they are and as they would be in base64. */
const needles = [
  { what: 'secret text or file name', bytes: Buffer.from(secret) },
  { what: 'secret text or file name (UTF-16)', bytes: Buffer.from(secret, 'utf16le') },
  { what: 'password', bytes: Buffer.from(password) },
  { what: 'password (UTF-16)', bytes: Buffer.from(password, 'utf16le') },
];
for (const { name, data } of samples) {
  for (let i = 1; i <= 12; i++) {
    const at = Math.floor(((data.length - 48) * i) / 13 / 3) * 3;
    const piece = at >= 0 ? data.subarray(at, at + 48) : null;
    if (!piece || new Set(piece).size < 20) continue; // too ordinary to mean anything
    needles.push({ what: `${name} @${at}`, bytes: piece });
    needles.push({ what: `${name} @${at} (base64)`, bytes: Buffer.from(piece.toString('base64')) });
  }
}

const stamp = join(work, 'stamp');
const vaultPath = join(work, 'test.coffre');
const vault = await EditableVault.create(new StoredFile(DiskFile.create(vaultPath), 0), password, { compress: false }, deriveRoot);
await vault.add(samples.map(({ name, data }) => ({ path: name, mtime: 0, open: () => new Blob([data]).stream() })));
writeFileSync(stamp, '');

const OVERLAP = 256;
function search(path, label, found) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return 0;
  }
  const buffer = Buffer.alloc(8 * 1024 * 1024 + OVERLAP);
  let total = 0;
  try {
    for (let kept = 0; ; ) {
      const n = readSync(fd, buffer, kept, buffer.length - kept, null);
      if (n === 0) break;
      total += n;
      const block = buffer.subarray(0, kept + n);
      for (const { what, bytes } of needles) if (block.includes(bytes)) found.add(`${label}: ${what}`);
      kept = Math.min(OVERLAP, block.length);
      block.copy(buffer, 0, block.length - kept);
    }
  } catch {
    // vanished or unreadable
  }
  closeSync(fd);
  return total;
}

/** Several runs can go on at the same time. */
const otherRun = (path) => path.includes('/leak-') && !path.startsWith(work);

function scan(when) {
  const found = new Set();
  const list = execFileSync('find', ['/', '-xdev', '(', '-path', '/proc', '-o', '-path', '/sys', '-o', '-path', '/dev', ')', '-prune', '-o', '-type', 'f', '-newer', stamp, '-print0'], { maxBuffer: 1e9 });
  let bytes = 0;
  const files = list.toString().split('\0').filter((f) => f && f !== vaultPath && !otherRun(f));
  for (const file of files) bytes += search(file, file.replace(work, ''), found);
  let deleted = 0;
  for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid)) {
    let fds = [];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        // memfd and /dev/shm are memory, not disk.
        if (!target.endsWith(' (deleted)') || /^\/(memfd:|dev\/shm)/.test(target) || otherRun(target)) continue;
        deleted++;
        bytes += search(`/proc/${pid}/fd/${fd}`, `deleted ${target}`, found);
      } catch {
        // closed meanwhile
      }
    }
  }
  console.log(`${when}: ${files.length} files and ${deleted} deleted ones searched (${(bytes / 1e6).toFixed(1)} MB), ${needles.length} patterns, ${found.size} found`);
  return found;
}

const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), TMPDIR: temp, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.jpg': 'image/jpeg', '.png': 'image/png' };

const server = createServer((req, res) => {
  const asked = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const path = asked === '/' ? '/index.html' : asked;
  const sample = samples.find((s) => `/samples/${s.name}` === path);
  if (path === '/control') {
    res.setHeader('Content-Type', 'text/html');
    return res.end(samples.map(({ name }) => (/\.(mp4|webm)$/.test(name) ? `<video muted autoplay src="/samples/${name}"></video>` : `<img src="/samples/${name}">`)).join(''));
  }
  try {
    const body = sample ? sample.data : readFileSync(join(root, 'dist', path));
    res.setHeader('Content-Type', TYPES[extname(path)] ?? 'application/octet-stream');
    if (sample) res.setHeader('Cache-Control', 'max-age=3600');
    res.end(body);
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://localhost:${server.address().port}`;

let app, page;
if (mode === 'desktop') {
  app = await _electron.launch({ executablePath: join(root, 'node_modules/electron/dist/electron'), args: ['--no-sandbox', root, vaultPath], env });
  page = await app.firstWindow();
} else {
  // An ordinary profile, kept on the disk: the least favourable case.
  app = await chromium.launchPersistentContext(join(home, 'profile'), {
    headless: false,
    env,
    viewport: { width: 1000, height: 700 },
    // Playwright moves the shared memory to /tmp for the sake of small containers. Real browsers do not.
    ignoreDefaultArgs: ['--disable-dev-shm-usage'],
  });
  page = app.pages()[0];
  await page.goto(mode === 'control' ? `${url}/control` : url);
}
page.setDefaultTimeout(10_000);

let shown = 0;
if (mode === 'control') {
  await page.waitForTimeout(4000);
} else {
  if (mode === 'web') {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Ouvrir un coffre ou une archive' }).click();
    await (await chooser).setFiles(vaultPath);
  }
  await page.getByLabel('Mot de passe').fill(password);
  await page.getByRole('button', { name: 'Déverrouiller' }).last().click();
  await page.locator('.folder li').first().waitFor();
  for (const { name } of samples) {
    await page.locator('.folder .open', { has: page.getByText(name, { exact: true }) }).click();
    const archive = /\.(zip|7z|gz)$/.test(name);
    if (!archive) {
      await page.waitForFunction(() => {
        const s = document.querySelector('.stage');
        const m = s?.querySelector('video, audio');
        return s && (m ? m.currentTime > 1 : s.querySelector('img, pre, canvas, [role=alert]'));
      });
      if (!(await page.locator('.stage [role=alert]').count())) shown++;
      await page.waitForTimeout(150);
    } else {
      await page.waitForFunction(() => document.querySelector('header nav button') || document.querySelector('dialog input'));
      if (await page.locator('dialog input').count()) {
        await page.getByRole('button', { name: 'Annuler' }).click();
        continue;
      }
      shown++;
    }
    await page.getByRole('button', { name: 'Retour' }).click();
    await page.locator('.folder .open', { has: page.getByText(name, { exact: true }) }).waitFor();
  }
  console.log(`${shown}/${samples.length} samples displayed or opened`);
  if (mode === 'desktop') {
    // Adding must not leave a copy either.
    const original = join(work, `${secret}-added.txt`);
    writeFileSync(original, `${secret} added\n`.repeat(100_000));
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Ajouter', exact: true }).click();
    await page.getByRole('button', { name: 'Des fichiers' }).click();
    await (await chooser).setFiles(original);
    await page.getByText('1 fichier ajouté').waitFor();
    rmSync(original);
  }
  // Chromium moves what has not been used for a while to the disk.
  await page.waitForTimeout(40_000);
}

const found = scan('while open');
if (mode !== 'control') await page.getByRole('button', { name: 'Verrouiller' }).click();
await app.close();
for (const f of scan('after closing')) found.add(f);
server.close();
rmSync(work, { recursive: true, force: true });

for (const f of [...found].slice(0, 15)) console.log('  ', f.replaceAll(secret, 'SECRET'));
const expected = mode === 'control' ? found.size > 0 : found.size === 0;
console.log(expected ? 'OK' : 'FAILED');
process.exit(expected ? 0 : 1);
