import type { Replacement, WritableFile } from './editor.ts';
import type { Bytes } from './source.ts';

/** Minimal operations on an open container. They cross the process boundary in the desktop application. */
export interface FileOps {
  read(start: number, end: number): Promise<Bytes>;
  write(position: number, bytes: Bytes): Promise<void>;
  truncate(size: number): Promise<void>;
  sync(): Promise<void>;
  replaceBegin(): Promise<void>;
  replaceAppend(bytes: Bytes): Promise<void>;
  replaceCopy(start: number, end: number): Promise<void>;
  replaceCommit(): Promise<void>;
  replaceAbort(): Promise<void>;
}

export class StoredFile implements WritableFile {
  readonly #ops: FileOps;
  #size: number;

  constructor(ops: FileOps, size: number) {
    this.#ops = ops;
    this.#size = size;
  }

  get size(): number {
    return this.#size;
  }

  read(start: number, end: number): Promise<Bytes> {
    return this.#ops.read(start, end);
  }

  async write(position: number, bytes: Bytes): Promise<void> {
    await this.#ops.write(position, bytes);
    this.#size = Math.max(this.#size, position + bytes.length);
  }

  async truncate(size: number): Promise<void> {
    await this.#ops.truncate(size);
    this.#size = size;
  }

  sync(): Promise<void> {
    return this.#ops.sync();
  }

  async replace(build: (out: Replacement) => Promise<void>): Promise<void> {
    let size = 0;
    await this.#ops.replaceBegin();
    try {
      await build({
        append: async (bytes) => {
          await this.#ops.replaceAppend(bytes);
          size += bytes.length;
        },
        copy: async (start, end) => {
          await this.#ops.replaceCopy(start, end);
          size += end - start;
        },
      });
      await this.#ops.replaceCommit();
    } catch (error) {
      await this.#ops.replaceAbort().catch(() => {});
      throw error;
    }
    this.#size = size;
  }
}
