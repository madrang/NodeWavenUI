/**
 * Specs for the workspace events of the two preloads: one ipc listener carries every workspace
 * event to the listeners the page registered on its channel, whatever their count, so a page that
 * hears many channels adds one listener to the event target. The listener joins with the first
 * registration. Each spec loads a preload into a fresh context over a fake electron module.
 */

import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The two preloads: the app windows load the first, the webview guests load the second. */
const PRELOADS = ['app-preload.cjs', 'webview-preload.cjs'] as const;

/** The ipc channel that carries the workspace events. */
const EVENT_CHANNEL = 'nodewavenui:workspace:event';

/** One loaded preload: the bridge it exposed, and the ipc listeners it registered. */
interface LoadedPreload {
  readonly bridge: {
    readonly workspace: {
      onWorkspaceEvent(channel: string, listener: (payload: unknown) => void): void;
    };
  };
  /** The listeners one ipc channel holds. */
  listeners(channel: string): number;
  /** Pushes one event to the listeners of one ipc channel. */
  push(channel: string, ...args: unknown[]): void;
}

/** Loads one preload the way a page of the app origin loads it. */
function load(name: string): LoadedPreload {
  const registered = new Map<string, ((...args: unknown[]) => void)[]>();
  const exposed: Record<string, unknown> = {};
  const ipcRenderer = {
    on: (channel: string, listener: (...args: unknown[]) => void): void => {
      const held = registered.get(channel) ?? [];
      held.push(listener);
      registered.set(channel, held);
    },
    invoke: () => Promise.resolve(undefined),
    send: () => undefined,
    removeListener: () => undefined,
  };
  const source = readFileSync(join(sourceRoot, 'src', 'preload', name), 'utf8');
  runInNewContext(source, {
    require: (module: string): unknown => {
      if (module !== 'electron') {
        throw new Error(`The preload requires no module but electron, and it required "${module}".`);
      }
      return {
        contextBridge: {
          exposeInMainWorld: (key: string, value: unknown): void => {
            exposed[key] = value;
          },
        },
        ipcRenderer,
      };
    },
    module: { exports: {} },
    window: { location: { protocol: 'app:', search: '' } },
    URLSearchParams,
  });
  const bridge = exposed['nodewavenui'] as LoadedPreload['bridge'];
  return {
    bridge,
    listeners: (channel) => (registered.get(channel) ?? []).length,
    push: (channel, ...args) => {
      for (const listener of registered.get(channel) ?? []) {
        listener({}, ...args);
      }
    },
  };
}

describe('the workspace events of the preloads', () => {
  for (const name of PRELOADS) {
    it(`carry every channel of the page through one ipc listener in ${name}`, () => {
      const loaded = load(name);
      // The workspace page hears more channels than the warning threshold of an event target.
      const channels = Array.from({ length: 15 }, (_, index) => `channel-${index}`);
      const heard: string[] = [];
      for (const channel of channels) {
        loaded.bridge.workspace.onWorkspaceEvent(channel, (payload) => {
          heard.push(`${channel}:${String(payload)}`);
        });
      }
      loaded.push(EVENT_CHANNEL, undefined);
      loaded.push(EVENT_CHANNEL, { channel: 'channel-7', payload: 'seven' });
      loaded.push(EVENT_CHANNEL, { channel: 'channel-14', payload: 'fourteen' });
      loaded.push(EVENT_CHANNEL, { channel: 'a channel nobody hears', payload: 'lost' });
      expect(loaded.listeners(EVENT_CHANNEL)).to.equal(1);
      expect(heard).to.deep.equal(['channel-7:seven', 'channel-14:fourteen']);
    });

    it(`add no ipc listener to a page that hears no workspace event in ${name}`, () => {
      expect(load(name).listeners(EVENT_CHANNEL)).to.equal(0);
    });
  }
});
