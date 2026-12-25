import type { Bytes } from './source.ts';
import { damaged } from './errors.ts';

type ByteTransform = { readable: ReadableStream<Uint8Array>; writable: WritableStream<BufferSource> };

/**
 * Runs bytes through a native (de)compression stream, entirely in memory.
 * No Blob or Response on purpose: browsers may store those on disk.
 */
async function run(data: Bytes, transform: ByteTransform, limit: number): Promise<Bytes | null> {
  const writer = transform.writable.getWriter();
  const fed = writer.write(data).then(() => writer.close());
  fed.catch(() => {}); // the same error comes out of the reader
  const reader = transform.readable.getReader();
  const out = new Uint8Array(limit);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out.subarray(0, size);
    if (size + value.length > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    out.set(value, size);
    size += value.length;
  }
}

/** Returns null when compressing does not make the data smaller. */
export const deflate = (data: Bytes): Promise<Bytes | null> =>
  data.length === 0
    ? Promise.resolve(null)
    : run(data, new CompressionStream('deflate-raw') as ByteTransform, data.length - 1);

export async function inflate(data: Bytes, expected: number): Promise<Bytes> {
  let out: Bytes | null = null;
  try {
    out = await run(data, new DecompressionStream('deflate-raw') as ByteTransform, expected);
  } catch {
    // reported below
  }
  if (out?.length !== expected) throw damaged('bloc compressé');
  return out;
}
