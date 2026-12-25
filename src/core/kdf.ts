import { argon2id } from 'hash-wasm';
import type { Bytes } from './source.ts';

export interface KdfParams {
  /** Passes. */
  iterations: number;
  memoryKiB: number;
  parallelism: number;
  salt: Bytes;
}

export type Kdf = (password: string, params: KdfParams) => Promise<Bytes>;

/** 128 MiB is above the RFC 9106 low-memory profile while staying openable on phones. */
export const KDF_DEFAULTS = { iterations: 4, memoryKiB: 128 * 1024, parallelism: 1 };

/** Bounds applied to files we open: a hostile header must not exhaust the memory. */
export const kdfAcceptable = (p: Omit<KdfParams, 'salt'>) =>
  p.iterations >= 1 && p.iterations <= 32 &&
  p.parallelism >= 1 && p.parallelism <= 8 &&
  p.memoryKiB >= 8 * 1024 && p.memoryKiB <= 1024 * 1024;

export const deriveRoot: Kdf = async (password, p) =>
  new Uint8Array(
    await argon2id({
      // The same accented character can be typed in two forms depending on the system.
      password: password.normalize('NFKC'),
      salt: p.salt,
      iterations: p.iterations,
      memorySize: p.memoryKiB,
      parallelism: p.parallelism,
      hashLength: 32,
      outputType: 'binary',
    }),
  );
