// Creates a vault in the web page, on a phone and on a computer, and reads what was saved. Then publishes a new version.
//
//   npm run build && node e2e/web.mjs [folder for screenshots]
//
// Needs Playwright with Chromium.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { deriveRoot } from '../src/core/kdf.ts';
import { BlobSource, readAll } from '../src/core/source.ts';
import { Vault } from '../src/core/vault.ts';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const dist = resolve(import.meta.dirname, '../dist');
const shots = process.argv[2];
const work = mkdtempSync(join(tmpdir(), 'coffre-web-'));
const password = 'cheval agrafe pile correcte';

const folder = join(work, 'Vacances');
mkdirSync(join(folder, 'plage'), { recursive: true });
const originals = {
  'Vacances/note.txt': Buffer.from('Bonjour, voici une note.\n'.repeat(500)),
  'Vacances/plage/photo.bin': randomBytes(9_500_000),
  'été.txt': Buffer.from('à garder\n'),
  'vide.txt': Buffer.alloc(0),
};
for (const [name, data] of Object.entries(originals)) writeFileSync(join(work, name), data);

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
let edition = 1;
const read = (path) => {
  if (path === `/only-in-${edition}.txt`) return `edition ${edition}`;
  const body = readFileSync(join(dist, path === '/' ? 'index.html' : path));
  if (path === '/' || path === '/index.html') return String(body).replace('<html', `<html data-edition="${edition}"`);
  if (path === '/sw.js') return String(body).replace('["./"', `["./","only-in-${edition}.txt"`).replace('`coffre-', `\`coffre-${edition}-`);
  return body;
};
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  try {
    const body = read(path);
    res.setHeader('Cache-Control', 'max-age=600'); // as on GitHub Pages
    res.setHeader('Content-Type', TYPES[extname(path)] ?? (path === '/' ? 'text/html' : 'application/octet-stream'));
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));

// Without this, Chromium leaves out the files whose name has an accent.
const browser = await chromium.launch({ env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });

async function check(name, options, phone) {
  const context = await browser.newContext({ ...options, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const problems = [];
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  page.on('pageerror', (e) => problems.push(String(e)));
  let questions = 0;
  page.on('dialog', (d) => (questions++, d.accept()));
  const shot = (what) => shots && page.screenshot({ path: join(shots, `${name}-${what}.png`) });
  const dialog = page.getByRole('dialog');
  const press = (label) => page.getByRole('button', { name: label, exact: true }).last().click();
  const choose = async (label, paths) => {
    const chooser = page.waitForEvent('filechooser');
    await dialog.getByRole('button', { name: label }).click();
    await (await chooser).setFiles(paths);
  };
  // As on an iPhone: the page hands the file over to the system.
  if (phone) await page.addInitScript(() => {
    window.answers = ['AbortError', null];
    navigator.canShare = () => true;
    navigator.share = async ({ files: [file] }) => {
      const failure = window.answers.shift();
      if (failure) throw new DOMException('', failure);
      window.shared = file;
    };
  });
  await page.goto(`http://localhost:${server.address().port}/`);
  await shot('accueil');

  await press('Créer un coffre');
  await press('Créer le coffre');
  await dialog.getByText('Choisis au moins un fichier.').waitFor();
  await choose('Choisir des fichiers', [join(work, 'été.txt'), join(work, 'vide.txt')]);
  if (phone) assert.equal(await dialog.getByRole('button', { name: 'Choisir un dossier' }).count(), 0);
  if (phone) await choose('Choisir des fichiers', [join(folder, 'note.txt'), join(folder, 'plage/photo.bin')]);
  else await choose('Choisir un dossier', folder);
  await dialog.getByText('4 fichiers, 9,5 Mo').waitFor();
  await page.getByLabel('Mot de passe', { exact: true }).fill('court');
  await press('Créer le coffre');
  await dialog.getByText('Il faut au moins 12 caractères.').waitFor();
  await dialog.getByText('Trop facile à deviner').waitFor();
  await page.getByLabel('Mot de passe', { exact: true }).fill('Motdepasse2024!');
  await dialog.getByText(/^Entropie : environ 2\d bits/).waitFor();
  await shot('faible');
  await page.getByLabel('Mot de passe', { exact: true }).fill(password);
  await page.getByLabel('Le même, encore une fois').fill(password);
  await dialog.getByText(/^Entropie : environ 5\d bits\. Moyen/).waitFor();
  await page.getByLabel('Compresser les fichiers').check();
  await page.getByLabel('Nom du coffre').fill('Été : 2026');
  await shot('formulaire');
  await press('Créer le coffre');
  await dialog.getByText('est chiffré et vérifié').waitFor();
  await shot('pret');

  let saved;
  if (phone) {
    await dialog.getByRole('button', { name: 'Enregistrer' }).click();
    await dialog.getByText('Le coffre n’est pas encore enregistré.').waitFor(); // the user gave up
    await press('Plus tard');
    // Locked, unlocked, and still there to be saved.
    await press('Verrouiller');
    await page.getByRole('button', { name: 'Enregistrer le coffre' }).waitFor();
    await shot('verrouille');
    await press('Déverrouiller');
    await page.getByLabel('Mot de passe').fill(password);
    await press('Déverrouiller');
    await page.getByText('été.txt', { exact: true }).waitFor();
    await press('Enregistrer le coffre');
    const base64 = await page.waitForFunction(async () => window.shared && [window.shared.name, btoa(Array.from(new Uint8Array(await window.shared.arrayBuffer()), (c) => String.fromCharCode(c)).join(''))]);
    const [fileName, content] = await base64.jsonValue();
    assert.equal(fileName, 'Été - 2026.coffre');
    saved = Buffer.from(content, 'base64');
  } else {
    // Opening something else or leaving would lose it.
    await press('Plus tard');
    await press('Verrouiller');
    await press('Créer un coffre');
    await dialog.getByText('n’a pas été enregistré').waitFor();
    await press('Annuler');
    const download = page.waitForEvent('download');
    await press('Enregistrer le coffre');
    assert.equal((await download).suggestedFilename(), 'Été - 2026.coffre');
    saved = readFileSync(await (await download).path());
    await page.reload();
    assert.equal(questions, 0, 'no question once saved');
  }
  await page.getByText(phone ? 'Vérifie que le coffre' : 'Créer un coffre').waitFor();
  await shot('fin');

  const vault = await Vault.open(new BlobSource(new Blob([saved])), password, deriveRoot);
  const expected = Object.fromEntries(Object.entries(originals).map(([path, data]) => [phone ? path.split('/').at(-1) : path, data]));
  const files = vault.entries().filter((e) => e.kind === 'file').map((e) => e.path);
  assert.deepEqual(files.sort(), Object.keys(expected).sort());
  for (const path of files) assert.ok(expected[path].equals(await readAll(vault.source(path))), path);
  assert.deepEqual(problems, []);
  await context.close();
  console.log(`ok   ${name}`);
}

async function update() {
  const context = await browser.newContext();
  const url = `http://localhost:${server.address().port}/`;
  const shown = (page) => page.locator('html').getAttribute('data-edition');
  const busy = await context.newPage();
  busy.setDefaultTimeout(8_000);
  await busy.goto(url);
  await busy.evaluate(() => navigator.serviceWorker.ready);
  await busy.reload();
  await busy.getByRole('button', { name: 'Créer un coffre' }).click();
  await busy.getByLabel('Mot de passe', { exact: true }).fill(password);
  let reloads = 0;
  busy.on('load', () => reloads++);

  edition = 2;
  const idle = await context.newPage();
  await idle.goto(url);
  // Nobody touched this one: it shows the new version by itself.
  await idle.waitForEvent('load', { timeout: 8_000 });
  assert.equal(await shown(idle), '2');
  // This one is in use: it stays as it is, and still finds its own files.
  assert.equal(await busy.getByLabel('Mot de passe', { exact: true }).inputValue(), password);
  assert.equal(await busy.evaluate(async () => (await fetch('only-in-1.txt')).text()), 'edition 1');
  assert.equal(reloads, 0);
  await busy.reload();
  assert.equal(await shown(busy), '2');

  await context.setOffline(true);
  await busy.reload();
  await busy.getByRole('button', { name: 'Créer un coffre' }).waitFor();
  assert.equal(await shown(busy), '2');
  await context.close();
  edition = 1;
  console.log('ok   nouvelle version');
}

let failed = false;
try {
  await update();
} catch (error) {
  failed = true;
  console.log('FAILED nouvelle version', error.stack.slice(0, 900));
}
for (const [name, options, phone] of [['telephone', devices['Pixel 7'], true], ['iphone', devices['iPhone 15'], true], ['ordinateur', { viewport: { width: 1000, height: 720 } }, false]]) {
  try {
    await check(name, options, phone);
  } catch (error) {
    failed = true;
    console.log(`FAILED ${name}`, error.stack.slice(0, 900));
  }
}
await browser.close();
server.close();
rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
