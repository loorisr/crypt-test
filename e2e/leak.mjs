// Looks for decrypted data left on the disk.
//
//   node e2e/leak.mjs desktop|web|control [folder of samples]
//
// Puts the samples in a vault, opens every one of them in the real application, then searches the files written on
// the disk since the start for pieces of the samples. "control" shows the samples the ordinary way, in a normal web
// page: the search must find them.
//
// desktop  Linux and Windows. See app.mjs for the build it needs.
// web      Linux, with Playwright. Run "npm run build" first.
// control  Linux and Windows, with an installed Chrome or Edge (or BROWSER=path).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { EditableVault } from '../src/core/editor.ts';
import { deriveRoot } from '../src/core/kdf.ts';
import { StoredFile } from '../src/core/storage.ts';
import { DiskFile } from '../test/disk.ts';
import { sleep, start } from './app.mjs';

const [mode, samplesDir = join(import.meta.dirname, 'samples')] = process.argv.slice(2);
if (!['desktop', 'web', 'control'].includes(mode)) throw new Error('desktop, web or control?');
const windows = process.platform === 'win32';
const root = resolve(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'leak-'));
const home = join(work, 'home');
const temp = join(work, 'tmp');
/** Samples given to the page to create a vault. */
const originals = join(work, 'originals');
mkdirSync(home);
mkdirSync(temp);

const password = randomBytes(16).toString('hex');
// Every run uses names and a text of its own.
const secret = `SECRET${randomBytes(8).toString('hex')}`;

// ─── Samples ────────────────────────────────────────────────────────────────

/** Web engines treat what is large differently. */
function largePicture() {
  const side = 1400;
  const rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.of(0), randomBytes(side * 3)])));
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  head.set([8, 2], 8);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

const samples = readdirSync(samplesDir, { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile())
  .map((f) => ({ name: `${secret}-${f.name}`, data: readFileSync(join(f.parentPath, f.name)) }))
  .filter((s) => s.data.length > 0);
samples.push({ name: `${secret}-large.png`, data: largePicture() });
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

const vaultPath = join(work, 'test.coffre');
const disk = await DiskFile.create(vaultPath);
const vault = await EditableVault.create(new StoredFile(disk, 0), password, { compress: false }, deriveRoot);
await vault.add(samples.map(({ name, data }) => ({ path: name, mtime: 0, open: () => new Blob([data]).stream() })));
await disk.close();
const since = Date.now() - 2000; // some disks only keep even seconds

// ─── Search ─────────────────────────────────────────────────────────────────

const OVERLAP = 256;
const buffer = Buffer.alloc(8 * 1024 * 1024 + OVERLAP);

/** Returns how many bytes were searched, or -1. */
function search(path, label, found) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return -1;
  }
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
    total = -1;
  }
  closeSync(fd);
  return total;
}

/** Several runs can go on at the same time. */
const otherRun = (path) => /[\\/]leak-/.test(path) && !path.startsWith(work);

/** Where programs write on Windows: the whole profile, what is common to all users, and the temporary folders. */
const PLACES = windows ? [...new Set([homedir(), work, process.env.ProgramData, join(process.env.SystemRoot, 'Temp'), join(process.env.SystemRoot, 'Prefetch')])] : [];

function* recentOnWindows(dir) {
  let content = [];
  try {
    content = readdirSync(dir, { withFileTypes: true });
  } catch {}
  for (const entry of content) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* recentOnWindows(path);
    else if (entry.isFile()) {
      try {
        // An open file keeps its former date for a while: the folder of the web engine is searched entirely.
        const { mtimeMs, ctimeMs, birthtimeMs } = statSync(path);
        if (Math.max(mtimeMs, ctimeMs, birthtimeMs) >= since || /EBWebView|leak-/.test(path)) yield path;
      } catch {}
    }
  }
}

function recent() {
  if (windows) return [...new Set(PLACES.flatMap((place) => [...recentOnWindows(place)]))];
  // The last ones hold installed programs, belong to the administrator and take minutes to go through.
  const closed = ['/proc', '/sys', '/dev', ...(process.getuid() === 0 ? [] : ['/usr', '/opt', '/snap', '/boot'])];
  const skipped = closed.flatMap((p, i) => (i ? ['-o', '-path', p] : ['-path', p]));
  const args = ['/', '-xdev', '(', ...skipped, ')', '-prune', '-o', '-type', 'f', '-newermt', `@${since / 1000}`, '-print0'];
  const { stdout, stderr, error } = spawnSync('find', args, { maxBuffer: 1e9, env: { ...process.env, LC_ALL: 'C' } });
  if (error) throw error;
  // Folders closed to this account are closed to the application too; files may vanish during the search.
  const problems = stderr.toString().split('\n').filter((line) => line && !/: (Permission denied|No such file or directory)$/.test(line));
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return stdout.toString().split('\0').filter(Boolean);
}

/** Deleted files that a program still holds. Windows cannot hide them: they stay in their folder until closed. */
function* deleted() {
  if (windows) return;
  for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid)) {
    let fds = [];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {}
    for (const fd of fds) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        // memfd and /dev/shm are memory, not disk.
        if (target.endsWith(' (deleted)') && !/^\/(memfd:|dev\/shm)/.test(target) && !otherRun(target)) yield [`/proc/${pid}/fd/${fd}`, target];
      } catch {
        // closed meanwhile
      }
    }
  }
}

/** Folder of the web engine of the desktop application. */
const ENGINE = /[\\/](EBWebView|local\.coffre)[\\/]/;
let engineFiles = 0;
const unread = new Set();
function scan(when) {
  const found = new Set();
  let [files, held, bytes] = [0, 0, 0];
  unread.clear();
  for (const path of recent()) {
    if (path === vaultPath || path.startsWith(originals) || path.startsWith(resolve(samplesDir)) || otherRun(path)) continue;
    const label = path.replace(work, '');
    if (path.includes(secret)) found.add(`${label}: file name`);
    const n = search(path, label, found);
    if (n < 0) unread.add(label);
    else [files, bytes] = [files + 1, bytes + n];
    if (n >= 0 && ENGINE.test(path)) engineFiles++;
  }
  for (const [path, target] of deleted()) {
    held++;
    bytes += Math.max(0, search(path, `deleted ${target}`, found));
  }
  console.log(`${when}: ${files} files and ${held} deleted ones searched (${(bytes / 1e6).toFixed(1)} MB), ${unread.size} unreadable, ${needles.length} patterns, ${found.size} found`);
  return found;
}

// ─── Showing the samples ────────────────────────────────────────────────────

const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'), TMPDIR: temp, TEMP: temp, TMP: temp };
if (!windows) Object.assign(env, { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.jpg': 'image/jpeg', '.png': 'image/png' };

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

/** What there is on the screen after opening a sample; null while it is loading. Runs in the page. */
const state = () => {
  const cancel = [...document.querySelectorAll('dialog button')].find((b) => b.textContent === 'Annuler');
  if (document.querySelector('dialog input')) {
    cancel.click();
    return 'password asked';
  }
  if (document.querySelector('header nav button')) return 'archive opened';
  const stage = document.querySelector('.stage');
  const media = stage?.querySelector('video, audio');
  if (media) return media.currentTime > 1 ? 'plays' : null;
  const alert = stage?.querySelector('[role=alert]');
  if (alert) return `not shown: ${alert.innerText.split('\n')[0]}`;
  return stage?.querySelector('img, pre, canvas') ? 'shown' : null;
};

/** Why nothing came. Runs in the page. */
const details = () => {
  const media = document.querySelector('.stage video, .stage audio');
  if (!media) return document.body.innerText.slice(0, 300);
  const { currentTime, duration, readyState, networkState, paused, error, buffered } = media;
  return JSON.stringify({ currentTime, duration, readyState, networkState, paused, error: error?.message, buffered: buffered.length && buffered.end(0) });
};

/** Opens every sample. `ui` hides the difference between Playwright and app.mjs. */
async function openAll(ui) {
  let shown = 0;
  await ui.fill('Mot de passe', password);
  await ui.click('Déverrouiller');
  for (const { name } of samples) {
    await ui.enter(name);
    const result = await ui.until('something on the screen', state).catch(async () => `not shown: nothing came. ${await ui.until('details', details)}`);
    console.log(`   ${name.replace(secret, 'SECRET').padEnd(26)} ${result}`);
    if (!result.startsWith('not shown')) shown++;
    await sleep(150);
    if (result !== 'password asked') {
      await ui.click('Retour');
      await ui.until('the list', (n) => [...document.querySelectorAll('.folder .name')].some((e) => e.textContent === n), name);
    }
  }
  console.log(`${shown}/${samples.length} samples displayed or opened`);
  return samples.length - shown;
}

let stop;
let missing = 0;
if (mode === 'desktop') {
  const app = await start([vaultPath], env);
  missing = await openAll(app);
  // Adding must not leave a copy either.
  const original = join(work, `${secret}-added.txt`);
  writeFileSync(original, `${secret} added\n`.repeat(100_000));
  await app.click('Ajouter');
  app.choose(original);
  await app.click('Des fichiers');
  await app.see('1 fichier ajouté');
  rmSync(original);
  stop = async () => {
    // The least favourable end: the system may want to keep a copy of the memory.
    await app.enter(samples.find((s) => s.name.endsWith('.txt')).name);
    await app.until('the text', () => !!$('.stage pre'));
    await app.crash();
    await app.close();
  };
} else if (mode === 'web') {
  const { chromium } = createRequire(import.meta.url)('playwright');
  // An ordinary profile, kept on the disk: the least favourable case.
  const context = await chromium.launchPersistentContext(join(home, 'profile'), {
    headless: false,
    env,
    viewport: { width: 1000, height: 700 },
    // Playwright moves the shared memory to /tmp for the sake of small containers. Real browsers do not.
    ignoreDefaultArgs: ['--disable-dev-shm-usage'],
  });
  const page = context.pages()[0];
  page.setDefaultTimeout(15_000);
  await page.goto(url);
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Ouvrir un coffre ou une archive' }).click();
  await (await chooser).setFiles(vaultPath);
  missing = await openAll({
    fill: (label, value) => page.getByLabel(label).fill(value),
    click: (name) => page.getByRole('button', { name, exact: true }).last().click(),
    enter: (name) => page.locator('.folder .open', { has: page.getByText(name, { exact: true }) }).click(),
    until: async (_what, script, value) => (await page.waitForFunction(script, value)).jsonValue(),
  });
  // Creating a vault: only the originals, which were there before, may stay readable.
  await page.getByRole('button', { name: 'Verrouiller' }).click();
  mkdirSync(originals);
  for (const { name, data } of samples) writeFileSync(join(originals, name), data);
  await page.getByRole('button', { name: 'Créer un coffre' }).click();
  const files = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choisir des fichiers' }).click();
  await (await files).setFiles(samples.map(({ name }) => join(originals, name)));
  await page.getByLabel('Mot de passe', { exact: true }).fill(password);
  await page.getByLabel('Le même, encore une fois').fill(password);
  await page.getByRole('button', { name: 'Créer le coffre' }).click();
  const saved = page.waitForEvent('download');
  await page.getByRole('dialog').getByRole('button', { name: 'Enregistrer' }).click();
  console.log('vault created in the page:', (await saved).suggestedFilename());
  stop = async () => {
    await page.getByRole('button', { name: 'Verrouiller' }).click();
    await context.close();
  };
} else {
  const known = windows
    ? [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].map((p) => join(p, 'Microsoft/Edge/Application/msedge.exe'))
    : ['/opt/pw-browsers/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium'];
  const browser = process.env.BROWSER ?? known.find((p) => existsSync(p));
  const child = spawn(browser, [`--user-data-dir=${join(home, 'profile')}`, '--no-first-run', ...(windows ? [] : ['--no-sandbox']), `${url}/control`], { env, stdio: 'ignore' });
  await sleep(8000);
  stop = async () => {
    if (windows) execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
    else child.kill();
  };
}

// Chromium moves what has not been used for a while to the disk.
if (mode !== 'control') await sleep(40_000);
const found = scan('while open');
await stop();
await sleep(1500);
for (const f of scan('after closing')) found.add(f);
// The logs of the system itself can stay locked; nothing of ours may.
const ours = [...unread].filter((f) => ENGINE.test(f) || /^[\\/](home|tmp)/.test(f));
for (const f of unread) console.log('   unreadable:', f);
if (mode === 'desktop') console.log(`${engineFiles} files of the web engine searched`);
server.close();
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

for (const f of [...found].slice(0, 15)) console.log('  ', f.replaceAll(secret, 'SECRET'));
// A file that was not displayed proves nothing (all those of the samples folder can be), nor does an empty search.
const complete = (missing === 0 || process.argv.length > 3) && !(windows && mode === 'desktop' && engineFiles === 0);
const expected = mode === 'control' ? found.size > 0 : found.size === 0 && ours.length === 0 && complete;
console.log(expected ? 'OK' : 'FAILED');
process.exit(expected ? 0 : 1);
