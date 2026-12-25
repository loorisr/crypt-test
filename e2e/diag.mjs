import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EditableVault } from '../src/core/editor.ts';
import { deriveRoot } from '../src/core/kdf.ts';
import { StoredFile } from '../src/core/storage.ts';
import { DiskFile } from '../test/disk.ts';
import { sleep, start } from './app.mjs';
const p = join(mkdtempSync(join(tmpdir(), 'diag-')), 'm.coffre');
const d = join(import.meta.dirname, 'samples');
const disk = await DiskFile.create(p);
const v = await EditableVault.create(new StoredFile(disk, 0), 'phrase', { compress: false }, deriveRoot);
await v.add(readdirSync(d).map((n) => ({ path: n, mtime: 0, open: () => new Blob([readFileSync(join(d, n))]).stream() })));
await disk.close();
const t0 = Date.now();
const log = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s`, ...a);
const app = await start([p]);
await app.fill('Mot de passe', 'phrase');
await app.click('Déverrouiller');
await app.until('list', () => !!$('.folder li'));
log('UA', await app.run(() => navigator.userAgent));
for (const n of ['texte.txt', 'video.webm', 'video.mp4', 'son.mp3', 'photo.jpg']) {
  await app.enter(n);
  for (let i = 0; i < 6; i++) {
    await sleep(700);
    const r = await app.run(() => {
      const m = $('video,audio');
      return m ? { t: m.currentTime, dur: m.duration, ready: m.readyState, net: m.networkState, err: m.error?.message, buf: m.buffered.length && m.buffered.end(0), paused: m.paused } : { text: ($('.stage')?.innerText ?? '').slice(0, 60), canvas: !!$('.stage canvas, .stage img') };
    }).catch((e) => ({ error: e.message }));
    if (i === 5 || r.t > 1 || r.text || r.canvas) { log(n, JSON.stringify(r)); break; }
  }
  await app.click('Retour');
  await app.until('list', () => !!$('.folder li'));
}
log('closing');
await app.close();
log('closed');
process.exit(0);
