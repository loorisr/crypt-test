import type { Bytes } from '../core/source.ts';
import { StoredFile, type FileOps } from '../core/storage.ts';

export interface OpenedFile {
  id: number;
  name: string;
  size: number;
}

/** What the desktop application adds to the page. Implemented in desktop/preload.ts. */
export interface DesktopApi {
  pickVault(): Promise<OpenedFile | null>;
  pickNewVault(name: string): Promise<OpenedFile | null>;
  /** For a container dropped on the window. */
  dropped(file: File): Promise<OpenedFile | null>;
  /** Container given on the command line (double click on the file). */
  launched(): Promise<OpenedFile | null>;
  onLaunched(callback: () => void): void;
  /** Releases the file; reopen() brings it back. */
  close(id: number): Promise<void>;
  reopen(id: number): Promise<OpenedFile>;
  ops(id: number, op: keyof FileOps, ...args: unknown[]): Promise<unknown>;

  pickExport(name: string): Promise<number | null>;
  pickExportFolder(): Promise<number | null>;
  exportInto(folder: number, path: string): Promise<number>;
  exportWrite(id: number, bytes: Bytes): Promise<void>;
  exportEnd(id: number, complete: boolean): Promise<void>;

  /** The computer is about to sleep, or its session was locked. */
  onLock(callback: () => void): void;
}

export const desktop = (window as { coffre?: DesktopApi }).coffre;

const OPS = [
  'read', 'write', 'truncate', 'sync', 'replaceBegin', 'replaceAppend', 'replaceCopy', 'replaceCommit', 'replaceAbort',
] as const satisfies (keyof FileOps)[];

export function storedFile(api: DesktopApi, file: OpenedFile): StoredFile {
  const ops = Object.fromEntries(OPS.map((op) => [op, (...args: unknown[]) => api.ops(file.id, op, ...args)]));
  return new StoredFile(ops as unknown as FileOps, file.size);
}
