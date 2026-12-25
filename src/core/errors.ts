export type VaultErrorCode =
  | 'not-a-vault'
  | 'unsupported'
  | 'wrong-password'
  | 'damaged'
  | 'exists'
  | 'not-found'
  | 'bad-name'
  | 'aborted';

/** Expected failure, with a message meant for the user. */
export class VaultError extends Error {
  readonly code: VaultErrorCode;
  constructor(code: VaultErrorCode, message: string) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
  }
}

export const damaged = (what: string) =>
  new VaultError('damaged', `Données endommagées ou modifiées : ${what}.`);
