import { VaultError } from '../core/errors.ts';
import type { Field } from './dialogs.ts';

const MIN_PASSWORD = 12;

export const WARNING = 'Personne ne pourra ouvrir le coffre sans ce mot de passe, et il ne peut pas être récupéré. Note-le en lieu sûr.';

export const newPassword = (label: string, advice = ''): Field[] => [
  { name: 'password', label, kind: 'password', hint: `Au moins ${MIN_PASSWORD} caractères.${advice}` },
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
