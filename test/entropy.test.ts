import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';
import { entropy } from '../src/core/entropy.ts';
import { words } from '../src/core/words.ts';

const bits = (password: string) => entropy(password, words);

test('entropy: what looks strong but is easy to guess stays low', () => {
  for (const password of [
    'Motdepasse2024!', 'M0tdep@sse2024', 'azertyuiop123', '123456789012', 'aaaaaaaaaaaaaaaaaaaa', 'Loris1990!!!!', 'jetaimemonamour',
    'Marseille13!!', 'abcdefghijkl', '14071789140789', 'soleil-soleil-soleil-soleil', 'motdepassemotdepasse', 'essapedtom21',
  ]) assert.ok(bits(password) < 40, `${password}: ${bits(password)}`);
});

test('entropy: words at random', () => {
  const four = bits('cheval agrafe pile correcte');
  assert.ok(four > 45 && four < 65, String(four));
  // Separators, capitals and accents bring little; one more word brings much.
  assert.ok(Math.abs(bits('chevalagrafepilecorrecte') - four) < 10);
  assert.ok(Math.abs(bits('Cheval-Agrafe-Pile-Correcte') - four) < 6);
  assert.ok(bits('cheval agrafe pile correcte moutarde') > four + 8);
  // In no list, but a dictionary has it.
  assert.ok(bits('trottinette') < 25);
  assert.equal(bits('ete hiver printemps'), bits('été hiver printemps'));
});

test('entropy: generated passwords are close to the exact value, never above', () => {
  const all = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).join('');
  for (const [length, kinds] of [[12, all], [20, all], [20, all.replace(/[^a-z0-9]/gi, '')], [12, '0123456789']] as const) {
    const exact = length * Math.log2(kinds.length);
    const found = Array.from({ length: 200 }, () => bits(Array.from({ length }, () => kinds[randomInt(kinds.length)]).join(''))).sort((a, b) => a - b);
    assert.ok(found.at(-1)! <= exact + 0.01, `${found.at(-1)} > ${exact}`);
    assert.ok(found[100]! > exact * 0.8, `${found[100]} << ${exact}`);
  }
});

test('entropy: nothing to say, and very long', () => {
  assert.equal(bits(''), 0);
  assert.ok(bits('🔑🗝️🔒') > 0);
  const start = performance.now();
  assert.ok(Number.isFinite(bits('xK9$'.repeat(5000))));
  assert.ok(performance.now() - start < 1000);
});
