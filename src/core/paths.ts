import { VaultError } from './errors.ts';

// Paths use "/" and never start or end with it. "" is the root.

export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
export const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
export const isInside = (path: string, dir: string) => dir === '' || path.startsWith(`${dir}/`);

export function isValidPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 4096 &&
    path.split('/').every((s) => s !== '' && s !== '.' && s !== '..' && !/[\0\\]/.test(s))
  );
}

/** Turns an untrusted path (archive entry, dropped folder…) into a valid one, or null when nothing is left. */
export function cleanPath(path: string): string | null {
  const clean = path
    .normalize('NFC')
    .replace(/\\/g, '/')
    .replace(/\0/g, '')
    .split('/')
    .filter((s) => s !== '' && s !== '.' && s !== '..')
    .join('/');
  return isValidPath(clean) ? clean : null;
}

export function checkName(name: string): string {
  const clean = name.trim().normalize('NFC');
  if (clean.includes('/') || !isValidPath(clean)) {
    throw new VaultError('bad-name', 'Ce nom n’est pas utilisable. Évite « / » et « \\ ».');
  }
  return clean;
}

/** "photo.jpg" → "photo (2).jpg" until `taken` says no. */
export function freePath(path: string, taken: (path: string) => boolean): string {
  if (!taken(path)) return path;
  const dir = parentOf(path);
  const name = nameOf(path);
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 2; ; i++) {
    const candidate = join(dir, `${stem} (${i})${ext}`);
    if (!taken(candidate)) return candidate;
  }
}
