/**
 * How many bits it takes to find a password, for someone who tries likely things first: known words and passwords,
 * names, dates, keyboard rows, repetitions. Length × kinds of characters only holds for what a generator made, and
 * flatters all the rest.
 *
 * The password is cut in pieces in every possible way; the cheapest one counts.
 */

const MAX_LENGTH = 256;
const MAX_WORD = 32;
/** A word that no list has: a large dictionary has it, further away when it is long. */
const UNKNOWN_WORD = 15;
/** Letters that make no word but could be a name or an invention: about this much choice for each. */
const UNKNOWN_LETTER = 3.3;

const ROWS = ['azertyuiop', 'qsdfghjklm', 'wxcvbn', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'qwertzuiop', '1234567890', '&é"\'(-è_çà'];
const LOOKALIKES: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's', '!': 'i', '€': 'e' };

export interface Words {
  /** Bits needed to find each word. */
  known: ReadonlyMap<string, number>;
  /** Every sequence of three letters found in them. */
  usual: ReadonlySet<string>;
}

/** Same length as the original: without case nor accents. */
export const fold = (text: string) =>
  Array.from({ length: text.length }, (_, i) => (/[\ud800-\udfff]/.test(text[i]!) ? text[i]! : text[i]!.normalize('NFD')[0]!.toLowerCase()[0]!)).join('');

/** Something one could say, not the output of a generator. */
const isPronounceable = (folded: string) => /^\p{L}+$/u.test(folded) && /[aeiouy]/.test(folded) && !/[bcdfghjklmnpqrstvwxz]{5}/.test(folded);
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

const looksLikeWord = (folded: string, { usual }: Words) => {
  for (let i = 0; i + 3 <= folded.length; i++) if (!usual.has(folded.slice(i, i + 3))) return false;
  return true;
};

/** Bits of one character picked at random among the kinds that the password uses. */
function characterBits(password: string): number {
  if (/^([0-9a-f]+|[0-9A-F]+)$/.test(password) && /\d/.test(password)) return Math.log2(/[a-f]/i.test(password) ? 16 : 10);
  let kinds = 0;
  if (/[a-z]/.test(password)) kinds += 26;
  if (/[A-Z]/.test(password)) kinds += 26;
  if (/\d/.test(password)) kinds += 10;
  if (/[!-/:-@[-`{-~]/.test(password)) kinds += 32;
  if (password.includes(' ')) kinds += 1;
  if (/[^ -~]/.test(password)) kinds += 40;
  return Math.log2(kinds);
}

/** Capitals: nothing original in the first letter or in all of them. */
function capitalBits(text: string): number {
  const capitals = count(text, /\p{Lu}/gu);
  if (capitals === 0) return 0;
  if (capitals === count(text, /\p{L}/gu) || (capitals === 1 && /^\p{Lu}/u.test(text))) return 1;
  let ways = 1;
  for (let i = 0; i < capitals; i++) ways = (ways * (text.length - i)) / (i + 1);
  return 1 + Math.log2(ways);
}

function wordBits(text: string, folded: string, words: Words): number {
  let best = Infinity;
  const consider = (word: string, extra: number) => {
    const known = words.known.get(word);
    if (known !== undefined) best = Math.min(best, Math.max(1, known) + extra);
  };
  consider(folded, 0);
  consider([...folded].reverse().join(''), 1);
  // "m0tdep@sse": some letters replaced by what looks like them.
  if (/\p{L}/u.test(folded)) {
    let replaced = 0;
    const plain = folded.replace(/[013457@$!€]/g, (c) => (replaced++, LOOKALIKES[c]!));
    if (replaced) {
      consider(plain, replaced);
      if (folded.includes('1')) consider(folded.replace(/[013457@$!€]/g, (c) => (c === '1' ? 'l' : LOOKALIKES[c]!)), replaced);
    }
  }
  const capitals = capitalBits(text);
  if (folded.length >= 4 && capitals <= 1) {
    if (looksLikeWord(folded, words)) best = Math.min(best, UNKNOWN_WORD + folded.length - 4);
    else if (isPronounceable(folded)) best = Math.min(best, Math.max(UNKNOWN_WORD, folded.length * UNKNOWN_LETTER));
  }
  return best + capitals;
}

function digitBits(digits: string): number {
  const free = digits.length * Math.log2(10);
  if (/^(19\d\d|20[0-4]\d)$/.test(digits)) return 7;
  const day = '(0[1-9]|[12]\\d|3[01])';
  const month = '(0[1-9]|1[0-2])';
  const year = '((19|20)?\\d\\d)';
  if (new RegExp(`^(${day}${month}${year}|${month}${day}${year}|${year}${month}${day})$`).test(digits)) return Math.min(free, 16);
  return free;
}

/** "abcdef", "7654", "azerty": a start, a direction and a length. */
function isRow(folded: string): boolean {
  const step = folded.charCodeAt(1) - folded.charCodeAt(0);
  if (Math.abs(step) === 1 && [...folded].every((_, i) => i === 0 || folded.charCodeAt(i) - folded.charCodeAt(i - 1) === step)) return true;
  const back = [...folded].reverse().join('');
  return ROWS.some((row) => row.includes(folded) || row.includes(back));
}

export function entropy(password: string, words: Words): number {
  const text = password.normalize('NFC').slice(0, MAX_LENGTH);
  if (!text) return 0;
  const folded = fold(text);
  const any = characterBits(text);
  const best = [0];
  const seen = new Set<string>();

  for (let end = 1; end <= text.length; end++) {
    const last = text[end - 1]!;
    let one = any;
    if (/[ \-_.,;:/'’]/.test(last) && /[\p{L}\d]/u.test(text[end - 2] ?? '') && /[\p{L}\d]/u.test(text[end] ?? '')) {
      // Between two words: the first one is a choice, the others follow.
      one = seen.has(last) ? 0 : 3;
      seen.add(last);
    } else if (/[!.?*@#$]/.test(last) && end === text.length) one = Math.min(one, 3); // the usual final "!"
    let bits = best[end - 1]! + one;

    for (let start = Math.max(0, end - MAX_WORD); start < end - 1; start++) {
      const piece = folded.slice(start, end);
      const from = best[start]!;
      if (from >= bits) continue;
      const alone = !/\p{L}/u.test(folded[start - 1] ?? '') && !/\p{L}/u.test(folded[end] ?? '');
      if (piece.length >= 3 || alone) bits = Math.min(bits, from + wordBits(text.slice(start, end), piece, words));
      if (/^\d+$/.test(piece)) bits = Math.min(bits, from + digitBits(piece));
      if (piece.length >= 3 && isRow(piece)) bits = Math.min(bits, from + 6 + Math.log2(piece.length) + capitalBits(text.slice(start, end)));
    }
    // Something already there, once more, however long.
    for (let start = 1; start <= end - 3; start++) {
      if (folded.indexOf(folded.slice(start, end)) < start) bits = Math.min(bits, best[start]! + 2 + Math.log2(start));
    }
    best.push(bits);
  }
  return best[text.length]!;
}
