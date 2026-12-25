import { collect, type Archive, type Item } from '../archive/archive.ts';
import { EditableVault } from '../core/editor.ts';
import { BytesSource, streamOf, type Source } from '../core/source.ts';
import type { Vault } from '../core/vault.ts';

export type { Item };

/** What the file list and the viewer need, whether the files come from a vault or from an archive. */
export interface Collection {
  name: string;
  kind: 'vault' | 'archive';
  items(): Item[];
  source(path: string): Promise<Source>;
  stream(path: string): Promise<ReadableStream<Uint8Array>>;
  close(): void;
  /** Set when the content can be changed. */
  editable?: EditableVault;
}

export const vaultCollection = (name: string, vault: Vault): Collection => ({
  name,
  kind: 'vault',
  items: () => vault.entries(),
  source: async (path) => vault.source(path),
  stream: async (path) => streamOf(vault.source(path)),
  close: () => vault.close(),
  editable: vault instanceof EditableVault ? vault : undefined,
});

export const archiveCollection = (name: string, archive: Archive): Collection => ({
  name,
  kind: 'archive',
  items: () => archive.items,
  source: async (path) => new BytesSource(await collect(await archive.stream(path))),
  stream: (path) => archive.stream(path),
  close: () => archive.close(),
});
