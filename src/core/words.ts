import diceware from '@zxcvbn-ts/language-common/dist/diceware.json.mjs';
import passwords from '@zxcvbn-ts/language-common/dist/passwords.json.mjs';
import common from '@zxcvbn-ts/language-fr/dist/commonWords.json.mjs';
import firstNames from '@zxcvbn-ts/language-fr/dist/firstnames.json.mjs';
import lastNames from '@zxcvbn-ts/language-fr/dist/lastnames.json.mjs';
import { fold, type Words } from './entropy.ts';

const known = new Map<string, number>();
const usual = new Set<string>();

// A word costs its rank in its list, or the length of the list when it has no order.
for (const [list, ranked] of [[passwords, true], [common, true], [firstNames, false], [lastNames, false], [diceware, false]] as const) {
  list.forEach((word, i) => {
    const bits = Math.log2((ranked ? i : list.length) + 1);
    const key = fold(word);
    if (bits < (known.get(key) ?? Infinity)) known.set(key, bits);
    if (list !== passwords) for (let at = 0; at + 3 <= key.length; at++) usual.add(key.slice(at, at + 3));
  });
}

export const words: Words = { known, usual };
