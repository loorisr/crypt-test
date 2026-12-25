// Goes through what the desktop application can do, in the real window, with the real files.
//
//   node e2e/desktop.mjs
//
// See app.mjs for the build it needs. Linux (xvfb-run without a screen) and Windows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep, start } from './app.mjs';

const work = mkdtempSync(join(tmpdir(), 'coffre-e2e-'));
const password = 'cheval agrafe pile correcte';
const vault = join(work, 'Mes papiers.coffre');
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// ─── Samples ────────────────────────────────────────────────────────────────

const photos = join(work, 'Vacances été');
mkdirSync(join(photos, 'plage'), { recursive: true });
const samples = {
  'note.txt': Buffer.from('Bonjour, voici une note à garder.\n'),
  'plage/gros fichier.bin': randomBytes(7_500_000),
  'plage/vide.txt': Buffer.alloc(0),
};
for (const [name, data] of Object.entries(samples)) writeFileSync(join(photos, name), data);
const alone = join(work, 'seul.txt');
writeFileSync(alone, 'seul\n'.repeat(1000));

// ─── Steps ──────────────────────────────────────────────────────────────────

let app;
const unlock = async (words = password) => {
  await app.fill('Mot de passe', words);
  await app.click('Déverrouiller');
};
const menu = async (name, action) => {
  await app.click(`Actions pour ${name}`);
  await app.run(() => void (window.shown = $('dialog')));
  await app.click(action);
  // What comes next can have a button of the same name.
  await app.until('the end of the menu', () => !window.shown.isConnected);
};
const back = async (name) => {
  await app.click('Retour');
  await app.until(`"${name}" again`, (n) => !!item(n), name);
};

/** Waits for `path` to be the same as `original`. */
const same = async (path, original) => {
  for (const end = Date.now() + 10_000; !existsSync(path) || sha(path) !== sha(original); await sleep(50)) {
    if (Date.now() > end) throw new Error(`${path} is not the same as ${original}`);
  }
};

const steps = {
  async create() {
    app = await start();
    await app.click('Créer un coffre');
    await app.fill('Mot de passe', 'court');
    await app.fill('Le même, encore une fois', 'court');
    await app.click('Choisir l’emplacement…');
    await app.see('Il faut au moins');
    await app.fill('Mot de passe', password);
    await app.fill('Le même, encore une fois', password);
    app.choose(null);
    await app.click('Choisir l’emplacement…');
    await app.see('Choisis où enregistrer');
    app.choose(vault.replace('.coffre', '')); // the extension is added
    await app.click('Choisir l’emplacement…');
    await app.see('Rien ici pour l’instant');
    assert.ok(statSync(vault).size > 0);
  },

  async 'add a folder, a file, and dropped files'() {
    await app.click('Ajouter');
    app.choose(photos);
    await app.click('Un dossier');
    await app.see('3 fichiers ajoutés');
    await app.click('Ajouter');
    app.choose(alone);
    await app.click('Des fichiers');
    await app.see('1 fichier ajouté');
    await app.enter('Vacances été');
    app.drop([alone, join(photos, 'plage')]);
    await app.until('dropped files', () => !!item('plage (2)') || !!item('seul.txt'));
    await app.see('3 fichiers ajoutés');
    await back('seul.txt');
  },

  async read() {
    await app.enter('Vacances été');
    await app.enter('note.txt');
    await app.see('voici une note à garder');
    await back('note.txt');
    await back('Vacances été');
  },

  async 'rename, move and delete'() {
    await menu('seul.txt', 'Renommer');
    await app.fill('Nouveau nom', 'renommé.txt');
    await app.click('Renommer');
    await app.until('the new name', () => !!item('renommé.txt'));
    await menu('renommé.txt', 'Déplacer');
    await app.fill('Vers le dossier', 'Vacances été/plage');
    await app.click('Déplacer');
    await app.until('the move', () => !item('renommé.txt') && !$('dialog'));
    await app.enter('Vacances été');
    await menu('seul.txt', 'Supprimer');
    await app.click('Supprimer');
    await app.until('the removal', () => !item('seul.txt') && !$('dialog'));
    await app.enter('plage');
    assert.ok((await app.names()).includes('renommé.txt'));
    await back('plage');
    await back('Vacances été');
  },

  async export() {
    const out = join(work, 'sortie');
    mkdirSync(out);
    await menu('Vacances été', 'Exporter en clair');
    app.choose(out);
    await app.click('Exporter en clair');
    for (const name of Object.keys(samples)) await same(join(out, 'Vacances été', name), join(photos, name));
    await same(join(out, 'Vacances été/plage/renommé.txt'), alone);

    await app.enter('Vacances été');
    const one = join(work, 'une note.txt');
    await menu('note.txt', 'Exporter en clair');
    app.choose(one);
    await app.click('Exporter en clair');
    await same(one, join(photos, 'note.txt'));
    // A slip must not destroy a vault.
    const before = sha(vault);
    await menu('note.txt', 'Exporter en clair');
    app.choose(vault);
    await app.click('Exporter en clair');
    await app.see('Ce fichier est un coffre');
    await app.click('Fermer');
    assert.equal(sha(vault), before);
    await back('Vacances été');
  },

  async 'change the password'() {
    await app.click('Plus d’actions');
    await app.click('Changer le mot de passe');
    await app.fill('Mot de passe actuel', password);
    await app.fill('Nouveau mot de passe', `${password} 2`);
    await app.fill('Le même, encore une fois', `${password} 2`);
    await app.click('Changer');
    await app.see('Mot de passe changé');
    assert.deepEqual(readdirSync(work).filter((f) => f.endsWith('.tmp')), []);
  },

  async 'lock, then unlock'() {
    await app.click('Verrouiller');
    await app.see('est verrouillé');
    assert.equal(await app.run(() => document.body.innerText.includes('Vacances')), false);
    await app.click('Déverrouiller');
    await unlock();
    await app.see('Mot de passe incorrect');
    await unlock(`${password} 2`);
    await app.until('the content', () => !!item('Vacances été'));
  },

  async 'lock with the session'() {
    if (process.platform === 'win32') {
      // The message that Windows sends when the session is locked (WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK).
      execFileSync('powershell', ['-NoProfile', '-Command', `
        Add-Type -Name W -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'
        $h = (Get-Process -Id ${app.pid}).MainWindowHandle
        if ($h -eq 0) { throw 'no window' }
        [N.W]::PostMessage($h, 0x2B1, [IntPtr]7, [IntPtr]0)`]);
    } else {
      const signal = (value) => execFileSync('gdbus', ['emit', '--session', '--object-path', '/org/freedesktop/ScreenSaver', '--signal', 'org.freedesktop.ScreenSaver.ActiveChanged', value]);
      signal('false');
      await sleep(500);
      assert.equal(await app.run(() => document.body.dataset.screen), 'folder');
      signal('true');
    }
    await app.see('est verrouillé');
    await app.click('Déverrouiller');
    await unlock(`${password} 2`);
    await app.until('the content', () => !!item('Vacances été'));
  },

  async 'refuse to overwrite the change of another program'() {
    appendFileSync(vault, 'x');
    await menu('Vacances été', 'Supprimer');
    await app.click('Supprimer');
    await app.see('modifié ou déplacé par un autre programme');
    await app.click('Fermer');
    assert.equal(await app.close(), 0);
  },

  async 'open the vault given on the command line'() {
    app = await start([vault]);
    await app.see('Ouvrir « Mes papiers.coffre »');
    await unlock(`${password} 2`);
    await app.enter('Vacances été');
    await app.enter('plage');
    assert.deepEqual(await app.names(), ['gros fichier (2).bin', 'gros fichier.bin', 'renommé.txt', 'vide (2).txt', 'vide.txt']);
  },

  async 'open archives, and put one in a vault'() {
    await app.click('Verrouiller');
    await app.see('est verrouillé');
    const archives = join(import.meta.dirname, 'samples');
    app.drop(join(archives, 'archive.zip'));
    await app.until('the ZIP', () => !!item('texte.txt'));
    await app.click('Fermer');
    app.drop(join(archives, 'secret.7z'));
    await app.fill('Mot de passe de l’archive', 'faux');
    await app.click('Ouvrir');
    await app.see('Mot de passe incorrect');
    await app.fill('Mot de passe de l’archive', 'motdepasse');
    await app.click('Ouvrir');
    await app.until('the 7z', () => !!item('texte.txt'));

    await app.click('Mettre dans un coffre');
    await app.fill('Mot de passe', password);
    await app.fill('Le même, encore une fois', password);
    app.choose(join(work, 'depuis 7z.coffre'));
    await app.click('Choisir l’emplacement…');
    await app.see('1 fichier ajouté');
    await app.enter('texte.txt');
    const words = readFileSync(join(archives, 'texte.txt'), 'utf8').slice(0, 64);
    await app.see(words);
  },

  // Web engines disagree on how they take MP3: each way is tried, whatever this one prefers.
  async 'play an MP3 both ways'() {
    const sound = readFileSync(join(import.meta.dirname, 'samples', 'son.mp3'));
    const long = join(work, 'long.mp3');
    writeFileSync(long, Buffer.concat(Array(30).fill(sound))); // two minutes
    await app.click('Retour');
    app.drop(long);
    await app.until('the sound', () => !!item('long.mp3'));
    for (const refused of ['audio/mp4', 'audio/mpeg']) {
      await app.run((type) => {
        window.supported ??= MediaSource.isTypeSupported.bind(MediaSource);
        MediaSource.isTypeSupported = (mime) => !mime.startsWith(type) && window.supported(mime);
      }, refused);
      if (!(await app.run(() => ['audio/mpeg', 'audio/mp4; codecs="mp3"'].some((mime) => MediaSource.isTypeSupported(mime))))) continue;
      await app.enter('long.mp3');
      await app.until(`sound without ${refused}`, () => $('audio')?.currentTime > 0.5);
      // Far enough to need data that is not there yet.
      await app.run(() => void ($('audio').currentTime = 100));
      await app.until(`sound further on without ${refused}`, () => $('audio').currentTime > 100.5);
      await back('long.mp3');
    }
    await app.run(() => void (MediaSource.isTypeSupported = window.supported));
  },

  async 'recover from a crash of the web engine'() {
    await app.crash();
    app.choose(join(work, 'depuis 7z.coffre'));
    await app.click('Ouvrir un coffre');
    await unlock();
    await app.until('the content', () => !!item('texte.txt'));
  },

  async 'keep the page shut in'() {
    const tries = await app.run(() => {
      const refused = [];
      window.tests = refused;
      for (const url of ['https://example.com/', 'http://127.0.0.1:9/']) fetch(url).then(() => refused.push(`reached ${url}`), () => refused.push('no'));
      window.open('https://example.com/');
      const link = document.createElement('a');
      link.href = 'https://example.com/';
      link.click();
      return true;
    });
    assert.ok(tries);
    await app.until('the refusals', () => window.tests.length === 2);
    assert.deepEqual(await app.run(() => window.tests), ['no', 'no']);
    await sleep(500);
    assert.match(await app.run(() => location.href), /^(tauri:\/\/localhost|http:\/\/tauri\.localhost)\//);
    assert.equal(await app.close(), 0);
  },
};

let failed = false;
try {
  for (const [name, step] of Object.entries(steps)) {
    const from = Date.now();
    await step();
    console.log(`ok   ${name} (${Date.now() - from} ms)`);
  }
} catch (error) {
  failed = true;
  console.log('FAILED', error);
  await app?.close().catch(() => {});
}
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(failed ? 1 : 0);
