import { VaultError } from '../core/errors.ts';
import type { Kdf } from '../core/kdf.ts';
import type { Bytes } from '../core/source.ts';

/** Argon2id in a worker that lives for one computation: its memory goes away with it. */
export const kdf: Kdf = (password, params) =>
  new Promise<Bytes>((resolve, reject) => {
    const worker = new Worker(new URL('./kdf.worker.ts', import.meta.url), { type: 'module' });
    const fail = () =>
      reject(new VaultError('unsupported', 'Pas assez de mémoire pour vérifier le mot de passe. Ferme d’autres applications et réessaie.'));
    worker.onmessage = (e: MessageEvent<{ root?: Bytes; error?: string }>) => {
      worker.terminate();
      if (e.data.root) resolve(e.data.root);
      else fail();
    };
    worker.onerror = () => {
      worker.terminate();
      fail();
    };
    worker.postMessage({ password, params });
  });
