import {
  ERR_INVALID_PASSWORD, Reader, ZipReader, configure, type FileEntry,
} from '@zip.js/zip.js/lib/zip-core-native.js';
import { VaultError, damaged } from '../core/errors.ts';
import type { Source } from '../core/source.ts';
import { normalizeItems, type Archive, type AskPassword, type RawItem } from './archive.ts';

// Its workers are created from a Blob, which our security policy forbids.
configure({ useWebWorkers: false });

const readable = (error: unknown) => {
  if (error instanceof VaultError) return error;
  return /unsupported|not supported/i.test((error as Error).message)
    ? new VaultError('unsupported', 'Cette archive utilise une méthode de compression qui n’est pas prise en charge.')
    : damaged('archive ZIP');
};

class SourceReader extends Reader<Source> {
  readonly #source: Source;
  constructor(source: Source) {
    super(source);
    this.#source = source;
    this.size = source.size;
  }
  override readUint8Array(index: number, length: number) {
    return this.#source.read(index, Math.min(index + length, this.size));
  }
}

export async function openZip(source: Source, ask: AskPassword): Promise<Archive> {
  const reader = new ZipReader(new SourceReader(source));
  const files = new Map<string, FileEntry>();
  const raw: RawItem[] = [];
  let i = 0;
  const entries = await reader.getEntries().catch((error) => {
    throw readable(error);
  });
  for (const entry of entries) {
    const key = String(i++);
    raw.push({
      kind: entry.directory ? 'dir' : 'file',
      path: entry.filename,
      mtime: entry.lastModDate?.getTime() ?? 0,
      size: entry.uncompressedSize,
      raw: key,
    });
    if (!entry.directory) files.set(key, entry);
  }
  const items = normalizeItems(raw);

  let password: string | undefined;
  const check = async (entry: FileEntry): Promise<void> => {
    let candidate = password;
    for (let retry = false; ; retry = true) {
      candidate ??= await ask(retry);
      try {
        await entry.getData(new WritableStream(), { password: candidate, checkPasswordOnly: true });
        password = candidate;
        return;
      } catch (error) {
        if ((error as Error).message !== ERR_INVALID_PASSWORD) throw readable(error);
        candidate = undefined;
      }
    }
  };

  return {
    items: [...items.values()],
    async stream(path) {
      const entry = files.get(items.get(path)?.raw ?? '');
      if (!entry) throw new VaultError('not-found', 'Fichier introuvable dans l’archive.');
      if (entry.encrypted) await check(entry);
      const stream = new TransformStream<Uint8Array, Uint8Array>();
      const { writable } = stream;
      entry.getData(writable, { password, checkSignature: true }).catch((error) => writable.abort(readable(error)).catch(() => {}));
      return stream.readable;
    },
    close() {
      password = undefined;
      void reader.close();
    },
  };
}
