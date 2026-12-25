/** The Rust code of the desktop application, seen from the tests. See desktop/files/examples/serve.rs. */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { Bytes } from '../src/core/source.ts';
import type { FileOps } from '../src/core/storage.ts';

const program = join(import.meta.dirname, '../desktop/target/debug/examples', process.platform === 'win32' ? 'serve.exe' : 'serve');

type Answer = { value: any; bytes: Bytes };

class Server {
  readonly #process = spawn(program, { stdio: ['pipe', 'pipe', 'inherit'] });
  readonly #waiting: { resolve(answer: Answer): void; reject(error: Error): void }[] = [];
  #received = Buffer.alloc(0);
  #stopped = false;

  constructor() {
    this.#process.on('error', () => {
      throw new Error('Run "npm test", which builds the Rust part first.');
    });
    this.#process.on('exit', () => {
      this.#stopped = true;
      for (const { reject } of this.#waiting.splice(0)) reject(new Error('The process was stopped.'));
    });
    this.#process.stdin.on('error', () => {});
    this.#process.stdout.on('data', (data: Buffer) => {
      this.#received = Buffer.concat([this.#received, data]);
      this.#read();
    });
    this.#idle();
  }

  /** Lets the test runner stop when nothing is expected any more. */
  #idle(): void {
    const { stdin, stdout } = this.#process;
    for (const part of [this.#process, stdin, stdout] as unknown as { ref(): void; unref(): void }[]) {
      if (this.#waiting.length) part.ref();
      else part.unref();
    }
  }

  #read(): void {
    for (;;) {
      const all = this.#received;
      if (all.length < 4) return;
      const middle = 4 + all.readUInt32LE(0);
      if (all.length < middle + 4) return;
      const end = middle + 4 + all.readUInt32LE(middle);
      if (all.length < end) return;
      this.#received = all.subarray(end);
      const { ok, error } = JSON.parse(all.toString('utf8', 4, middle));
      const { resolve, reject } = this.#waiting.shift()!;
      this.#idle();
      if (error !== undefined) reject(new Error(error));
      else resolve({ value: ok, bytes: new Uint8Array(all.subarray(middle + 4, end)) });
    }
  }

  ask(what: object, bytes: Uint8Array = new Uint8Array(0)): Promise<Answer> {
    return new Promise((resolve, reject) => {
      if (this.#stopped) return reject(new Error('The process was stopped.'));
      this.#waiting.push({ resolve, reject });
      this.#idle();
      for (const part of [Buffer.from(JSON.stringify(what)), bytes]) {
        const length = Buffer.alloc(4);
        length.writeUInt32LE(part.length);
        this.#process.stdin.write(length);
        this.#process.stdin.write(part);
      }
    });
  }

  kill(): void {
    this.#process.kill('SIGKILL');
  }
}

const shared = new Server();

export class DiskFile implements FileOps {
  readonly #server: Server;
  readonly #id: number;

  private constructor(server: Server, id: number) {
    this.#server = server;
    this.#id = id;
  }

  static async open(path: string, server = shared): Promise<{ file: DiskFile; size: number }> {
    const { value } = await server.ask({ do: 'open', path });
    return { file: new DiskFile(server, value.id), size: value.size };
  }

  static async create(path: string, server = shared): Promise<DiskFile> {
    return new DiskFile(server, (await server.ask({ do: 'create', path })).value.id);
  }

  async #do(what: string, args: object = {}, bytes?: Uint8Array): Promise<void> {
    await this.#server.ask({ do: what, id: this.#id, ...args }, bytes);
  }

  read = async (start: number, end: number) => (await this.#server.ask({ do: 'read', id: this.#id, start, end })).bytes;
  write = (position: number, bytes: Uint8Array) => this.#do('write', { position }, bytes);
  truncate = (size: number) => this.#do('truncate', { size });
  sync = () => this.#do('sync');
  replaceBegin = () => this.#do('replaceBegin');
  replaceAppend = (bytes: Uint8Array) => this.#do('replaceAppend', {}, bytes);
  replaceCopy = (start: number, end: number) => this.#do('replaceCopy', { start, end });
  replaceCommit = () => this.#do('replaceCommit');
  replaceAbort = () => this.#do('replaceAbort');
  close = () => this.#do('close');
}

export class ExportFile {
  readonly #id: number;

  private constructor(id: number) {
    this.#id = id;
  }

  static create = async (path: string) => new ExportFile((await shared.ask({ do: 'exportCreate', path })).value.id);
  static createIn = async (path: string, relative: string) =>
    new ExportFile((await shared.ask({ do: 'exportCreateIn', path, relative })).value.id);

  write = (bytes: Uint8Array) => shared.ask({ do: 'exportWrite', id: this.#id }, bytes);
  end = (complete: boolean) => shared.ask({ do: 'exportEnd', id: this.#id, complete });
}

export const safeName = async (name: string): Promise<string> => (await shared.ask({ do: 'safeName', name })).value;

export async function list(path: string) {
  const { value } = await shared.ask({ do: 'list', path });
  const files = value.files as { id: number; name: string; size: number; modified: number }[];
  return {
    skipped: value.skipped as number,
    files: files.map((f) => ({ ...f, read: async (start: number, end: number) => (await shared.ask({ do: 'chosenRead', id: f.id, start, end })).bytes })),
  };
}

/** A process of its own, which can be killed. */
export const newServer = () => new Server();
