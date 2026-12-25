import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, extname, join, resolve, sep } from 'node:path';
import { BrowserWindow, Menu, app, dialog, ipcMain, powerMonitor, protocol, session, type IpcMainInvokeEvent } from 'electron';
import type { FileOps } from '../src/core/storage.ts';
import type { OpenedFile } from '../src/ui/desktop.ts';
import { DiskFile, ExportFile, safeName } from './files.ts';

const PAGES = join(__dirname, '..', 'dist');
const ORIGIN = 'app://coffre';
const EXTENSION = '.coffre';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// Nothing about the displayed content may be kept between two runs.
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.commandLine.appendSwitch('disable-breakpad');

let window: BrowserWindow | null = null;
let launched: string | null = vaultIn(process.argv);

function vaultIn(argv: string[]): string | null {
  return argv.slice(1).find((a) => a.toLowerCase().endsWith(EXTENSION) && existsSync(a)) ?? null;
}

// ─── Files the user chose ───────────────────────────────────────────────────
// The page only knows numbers. A path always comes from a dialog, a drop or the command line.

let nextId = 1;
const vaults = new Map<number, { path: string; file: DiskFile | null }>();
const folders = new Map<number, string>();
const outputs = new Map<number, ExportFile>();

function keep<T>(map: Map<number, T>, value: T): number {
  const id = nextId++;
  map.set(id, value);
  return id;
}

const register = (path: string): OpenedFile => ({ id: keep(vaults, { path, file: null }), name: basename(path), size: 0 });

const find = <T>(map: Map<number, T>, id: unknown): T => {
  const value = map.get(id as number);
  if (value === undefined) throw new Error('Fichier inconnu.');
  return value;
};

const OPS: ReadonlySet<string> = new Set<keyof FileOps>([
  'read', 'write', 'truncate', 'sync', 'replaceBegin', 'replaceAppend', 'replaceCopy', 'replaceCommit', 'replaceAbort',
]);

const FILTERS = [{ name: 'Coffre', extensions: [EXTENSION.slice(1)] }];

const handlers: Record<string, (...args: any[]) => unknown> = {
  async 'vault:pick'() {
    const { filePaths } = await dialog.showOpenDialog(window!, {
      title: 'Ouvrir un coffre',
      properties: ['openFile', 'dontAddToRecent'],
      filters: [...FILTERS, { name: 'Tous les fichiers', extensions: ['*'] }],
    });
    return filePaths[0] ? register(filePaths[0]) : null;
  },

  async 'vault:pickNew'(name: string) {
    const { filePath } = await dialog.showSaveDialog(window!, {
      title: 'Créer un coffre',
      defaultPath: join(app.getPath('documents'), safeName(name)),
      filters: FILTERS,
      properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
    });
    if (!filePath) return null;
    let path = filePath;
    if (extname(path).toLowerCase() !== EXTENSION) {
      path += EXTENSION;
      // The dialog asked about the name without the extension.
      if (existsSync(path)) throw new Error(`« ${basename(path)} » existe déjà.`);
    }
    const opened = register(path);
    vaults.get(opened.id)!.file = DiskFile.create(path);
    return opened;
  },

  'vault:dropped': (path: unknown) => (typeof path === 'string' && path ? register(path) : null),

  'vault:launched'() {
    const path = launched;
    launched = null;
    return path ? register(resolve(path)) : null;
  },

  async 'vault:reopen'(id: unknown): Promise<OpenedFile> {
    const vault = find(vaults, id);
    await vault.file?.close();
    vault.file = null;
    const { file, size } = await DiskFile.open(vault.path);
    vault.file = file;
    return { id: id as number, name: basename(vault.path), size };
  },

  async 'vault:close'(id: unknown) {
    const vault = find(vaults, id);
    const { file } = vault;
    vault.file = null;
    await file?.close();
  },

  'vault:op'(id: unknown, op: string, ...args: unknown[]) {
    const { file } = find(vaults, id);
    if (!file || !OPS.has(op)) throw new Error('Le coffre est fermé.');
    return (file[op as keyof FileOps] as (...a: unknown[]) => unknown).apply(file, args);
  },

  async 'export:pick'(name: string) {
    const { filePath } = await dialog.showSaveDialog(window!, {
      title: 'Exporter en clair',
      defaultPath: join(app.getPath('downloads'), safeName(name)),
      properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
    });
    if (!filePath) return null;
    // A slip must not destroy a container.
    if (extname(filePath).toLowerCase() === EXTENSION && existsSync(filePath)) throw new Error('Ce fichier est un coffre : choisis un autre nom.');
    return keep(outputs, await ExportFile.create(filePath));
  },

  async 'export:pickFolder'() {
    const { filePaths } = await dialog.showOpenDialog(window!, {
      title: 'Exporter en clair dans…',
      properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
    });
    if (!filePaths[0]) return null;
    return keep(folders, filePaths[0]);
  },

  async 'export:into'(folder: unknown, path: string) {
    return keep(outputs, await ExportFile.createIn(find(folders, folder), String(path)));
  },

  'export:write': (id: unknown, bytes: Uint8Array) => find(outputs, id).write(bytes),

  async 'export:end'(id: unknown, complete: unknown) {
    const out = find(outputs, id);
    outputs.delete(id as number);
    await out.end(complete === true);
  },
};

for (const [channel, handler] of Object.entries(handlers)) {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (event.senderFrame !== window?.webContents.mainFrame) throw new Error('Refusé.');
    return handler(...args);
  });
}

// ─── Window ─────────────────────────────────────────────────────────────────

async function servePage(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = resolve(PAGES, `.${decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)}`);
  if (url.host !== 'coffre' || !path.startsWith(PAGES + sep)) return new Response(null, { status: 404 });
  try {
    return new Response(new Uint8Array(await readFile(path)), {
      headers: { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}

function createWindow(): void {
  // Without the "persist:" prefix, the session (cache, storage, blobs) stays in memory.
  const partition = 'coffre';
  const ses = session.fromPartition(partition, { cache: false });
  ses.protocol.handle('app', servePage);
  ses.webRequest.onBeforeRequest((details, done) => {
    const { protocol: scheme } = new URL(details.url);
    done({ cancel: !['app:', 'data:', 'blob:'].includes(scheme) });
  });
  ses.setPermissionRequestHandler((_contents, permission, done) => done(permission === 'fullscreen'));
  ses.setPermissionCheckHandler((_contents, permission) => permission === 'fullscreen');
  ses.setSpellCheckerEnabled(false);
  ses.on('will-download', (event) => event.preventDefault());

  window = new BrowserWindow({
    width: 1000,
    height: 720,
    minWidth: 380,
    minHeight: 480,
    show: false,
    icon: join(PAGES, 'icon-512.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => (window = null));
  void window.loadURL(`${ORIGIN}/`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const path = vaultIn(argv);
    if (window?.isMinimized()) window.restore();
    window?.focus();
    if (path) {
      launched = path;
      window?.webContents.send('launched');
    }
  });
  void app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    createWindow();
    const lock = () => window?.webContents.send('lock');
    powerMonitor.on('suspend', lock);
    powerMonitor.on('lock-screen', lock);
  });
  app.on('window-all-closed', () => app.quit());
}
