import type { Replacement, WritableFile } from './editor.ts';
import { DATA_START } from './format.ts';
import { BlobSource, type Bytes } from './source.ts';

/** Beyond this, what was written is handed over to the browser, which can hold more than the page. */
const PIECE = 8 * 1024 * 1024;

/**
 * A new container kept by the browser until it is saved. Everything in it is encrypted, so it does not matter
 * where the browser puts it. Outside of the header, it can only grow.
 */
export class BlobFile implements WritableFile {
  #header: Bytes = new Uint8Array(0);
  #pieces: Blob[] = [];
  #recent: Bytes[] = [];
  #recentSize = 0;
  #size = 0;

  get size(): number {
    return this.#size;
  }

  /** The container as it is now. */
  blob(): Blob {
    return new Blob([this.#header, ...this.#pieces, ...this.#recent]);
  }

  read(start: number, end: number): Promise<Bytes> {
    return new BlobSource(this.blob()).read(start, end);
  }

  async write(position: number, bytes: Bytes): Promise<void> {
    if (position + bytes.length <= this.#header.length) this.#header.set(bytes, position);
    else if (position === this.#size) this.#append(bytes);
    else throw new Error('only the end can be written');
  }

  #append(bytes: Bytes): void {
    this.#recent.push(bytes);
    this.#recentSize += bytes.length;
    this.#size += bytes.length;
    if (this.#recentSize < PIECE) return;
    this.#pieces.push(new Blob(this.#recent));
    this.#recent = [];
    this.#recentSize = 0;
  }

  #set(content: Blob, header: Bytes): void {
    this.#header = header;
    this.#pieces = [content.slice(header.length)];
    this.#recent = [];
    this.#recentSize = 0;
    this.#size = content.size;
  }

  async truncate(size: number): Promise<void> {
    if (size < this.#header.length || size > this.#size) throw new RangeError('truncate out of bounds');
    if (size < this.#size) this.#set(this.blob().slice(0, size), this.#header);
  }

  async sync(): Promise<void> {}

  async replace(build: (out: Replacement) => Promise<void>): Promise<void> {
    const now = this.blob();
    const parts: (Bytes | Blob)[] = [];
    await build({
      append: async (bytes) => void parts.push(bytes),
      copy: async (start, end) => void parts.push(now.slice(start, end)),
    });
    const next = new Blob(parts);
    this.#set(next, await new BlobSource(next).read(0, DATA_START));
  }
}
