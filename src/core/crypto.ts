import type { Bytes } from './source.ts';
import { damaged } from './errors.ts';

export const CHUNK = 1024 * 1024;
export const TAG = 16;

const text = new TextEncoder();
const NO_SALT = new Uint8Array(0);

export const random = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n));

/** Imports the Argon2id output as a non-extractable key and wipes the raw bytes. */
export async function importRoot(raw: Bytes): Promise<CryptoKey> {
  const key = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits', 'deriveKey']);
  raw.fill(0);
  return key;
}

const hkdf = (salt: Bytes, info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt, info: text.encode(info) });

/** Value stored in the header: tells a wrong password from a damaged file, and binds the file to one key. */
export const commitment = async (root: CryptoKey): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.deriveBits(hkdf(NO_SALT, 'coffre/1/commitment'), root, 256));

/** Fresh key for each version of the index (the salt is random), so a constant nonce is safe. */
export const indexKey = (root: CryptoKey, salt: Bytes): Promise<CryptoKey> =>
  crypto.subtle.deriveKey(hkdf(salt, 'coffre/1/index'), root, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

export const importFileKey = (raw: Bytes, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);

/** Position and "last" flag live in the nonce: chunks cannot be reordered, dropped or appended. */
function chunkNonce(index: number, last: boolean): Bytes {
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setUint32(7, index);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

export const sealChunk = async (key: CryptoKey, index: number, last: boolean, data: Bytes): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: chunkNonce(index, last) }, key, data));

export async function openChunk(key: CryptoKey, index: number, last: boolean, data: Bytes): Promise<Bytes> {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: chunkNonce(index, last) }, key, data));
  } catch {
    throw damaged(`bloc ${index + 1}`);
  }
}

const ZERO_NONCE = new Uint8Array(12);

export const sealIndex = async (key: CryptoKey, aad: Bytes, data: Bytes): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ZERO_NONCE, additionalData: aad }, key, data));

export const openIndex = async (key: CryptoKey, aad: Bytes, data: Bytes): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ZERO_NONCE, additionalData: aad }, key, data));
