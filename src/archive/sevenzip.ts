import { VaultError } from '../core/errors.ts';
import { BlobSource, readAll, type Bytes, type Source } from '../core/source.ts';
import { MEMORY_LIMIT, normalizeItems, tooBig, type Archive, type AskPassword, type RawItem } from './archive.ts';

export type SevenZipRequest =
  | { kind: 'open'; name: string; data: Blob | Bytes; password: string }
  | { kind: 'read'; raw: string };

export type SevenZipReply =
  | { ok: true; items?: RawItem[]; data?: Bytes }
  | { ok: false; reason: 'password' | 'failed'; message: string };

export async function openSevenZip(name: string, source: Source, ask: AskPassword): Promise<Archive> {
  // A file picked by the user is read on demand. An archive stored in a vault goes through memory:
  // wrapping decrypted data in a Blob could make the browser write it to the disk.
  if (!(source instanceof BlobSource) && source.size > MEMORY_LIMIT) throw tooBig();
  const data = source instanceof BlobSource ? source.blob : await readAll(source);

  const worker = new Worker(new URL('./sevenzip.worker.ts', import.meta.url), { type: 'module' });
  let queue: Promise<unknown> = Promise.resolve();
  const request = (message: SevenZipRequest): Promise<SevenZipReply> => {
    const reply = queue.then(
      () =>
        new Promise<SevenZipReply>((resolve, reject) => {
          worker.onmessage = (e: MessageEvent<SevenZipReply>) => resolve(e.data);
          worker.onerror = (e) => reject(new Error(e.message || 'Lecture de l’archive impossible.'));
          worker.postMessage(message);
        }),
    );
    queue = reply.catch(() => {});
    return reply;
  };

  try {
    let reply = await request({ kind: 'open', name, data, password: '' });
    for (let retry = false; !reply.ok && reply.reason === 'password'; retry = true) {
      reply = await request({ kind: 'open', name, data, password: await ask(retry) });
    }
    if (!reply.ok) throw new VaultError('unsupported', reply.message);
    const items = normalizeItems(reply.items!);
    return {
      items: [...items.values()],
      async stream(path) {
        const item = items.get(path);
        if (item?.kind !== 'file') throw new VaultError('not-found', 'Fichier introuvable dans l’archive.');
        if ((item.size ?? 0) > MEMORY_LIMIT) throw tooBig();
        const read = await request({ kind: 'read', raw: item.raw });
        if (!read.ok) throw new VaultError('damaged', read.message);
        return new ReadableStream({
          start(controller) {
            controller.enqueue(read.data!);
            controller.close();
          },
        });
      },
      close: () => worker.terminate(),
    };
  } catch (error) {
    worker.terminate();
    throw error;
  }
}
