/** Byte array backed by a plain ArrayBuffer (what WebCrypto and streams accept). */
export type Bytes = Uint8Array<ArrayBuffer>;

/** Random-access, read-only data. `end` is exclusive. */
export interface Source {
  readonly size: number;
  read(start: number, end: number): Promise<Bytes>;
}

export class BlobSource implements Source {
  readonly size: number;
  readonly blob: Blob;
  constructor(blob: Blob) {
    this.blob = blob;
    this.size = blob.size;
  }
  async read(start: number, end: number): Promise<Bytes> {
    return new Uint8Array(await this.blob.slice(start, end).arrayBuffer());
  }
}

export class BytesSource implements Source {
  readonly size: number;
  readonly bytes: Bytes;
  constructor(bytes: Bytes) {
    this.bytes = bytes;
    this.size = bytes.length;
  }
  async read(start: number, end: number): Promise<Bytes> {
    return this.bytes.subarray(start, end);
  }
}

const STEP = 1024 * 1024;

export function streamOf(source: Source): ReadableStream<Bytes> {
  let pos = 0;
  return new ReadableStream<Bytes>(
    {
      async pull(controller) {
        if (pos >= source.size) return controller.close();
        const end = Math.min(pos + STEP, source.size);
        controller.enqueue(await source.read(pos, end));
        pos = end;
      },
    },
    // The next piece is read while the current one is being encrypted or written.
    { highWaterMark: 2 },
  );
}

/** Reads a whole source in memory. The caller is responsible for checking the size first. */
export async function readAll(source: Source): Promise<Bytes> {
  const out = new Uint8Array(source.size);
  for (let pos = 0; pos < source.size; pos += STEP) {
    out.set(await source.read(pos, Math.min(pos + STEP, source.size)), pos);
  }
  return out;
}

/** Regroups a stream of arbitrary pieces into blocks of exactly `size` bytes (the last one may be shorter). */
export async function* blocks(stream: ReadableStream<Uint8Array>, size: number): AsyncGenerator<Bytes> {
  const reader = stream.getReader();
  let block = new Uint8Array(size);
  let filled = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let pos = 0; pos < value.length; ) {
        const n = Math.min(size - filled, value.length - pos);
        block.set(value.subarray(pos, pos + n), filled);
        filled += n;
        pos += n;
        if (filled === size) {
          yield block;
          block = new Uint8Array(size);
          filled = 0;
        }
      }
    }
    if (filled > 0) yield block.subarray(0, filled);
  } finally {
    // Reached early when the consumer stops: releases the underlying file.
    await reader.cancel().catch(() => {});
  }
}
