import { looksLikeArchive, openArchive, type AskPassword } from '../archive/archive.ts';
import { EditableVault, type NewFile } from '../core/editor.ts';
import { VaultError } from '../core/errors.ts';
import { checkName, cleanPath, isInside, join, nameOf, parentOf } from '../core/paths.ts';
import { BlobSource, type Source } from '../core/source.ts';
import { Vault } from '../core/vault.ts';
import { archiveCollection, vaultCollection, type Collection, type Item } from './collection.ts';
import { desktop, storedFile, type OpenedFile } from './desktop.ts';
import { closeAllDialogs, confirm, form, isCancel, isWorking, menu, notify, withProgress } from './dialogs.ts';
import { formatDate, formatSize, h, icon, plural } from './dom.ts';
import { exportFile, exportFolder } from './export.ts';
import { kdf } from './kdf.ts';
import { iconOf, kindOf, preview, type View } from './viewer.ts';

const LOCK_AFTER = 5 * 60_000;
const MIN_PASSWORD = 12;

/** Where the container comes from; kept while locked, so that it can be unlocked again. */
type Origin = { name: string; blob: File } | { name: string; stored: OpenedFile };

type Screen = { kind: 'folder'; collection: Collection; dir: string } | { kind: 'file'; collection: Collection; path: string };

let locked: Origin | null = null;
/** Screens from the root of the vault to the current one, mirrored in the browser history (as numbers only). */
let screens: Screen[] = [];
let view: View | null = null;

const root = document.getElementById('app')!;
const toast = h('p', { className: 'toast', role: 'status' });
document.body.append(toast);
let toastTimer = 0;

function say(message: string): void {
  toast.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.textContent = ''), 8000);
}

/** Runs something started by the user and shows what goes wrong. */
async function attempt(work: () => unknown): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (isCancel(error)) return;
    if (!(error instanceof VaultError)) console.error((error as Error).name);
    await notify('Ça n’a pas fonctionné', readable(error as Error));
  }
}

function readable(error: Error): string {
  if (error instanceof VaultError) return error.message;
  if (error.name === 'NotReadableError' || error.name === 'NotFoundError') {
    return 'Le fichier a été modifié, déplacé ou retiré depuis son ouverture. Ouvre-le à nouveau.';
  }
  // Errors coming from the desktop process carry a technical prefix.
  return error.message.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '');
}

const pickFiles = (options: Partial<HTMLInputElement>): Promise<File[]> =>
  new Promise((resolve) => {
    const input = h('input', { type: 'file', ...options });
    input.onchange = () => resolve([...(input.files ?? [])]);
    input.oncancel = () => resolve([]);
    input.click();
  });

// ─── Opening and locking ────────────────────────────────────────────────────

const isVault = async (source: Source) => String.fromCharCode(...(await source.read(0, Math.min(6, source.size)))) === 'COFFRE';

async function openFile(file: File): Promise<void> {
  const source = new BlobSource(file);
  if (await isVault(source)) {
    const stored = await desktop?.dropped(file);
    return unlock(stored ? { name: file.name, stored } : { name: file.name, blob: file });
  }
  if (!looksLikeArchive(file.name)) {
    throw new VaultError('not-a-vault', 'Ce fichier n’est ni un coffre, ni une archive (ZIP, 7z, RAR, TAR…).');
  }
  const collection = await openArchiveFrom(file.name, source);
  reset();
  enter({ kind: 'folder', collection, dir: '' });
}

const askArchivePassword: AskPassword = (retry) =>
  form({
    title: 'Archive protégée',
    intro: retry ? 'Mot de passe incorrect.' : undefined,
    fields: [{ name: 'password', label: 'Mot de passe de l’archive', kind: 'password' }],
    action: 'Ouvrir',
    submit: ({ password }) => password!,
  });

const openArchiveFrom = async (name: string, source: Source): Promise<Collection> =>
  archiveCollection(name, await openArchive(name, source, askArchivePassword));

async function unlock(origin: Origin): Promise<void> {
  reset();
  locked = origin;
  render();
  const vault = await form({
    title: `Ouvrir « ${origin.name} »`,
    fields: [{ name: 'password', label: 'Mot de passe', kind: 'password' }],
    action: 'Déverrouiller',
    async submit({ password }): Promise<Vault> {
      if (!('stored' in origin)) return Vault.open(new BlobSource(origin.blob), password!, kdf);
      origin.stored = await desktop!.reopen(origin.stored.id);
      try {
        return await EditableVault.open(storedFile(desktop!, origin.stored), password!, kdf);
      } catch (error) {
        await desktop!.close(origin.stored.id);
        throw error;
      }
    },
  });
  enter({ kind: 'folder', collection: vaultCollection(origin.name, vault), dir: '' });
  if (vault.recovered) {
    await notify(
      'Version précédente ouverte',
      'La dernière version de ce coffre est incomplète : enregistrement interrompu, copie partielle ou fichier abîmé. Vérifie ce qu’il contient.',
    );
  }
}

async function createVault(): Promise<EditableVault> {
  const { vault, stored } = await form({
    title: 'Créer un coffre',
    intro: 'Personne ne pourra ouvrir le coffre sans ce mot de passe, et il ne peut pas être récupéré. Note-le en lieu sûr.',
    fields: [
      { name: 'password', label: 'Mot de passe', kind: 'password', hint: `Au moins ${MIN_PASSWORD} caractères. Cinq ou six mots au hasard font un très bon mot de passe.` },
      { name: 'again', label: 'Le même, encore une fois', kind: 'password' },
      { name: 'compress', label: 'Compresser les fichiers', kind: 'checkbox', hint: 'Utile pour les textes et les documents. Sans effet sur les photos et les vidéos.' },
    ],
    action: 'Choisir l’emplacement…',
    async submit({ password, again, compress }) {
      checkPassword(password!, again!);
      const stored = await desktop!.pickNewVault('Mon coffre.coffre');
      if (!stored) throw new VaultError('aborted', 'Choisis où enregistrer le coffre.');
      return { stored, vault: await EditableVault.create(storedFile(desktop!, stored), password!, { compress: compress === 'on' }, kdf) };
    },
  });
  reset();
  locked = { name: stored.name, stored };
  enter({ kind: 'folder', collection: vaultCollection(stored.name, vault), dir: '' });
  return vault;
}

function checkPassword(password: string, again: string): void {
  if (password.length < MIN_PASSWORD) throw new VaultError('bad-name', `Il faut au moins ${MIN_PASSWORD} caractères.`);
  if (password !== again) throw new VaultError('bad-name', 'Les deux saisies sont différentes.');
}

/** Forgets the keys and everything that was displayed. The container itself is always up to date on the disk. */
function reset(): void {
  if (screens.length > 1) history.go(1 - screens.length);
  forget();
}

function forget(): void {
  view?.close();
  view = null;
  closeAllDialogs();
  for (const c of new Set(screens.map((s) => s.collection))) c.close();
  screens = [];
  if (locked && 'stored' in locked) void desktop!.close(locked.stored.id);
  toast.textContent = '';
}

let lockWhenDone = false;

function lock(): void {
  lockWhenDone = isWorking();
  if (screens.length === 0 || lockWhenDone) return;
  reset();
  render();
}

let lastActivity = Date.now();
for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']) {
  addEventListener(type, () => (lastActivity = Date.now()), { passive: true, capture: true });
}
const checkIdle = () => {
  if (isWorking()) lastActivity = Date.now();
  else if (lockWhenDone) lock();
  else if (view?.playing()) lastActivity = Date.now();
  else if (Date.now() - lastActivity > LOCK_AFTER) lock();
};
setInterval(checkIdle, 5_000);
desktop?.onLock(lock);

// Phones keep a picture of the page for their list of open applications.
const cover = (on: boolean) => document.documentElement.classList.toggle('covered', on);
document.addEventListener('visibilitychange', () => {
  cover(document.hidden);
  checkIdle();
});
if (matchMedia('(pointer: coarse)').matches) {
  addEventListener('blur', () => cover(true));
  addEventListener('focus', () => cover(false));
}
// Browsers keep the page in memory for a while after leaving it.
addEventListener('pagehide', () => {
  forget();
  render();
});

// ─── Navigation ─────────────────────────────────────────────────────────────

function enter(screen: Screen): void {
  screens.push(screen);
  toast.textContent = '';
  const n = screens.length - 1;
  // Never a name in there: the history is saved on the disk.
  if (n === 0) history.replaceState(0, '');
  else history.pushState(n, '');
  render();
}

const goTo = (n: number) => {
  if (n < screens.length - 1) history.go(n - screens.length + 1);
};

addEventListener('popstate', (e) => {
  const n = Number(e.state ?? 0);
  if (n >= screens.length - 1) return;
  const removed = screens.splice(n + 1);
  const kept = new Set(screens.map((s) => s.collection));
  for (const c of new Set(removed.map((s) => s.collection))) if (!kept.has(c)) c.close();
  closeAllDialogs();
  render();
});

async function openItem(collection: Collection, item: Item): Promise<void> {
  if (item.kind === 'dir') return enter({ kind: 'folder', collection, dir: item.path });
  if (kindOf(item.path) === 'archive') {
    const inner = await withProgress('Ouverture…', async () => openArchiveFrom(nameOf(item.path), await collection.source(item.path)), false);
    return enter({ kind: 'folder', collection: inner, dir: '' });
  }
  enter({ kind: 'file', collection, path: item.path });
}

// ─── Changes ────────────────────────────────────────────────────────────────

async function addFiles(vault: EditableVault, files: NewFile[], total: number, done: string): Promise<void> {
  if (files.length === 0) return;
  const added = await withProgress(`Ajout de ${plural(files.length, 'fichier')}…`, ({ signal, report }) =>
    vault.add(files, { signal, onProgress: (bytes, path) => report(bytes / (total || 1), nameOf(path)) }),
  );
  render();
  say(`${plural(added.length, 'fichier ajouté', 'fichiers ajoutés')}. ${done}`);
}

function addFromDisk(vault: EditableVault, dir: string, files: { file: File; path: string }[]): Promise<void> {
  return addFiles(
    vault,
    files.flatMap(({ file, path }) => {
      const clean = cleanPath(path);
      return clean ? [{ path: join(dir, clean), mtime: file.lastModified, open: () => file.stream() }] : [];
    }),
    files.reduce((sum, { file }) => sum + file.size, 0),
    'Les originaux sont toujours en clair sur l’ordinateur : supprime-les si tu n’en as plus besoin.',
  );
}

async function importArchive(archive: Collection, vault: EditableVault, dir: string): Promise<void> {
  const items = archive.items().filter((i) => i.kind === 'file');
  await addFiles(
    vault,
    items.map((i) => ({ path: join(dir, i.path), mtime: i.mtime, open: () => archive.stream(i.path) })),
    items.reduce((sum, i) => sum + (i.size ?? 0), 0),
    'L’archive d’origine n’a pas été modifiée.',
  );
}

async function droppedFiles(data: DataTransfer): Promise<{ file: File; path: string }[]> {
  const out: { file: File; path: string }[] = [];
  const visit = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((ok, ko) => (entry as FileSystemFileEntry).file(ok, ko));
      out.push({ file, path: entry.fullPath });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      // Returns the content in several batches.
      const batch = await new Promise<FileSystemEntry[]>((ok, ko) => reader.readEntries(ok, ko));
      if (batch.length === 0) return;
      for (const e of batch) await visit(e);
    }
  };
  for (const entry of [...data.items].map((i) => i.webkitGetAsEntry())) if (entry) await visit(entry);
  return out;
}

const renameItem = (vault: EditableVault, item: Item) =>
  form({
    title: `Renommer « ${nameOf(item.path)} »`,
    fields: [{ name: 'name', label: 'Nouveau nom', value: nameOf(item.path) }],
    action: 'Renommer',
    submit: ({ name }) => vault.move(item.path, join(parentOf(item.path), checkName(name!))),
  });

const moveItem = (vault: EditableVault, item: Item) => {
  const dirs = vault
    .entries()
    .filter((e) => e.kind === 'dir' && e.path !== item.path && !isInside(e.path, item.path))
    .map((e) => e.path)
    .sort((a, b) => a.localeCompare(b, 'fr'));
  return form({
    title: `Déplacer « ${nameOf(item.path)} »`,
    fields: [{
      name: 'dir', label: 'Vers le dossier', kind: 'select', value: parentOf(item.path),
      options: [{ value: '', label: 'Racine du coffre' }, ...dirs.map((d) => ({ value: d, label: d }))],
    }],
    action: 'Déplacer',
    submit: ({ dir }) => vault.move(item.path, join(dir!, nameOf(item.path))),
  });
};

const compact = (vault: EditableVault) =>
  withProgress('Nettoyage du coffre…', ({ report }) => vault.compact((done, total) => report(done / (total || 1), formatSize(done))), false);

async function removeItem(vault: EditableVault, item: Item): Promise<void> {
  const what = item.kind === 'dir' ? `le dossier « ${nameOf(item.path)} » et tout son contenu` : `« ${nameOf(item.path)} »`;
  await confirm('Supprimer définitivement ?', `Tu vas supprimer ${what}. Il n’y a pas de corbeille.`, 'Supprimer', true);
  await vault.remove([item.path]);
  if (vault.shouldCompact) await compact(vault);
}

const changePassword = (vault: EditableVault) =>
  form({
    title: 'Changer le mot de passe',
    intro: 'Les copies déjà faites de ce coffre gardent l’ancien mot de passe.',
    fields: [
      { name: 'current', label: 'Mot de passe actuel', kind: 'password' },
      { name: 'password', label: 'Nouveau mot de passe', kind: 'password', hint: `Au moins ${MIN_PASSWORD} caractères.` },
      { name: 'again', label: 'Le même, encore une fois', kind: 'password' },
    ],
    action: 'Changer',
    async submit({ current, password, again }) {
      checkPassword(password!, again!);
      await vault.changePassword(current!, password!, kdf);
      say('Mot de passe changé.');
    },
  });

/** Applies a change, then shows the result. */
const change = (work: () => Promise<unknown>) => attempt(() => work().finally(render));

// ─── Screens ────────────────────────────────────────────────────────────────

const button = (label: string, name: Parameters<typeof icon>[0], run: () => unknown, className = '') => {
  const b = h('button', { className, title: label }, icon(name), h('span', null, label));
  b.onclick = () => void attempt(run);
  return b;
};

function render(): void {
  view?.close();
  view = null;
  const screen = screens.at(-1);
  document.body.dataset.screen = screen?.kind ?? 'home';
  if (!screen) root.replaceChildren(home());
  else if (screen.kind === 'folder') root.replaceChildren(...folder(screen));
  else root.replaceChildren(...file(screen));
}

function home(): HTMLElement {
  const box = h('main', { className: 'home' }, h('img', { src: 'icon.svg', alt: '', width: 72, height: 72 }), h('h1', null, 'Coffre'));
  const origin = locked;
  if (origin) {
    box.append(
      h('p', null, h('strong', null, origin.name), ' est verrouillé.'),
      button('Déverrouiller', 'lock', () => unlock(origin), 'primary'),
    );
  }
  const openAny = async (accept: string) => {
    const [file] = await pickFiles({ accept });
    if (file) await openFile(file);
  };
  if (desktop) {
    box.append(
      button('Ouvrir un coffre', 'folder', async () => {
        const stored = await desktop!.pickVault();
        if (stored) await unlock({ name: stored.name, stored });
      }, origin ? '' : 'primary'),
      button('Créer un coffre', 'plus', createVault),
      button('Ouvrir une archive', 'archive', () => openAny('.zip,.7z,.rar,.tar,.tgz,.gz,.bz2,.xz,.cab,.iso')),
    );
  } else {
    box.append(
      // No filter: phones grey out the types they do not know.
      button('Ouvrir un coffre ou une archive', 'folder', () => openAny(''), origin ? '' : 'primary'),
      h('p', { className: 'note' }, 'Le fichier reste sur cet appareil et s’ouvre en mémoire. Pour créer ou modifier un coffre, utilise l’application Windows ou Linux.'),
    );
  }
  return box;
}

const byName = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });
const inOrder = (a: Item, b: Item) =>
  a.kind === b.kind ? byName.compare(nameOf(a.path), nameOf(b.path)) : a.kind === 'dir' ? -1 : 1;

const itemsIn = (collection: Collection, dir: string) =>
  collection.items().filter((i) => parentOf(i.path) === dir).sort(inOrder);

function folder({ collection, dir }: Extract<Screen, { kind: 'folder' }>): HTMLElement[] {
  const vault = collection.editable;
  const items = itemsIn(collection, dir);
  const isRoot = screens.length === 1;
  const owner = screens[0]!.collection.editable;

  const addMenu = () =>
    menu('Ajouter', [
      { label: 'Des fichiers', icon: 'file', run: async () => addFromDisk(vault!, dir, (await pickFiles({ multiple: true })).map((file) => ({ file, path: file.name }))) },
      { label: 'Un dossier', icon: 'folder', run: async () => addFromDisk(vault!, dir, (await pickFiles({ webkitdirectory: true })).map((file) => ({ file, path: file.webkitRelativePath }))) },
      {
        label: 'Un nouveau dossier vide', icon: 'plus',
        run: async () => {
          await form({
            title: 'Nouveau dossier',
            fields: [{ name: 'name', label: 'Nom', value: 'Nouveau dossier' }],
            action: 'Créer',
            submit: ({ name }) => vault!.makeDir(join(dir, checkName(name!))),
          });
          render();
        },
      },
    ]);

  const vaultMenu = () =>
    menu(collection.name, [
      vault && {
        label: vault.compress ? 'Ne plus compresser les ajouts' : 'Compresser les prochains ajouts',
        run: async () => {
          await vault.setCompress(!vault.compress);
          say(vault.compress ? 'Les prochains fichiers ajoutés seront compressés.' : 'Les prochains fichiers ajoutés ne seront pas compressés.');
        },
      },
      vault && { label: 'Changer le mot de passe', icon: 'lock', run: () => changePassword(vault) },
      vault && vault.garbage > 1e6 && { label: `Récupérer ${formatSize(vault.garbage)} inutilisés`, run: () => compact(vault) },
      { label: 'Tout exporter en clair', icon: 'save', run: () => exportFolder(collection, '') },
    ]);

  const importButton = () =>
    button('Mettre dans un coffre', 'plus', async () => {
      if (owner) {
        // An archive opened from the vault: next to it, in a folder of its own.
        const here = screens[0] as Extract<Screen, { kind: 'folder' }>;
        const last = screens.findLast((s): s is Extract<Screen, { kind: 'folder' }> => s.kind === 'folder' && s.collection === here.collection)!;
        const target = join(last.dir, checkName(collection.name.replace(/(\.tar)?\.\w+$/i, '') || 'Archive'));
        await importArchive(collection, owner, target);
        goTo(screens.indexOf(last));
      } else {
        // reset() closes what is on screen, so the archive is set aside first.
        if (screens.length > 1) history.go(1 - screens.length);
        const [screen] = screens.splice(0);
        try {
          await importArchive(collection, await createVault(), '');
        } catch (error) {
          if (screens.length === 0) enter(screen!);
          throw error;
        }
        collection.close();
      }
    }, 'primary');

  const bar = h('header', null,
    !isRoot && button('Retour', 'back', () => history.back(), 'icon'),
    breadcrumb(),
    h('div', { className: 'tools' },
      vault && button('Ajouter', 'plus', addMenu, 'primary'),
      desktop && !vault && importButton(),
      desktop && button('Plus d’actions', 'more', vaultMenu, 'icon'),
      button(screens[0]!.collection.kind === 'vault' ? 'Verrouiller' : 'Fermer', 'lock', lock),
    ),
  );

  const main = h('main', { className: 'folder' });
  if (items.length === 0) {
    main.append(h('p', { className: 'empty' }, vault ? 'Rien ici pour l’instant. Ajoute des fichiers, ou dépose-les dans cette fenêtre.' : 'Ce dossier est vide.'));
  } else {
    main.append(h('ul', null, ...items.map((item) => row(collection, item))));
    const count = items.filter((i) => i.kind === 'file');
    if (count.length) main.append(h('p', { className: 'total' }, `${plural(count.length, 'fichier')}, ${formatSize(count.reduce((s, i) => s + (i.size ?? 0), 0))}`));
  }
  return [bar, main];
}

function breadcrumb(): HTMLElement {
  const nav = h('nav', { aria: { label: 'Emplacement' } });
  screens.forEach((s, i) => {
    const label = s.kind === 'folder' && s.dir === '' ? s.collection.name : nameOf(s.kind === 'folder' ? s.dir : s.path);
    if (i === screens.length - 1) nav.append(h('h1', null, label));
    else {
      const link = h('button', { textContent: label });
      link.onclick = () => goTo(i);
      nav.append(link, h('span', { aria: { hidden: 'true' } }, '›'));
    }
  });
  return nav;
}

function row(collection: Collection, item: Item): HTMLElement {
  const name = nameOf(item.path);
  const vault = collection.editable;
  const main = h('button', { className: 'open' },
    icon(item.kind === 'dir' ? 'folder' : iconOf(name)),
    h('span', { className: 'name' }, name),
    h('span', { className: 'meta' }, item.kind === 'file' ? formatSize(item.size ?? 0) : ''),
    h('span', { className: 'meta date' }, formatDate(item.mtime)),
  );
  main.onclick = () => void attempt(() => openItem(collection, item));
  const more = h('button', { className: 'icon', title: `Actions pour ${name}` }, icon('more'), h('span', null, `Actions pour ${name}`));
  more.onclick = () =>
    void attempt(() =>
      menu(name, [
        { label: 'Ouvrir', icon: item.kind === 'dir' ? 'folder' : iconOf(name), run: () => openItem(collection, item) },
        item.kind === 'file' && { label: 'Exporter en clair', icon: 'save', run: () => exportFile(collection, item) },
        item.kind === 'dir' && desktop && { label: 'Exporter en clair', icon: 'save', run: () => exportFolder(collection, item.path) },
        vault && { label: 'Renommer', run: () => change(() => renameItem(vault, item)) },
        vault && { label: 'Déplacer', run: () => change(() => moveItem(vault, item)) },
        vault && { label: 'Supprimer', danger: true, run: () => change(() => removeItem(vault, item)) },
      ]),
    );
  return h('li', null, main, more);
}

function file(screen: Extract<Screen, { kind: 'file' }>): HTMLElement[] {
  const { collection, path } = screen;
  const siblings = itemsIn(collection, parentOf(path)).filter((i) => i.kind === 'file' && kindOf(i.path) !== 'archive');
  const at = siblings.findIndex((i) => i.path === path);
  const item = siblings[at]!;
  const show = (offset: number) => {
    const next = siblings[at + offset];
    if (!next) return;
    screen.path = next.path;
    render();
  };
  const step = (label: string, name: 'back' | 'next', offset: number) => {
    const b = button(label, name, () => show(offset), 'icon');
    b.disabled = !siblings[at + offset];
    return b;
  };
  const stage = h('main', { className: 'stage' }, h('p', { className: 'note', role: 'status' }, 'Déchiffrement…'));
  const bar = h('header', null,
    button('Retour', 'back', () => history.back(), 'icon'),
    h('h1', null, nameOf(path)),
    h('div', { className: 'tools' },
      siblings.length > 1 && step('Fichier précédent', 'back', -1),
      siblings.length > 1 && step('Fichier suivant', 'next', 1),
      button('Exporter', 'save', () => exportFile(collection, item)),
    ),
  );

  void (async () => {
    // The user may have left before the end.
    const current = () => screens.at(-1) === screen && screen.path === path && stage.isConnected;
    try {
      const opened = await preview(path, await collection.source(path));
      if (!current()) return opened.close();
      view = opened;
      stage.replaceChildren(opened.element);
    } catch (error) {
      if (!current()) return;
      if (isCancel(error)) return history.back();
      stage.replaceChildren(h('div', { className: 'note', role: 'alert' },
        h('p', null, readable(error as Error)),
        button('Exporter en clair', 'save', () => exportFile(collection, item)),
      ));
    }
  })();
  return [bar, stage];
}

addEventListener('keydown', (e) => {
  if (screens.at(-1)?.kind !== 'file' || document.querySelector('dialog[open]')) return;
  if (e.target instanceof HTMLMediaElement) return; // arrows move inside the video
  if (e.key === 'Escape') history.back();
  const step = { ArrowLeft: 'Fichier précédent', ArrowRight: 'Fichier suivant' }[e.key];
  if (step) root.querySelector<HTMLButtonElement>(`header button[title="${step}"]`)?.click();
});

// ─── Drag and drop ──────────────────────────────────────────────────────────

addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  if (!e.dataTransfer?.files.length || document.querySelector('dialog[open]')) return;
  const data = e.dataTransfer;
  const [first] = data.files;
  const screen = screens.at(-1);
  void attempt(async () => {
    if (screen?.kind === 'folder' && screen.collection.editable) {
      await addFromDisk(screen.collection.editable, screen.dir, await droppedFiles(data));
    } else if (!screen) {
      await openFile(first!);
    }
  });
});

// ─── Start ──────────────────────────────────────────────────────────────────

const openLaunched = () =>
  attempt(async () => {
    const stored = await desktop!.launched();
    if (stored && !isWorking()) await unlock({ name: stored.name, stored });
  });

if (!globalThis.crypto?.subtle) {
  root.replaceChildren(h('main', { className: 'home' }, h('p', null, 'Cette page doit être ouverte en HTTPS : sans cela, le navigateur bloque le chiffrement.')));
} else {
  render();
  if (desktop) {
    desktop.onLaunched(() => void openLaunched());
    void openLaunched();
  } else if (import.meta.env.PROD) {
    void navigator.serviceWorker?.register('sw.js');
  }
}
