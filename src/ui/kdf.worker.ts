import { deriveRoot, type KdfParams } from '../core/kdf.ts';

self.onmessage = async (e: MessageEvent<{ password: string; params: KdfParams }>) => {
  try {
    self.postMessage({ root: await deriveRoot(e.data.password, e.data.params) });
  } catch (error) {
    self.postMessage({ error: (error as Error).message });
  }
};
