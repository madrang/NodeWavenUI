/**
 * The provider state of the workspace page: the client side of the health the worker core keeps.
 * It holds a local cache fed by the `provider.event` pushes, reads the list once at boot through
 * `provider.states`, and offers the provider cards the breaker and the allowance of each account.
 */

import { readBridge, type NodeWavenBridge } from '../shared/bridge.js';
import { isRecord } from '../shared/records.js';
import type { CoreProviderState } from '../shared/core-api.js';

/** Reads one pushed or answered provider state. Returns null on an invalid shape. */
function readProviderStates(value: unknown): readonly CoreProviderState[] | null {
  if (!isRecord(value) || !Array.isArray(value.states)) {
    return null;
  }
  return value.states as readonly CoreProviderState[];
}

/** The provider state client of the workspace page. The health of every account lives in the worker core. */
export class ProviderStates {
  private readonly bridge: NodeWavenBridge | null;
  private states: readonly CoreProviderState[] = [];
  /** Counts the pushes that landed, so the read of the boot never replaces a newer push. */
  private pushes = 0;
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.bridge = readBridge();
    this.bridge?.workspace.onWorkspaceEvent('provider.event', (payload) => {
      const states = readProviderStates(payload);
      if (states) {
        this.pushes += 1;
        this.states = states;
        this.emit();
      }
    });
  }

  /** Reads every provider state into the cache. Call once at boot. A push that lands before the
   * answer carries the newer state, so the answer steps aside for it. */
  async load(): Promise<void> {
    const pushes = this.pushes;
    const states = readProviderStates(await this.request('provider.states'));
    if (states && this.pushes === pushes) {
      this.states = states;
    }
  }

  /** Subscribes to every provider change. The listener holds no arguments: it re-reads the list. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Reads the state of one account, or null when the core reported none. */
  get(accountId: string): CoreProviderState | null {
    return this.states.find((state) => state.accountId === accountId) ?? null;
  }

  /** Runs one core request of the provider contract. */
  private async request(channel: string, payload?: unknown): Promise<unknown> {
    if (!this.bridge) {
      throw new Error('The provider state needs the nodewavenui bridge of an app window.');
    }
    return this.bridge.core.request(channel, payload);
  }

  /** Fires every listener. */
  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
