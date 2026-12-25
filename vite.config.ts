import { createHash } from 'node:crypto';
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

// Decoders and fonts that pdf.js loads when a document needs them.
rmSync('public/pdfjs', { recursive: true, force: true });
for (const file of ['wasm/openjpeg.wasm', 'wasm/jbig2.wasm', 'wasm/qcms_bg.wasm', 'standard_fonts']) {
  cpSync(`node_modules/pdfjs-dist/${file}`, `public/pdfjs/${file}`, { recursive: true });
}

/** The page reaches the desktop application through an address of its own. */
const talkToTauri = (): Plugin => ({
  name: 'talk-to-tauri',
  transformIndexHtml: (html) => html.replace("connect-src 'self'", "connect-src 'self' ipc: http://ipc.localhost"),
});

/** Writes the service worker with the list of the files that were built. */
const offline = (): Plugin => ({
  name: 'offline',
  apply: 'build',
  closeBundle() {
    const files = readdirSync('dist', { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && f.name !== 'sw.js')
      .map((f) => `${f.parentPath}/${f.name}`.replaceAll('\\', '/').replace(/^dist\//, ''))
      .sort();
    const hash = createHash('sha256');
    for (const f of files) hash.update(f).update(readFileSync(`dist/${f}`));
    const code = readFileSync('src/sw.js', 'utf8')
      .replace('self.__FILES__', JSON.stringify(['./', ...files]))
      .replace('self.__VERSION__', JSON.stringify(hash.digest('hex').slice(0, 16)));
    writeFileSync('dist/sw.js', code);
  },
});

// "desktop" builds the page of the desktop application, any other mode the web page.
export default defineConfig(({ mode }) => ({
  base: './',
  // assetsInlineLimit: the security policy refuses inlined scripts and workers.
  build: {
    outDir: mode === 'desktop' ? 'dist-desktop' : 'dist',
    target: 'es2023',
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        // Not every web server knows that .mjs is JavaScript, and browsers refuse a worker with the wrong type.
        assetFileNames: ({ names }) => `assets/[name]-[hash]${names[0]?.endsWith('.mjs') ? '.js' : '[extname]'}`,
      },
    },
  },
  worker: { format: 'es' },
  plugins: [mode === 'desktop' ? talkToTauri() : offline()],
}));
