import { VaultError } from '../core/errors.ts';
import type { Field, Verdict } from './dialogs.ts';

const MIN_PASSWORD = 12;

export const WARNING = 'Personne ne pourra ouvrir le coffre sans ce mot de passe, et il ne peut pas être récupéré. Note-le en lieu sûr.';

/**
 * Someone with a thousand graphics cards tries about a million passwords per second, because of what Argon2id costs:
 * 40 bits last a few days, 55 bits centuries.
 */
const LEVELS: [bits: number, text: string][] = [
  [70, 'Excellent.'],
  [55, 'Bon.'],
  [40, 'Moyen : un ou deux mots de plus le rendraient solide.'],
  [0, 'Trop facile à deviner : ajoute des mots au hasard.'],
];

async function judge(password: string): Promise<Verdict | null> {
  // The lists of words are only loaded when a password is being chosen. Called with nothing first, which prepares them.
  const [{ entropy }, { words }] = await Promise.all([import('../core/entropy.ts'), import('../core/words.ts')]);
  if (!password) return null;
  const bits = Math.round(entropy(password, words));
  const at = LEVELS.findIndex(([from]) => bits >= from);
  return { text: `Entropie : environ ${bits} bits. ${LEVELS[at]![1]}`, level: LEVELS.length - 1 - at };
}

export const newPassword = (label: string, advice = ''): Field[] => [
  { name: 'password', label, kind: 'password', judge, hint: `Au moins ${MIN_PASSWORD} caractères.${advice}` },
  { name: 'again', label: 'Le même, encore une fois', kind: 'password' },
];

/** What is asked to create a vault, wherever it is saved. */
export const newVaultFields: Field[] = [
  ...newPassword('Mot de passe', ' Cinq ou six mots au hasard font un très bon mot de passe.'),
  { name: 'compress', label: 'Compresser les fichiers', kind: 'checkbox', hint: 'Utile pour les textes et les documents. Sans effet sur les photos et les vidéos.' },
];

export function checkPassword(password: string, again: string): void {
  if (password.length < MIN_PASSWORD) throw new VaultError('bad-name', `Il faut au moins ${MIN_PASSWORD} caractères.`);
  if (password !== again) throw new VaultError('bad-name', 'Les deux saisies sont différentes.');
}
