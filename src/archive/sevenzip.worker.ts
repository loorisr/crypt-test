import SevenZip, { type SevenZipModule } from '7z-wasm';
import wasmUrl from '7z-wasm/7zz.wasm?url';
import type { RawItem } from './archive.ts';
import type { SevenZipReply, SevenZipRequest } from './sevenzip.ts';
import type { Bytes } from '../core/source.ts';

// 7-Zip compiled to WebAssembly. Its file system lives in the memory of this worker.

let input: { name: string; data: Blob | Bytes };
let password = '';
let binary: Promise<ArrayBuffer> | undefined;

class WrongPassword extends Error {}

/** Runs one 7-Zip command in a fresh instance and returns what it printed. */
async function run(args: string[]): Promise<{ output: string; fs: SevenZipModule['FS'] }> {
  const lines: string[] = [];
  binary ??= fetch(wasmUrl).then((r) => r.arrayBuffer());
  const seven = await SevenZip({
    wasmBinary: await binary,
    print: (line) => lines.push(line),
    printErr: (line) => lines.push(line),
    quit: () => {},
  });
  const { FS } = seven;
  FS.mkdir('/in');
  FS.mkdir('/out');
  if (input.data instanceof Blob) {
    FS.mount(seven.WORKERFS, { blobs: [{ name: 'archive', data: input.data }] }, '/in');
  } else {
    FS.writeFile('/in/archive', input.data, { canOwn: true } as object);
  }
  // Always give a password: 7-Zip would otherwise wait for one to be typed.
  // -spd: names are taken literally, "*" is not a wildcard. -bsp0: no progress mixed with the output.
  try {
    seven.callMain([...args, `-p${password}`, '-spd', '-bsp0', '-sccUTF-8', '-y', '/in/archive']);
  } catch (error) {
    // This build lets C++ exceptions out as plain numbers. In practice: the list of files is encrypted
    // and the password is wrong. A damaged archive is reported in the output instead.
    if (typeof error === 'number') throw new WrongPassword();
    if ((error as { name?: string }).name !== 'ExitStatus') throw error;
  }
  const output = lines.join('\n');
  // The exit code is not available either.
  if (/^ERROR.*Wrong password/m.test(output)) throw new WrongPassword();
  if (/^ERROR/m.test(output)) throw new Error('Archive endommagée, ou format non reconnu.');
  return { output, fs: FS };
}

async function list(): Promise<(RawItem & { encrypted: boolean })[]> {
  const { output } = await run(['l', '-slt', '-ba']);
  return output
    .split(/\n(?=Path = )/)
    .filter((block) => block.startsWith('Path = '))
    .map((block) => {
      const field = (name: string) => new RegExp(`^${name} = (.*)$`, 'm').exec(block)?.[1] ?? '';
      const path = field('Path');
      return {
        kind: field('Folder') === '+' || field('Attributes').startsWith('D') ? 'dir' : 'file',
        path,
        raw: path,
        size: Number(field('Size')) || 0,
        mtime: Date.parse(field('Modified').replace(' ', 'T').slice(0, 19)) || 0,
        encrypted: field('Encrypted') === '+',
      };
    });
}

async function extract(raw: string): Promise<Bytes> {
  // "e" ignores folders, so the only file produced is the one asked for.
  const { fs } = await run(['e', '-o/out', `-i!${raw}`]);
  const name = fs.readdir('/out').find((n) => n !== '.' && n !== '..');
  if (name === undefined) throw new Error('Fichier introuvable dans l’archive.');
  return fs.readFile(`/out/${name}`) as Bytes;
}

async function handle(message: SevenZipRequest): Promise<SevenZipReply> {
  if (message.kind === 'read') return { ok: true, data: await extract(message.raw) };
  input = message;
  password = message.password;
  let items = await list();

  // .tar.gz and the like: open the tar directly.
  if (items.length === 1 && (/\.tar$/i.test(items[0]!.path) || /\.(tgz|tbz2?|txz|tar\.\w+)$/i.test(message.name))) {
    input = { name: 'archive.tar', data: await extract(items[0]!.raw) };
    items = await list();
  } else {
    // A single-file format such as .gz may not store a name.
    const only = items.length === 1 ? items[0]! : null;
    if (only && !only.path) only.path = message.name.replace(/\.\w+$/, '');
  }

  const locked = items.filter((i) => i.encrypted).sort((a, b) => a.size! - b.size!)[0];
  if (locked) {
    if (!password) throw new WrongPassword();
    await extract(locked.raw); // tells right away whether the password is good
  }
  return { ok: true, items };
}

self.onmessage = async (e: MessageEvent<SevenZipRequest>) => {
  let reply: SevenZipReply;
  try {
    reply = await handle(e.data);
  } catch (error) {
    reply = {
      ok: false,
      reason: error instanceof WrongPassword ? 'password' : 'failed',
      message: (error as Error).message || 'Lecture de l’archive impossible.',
    };
  }
  self.postMessage(reply);
};
