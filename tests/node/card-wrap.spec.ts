/**
 * Specs for the wrap setting of the workspace: the permission cards wrap their long lines when the
 * workspace sets no choice, keep the choice it sets, and a damaged record reads as wrap.
 */

import { expect } from 'chai';
import { WorkspaceSettingsStore } from '../../dist/storage/settings-store.js';
import type { StorageBackend } from '../../dist/storage/storage.js';

/** A backend that keeps its records in memory. */
class MemoryBackend implements StorageBackend {
  readonly id = 'memory';
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  async keys(): Promise<readonly string[]> {
    return [...this.values.keys()];
  }
}

/** The stored records that are no choice: a damaged one, and ones of another type. */
const DAMAGED: readonly string[] = ['{not json', JSON.stringify('yes'), JSON.stringify(1), JSON.stringify(null)];

describe('the wrap setting of the workspace', () => {
  let backend: MemoryBackend;
  let store: WorkspaceSettingsStore;

  beforeEach(() => {
    backend = new MemoryBackend();
    store = new WorkspaceSettingsStore(backend);
  });

  it('reads wrap when the workspace sets no choice', async () => {
    expect(await store.loadCardWrap()).to.equal(true);
  });

  it('keeps the choice the workspace sets, wrap off included', async () => {
    await store.saveCardWrap(false);
    expect(await new WorkspaceSettingsStore(backend).loadCardWrap()).to.equal(false);
    await store.saveCardWrap(true);
    expect(await new WorkspaceSettingsStore(backend).loadCardWrap()).to.equal(true);
  });

  it('reads a damaged record as wrap', async () => {
    for (const record of DAMAGED) {
      await backend.set('card-wrap', record);
      expect(await store.loadCardWrap(), record).to.equal(true);
    }
  });
});
