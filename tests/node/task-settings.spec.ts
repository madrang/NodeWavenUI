/**
 * Specs for the task settings of the workspace: the default ask limit reads as no limit when the
 * workspace sets none, keeps zero as the choice that turns asking off, and ignores a damaged record.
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

describe('the task settings of the workspace', () => {
  let backend: MemoryBackend;
  let store: WorkspaceSettingsStore;

  beforeEach(() => {
    backend = new MemoryBackend();
    store = new WorkspaceSettingsStore(backend);
  });

  it('reads no ask limit when the workspace sets none', async () => {
    expect(await store.loadTaskAskLimit()).to.equal(null);
  });

  it('keeps the ask limit the workspace sets, zero included', async () => {
    await store.saveTaskAskLimit(3);
    expect(await new WorkspaceSettingsStore(backend).loadTaskAskLimit()).to.equal(3);
    await store.saveTaskAskLimit(0);
    expect(await new WorkspaceSettingsStore(backend).loadTaskAskLimit()).to.equal(0);
    await store.saveTaskAskLimit(null);
    expect(await new WorkspaceSettingsStore(backend).loadTaskAskLimit()).to.equal(null);
  });

  it('ignores a damaged ask limit record, so no limit applies', async () => {
    await backend.set('task-ask-limit', '{not json');
    expect(await store.loadTaskAskLimit()).to.equal(null);
    await backend.set('task-ask-limit', JSON.stringify(-2));
    expect(await store.loadTaskAskLimit()).to.equal(null);
    await backend.set('task-ask-limit', JSON.stringify('three'));
    expect(await store.loadTaskAskLimit()).to.equal(null);
  });
});
