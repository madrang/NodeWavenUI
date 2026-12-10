/**
 * Specs for the chat client of the workspace page: it lands the whole chats of the core, applies
 * the pushed splices, deltas, and state changes in place, and counts the streamed pieces beside
 * the revision. A whole chat that lands while pieces stream brings the newer text, and the pieces
 * a read already carried read as repeats. The bridge is a fake.
 */

import { expect } from 'chai';
import type { NodeWavenBridge } from '../../dist/shared/bridge.js';
import type { CoreChat, CoreChatEvent } from '../../dist/shared/core-api.js';

// The renderer logger reads the local storage as its module loads, and the suite runs in Node:
// the page global gets a stub before the client loads.
Object.assign(globalThis, { localStorage: { getItem: () => null } });
const { ChatClient } = await import('../../dist/renderer/chat-client.js');

/** Answers one core request of the page. */
type Answer = (channel: string, payload: unknown) => unknown;

/** The chat client of the specs with the hand that pushes the events of the core. */
interface Rig {
  readonly client: InstanceType<typeof ChatClient>;
  push(event: CoreChatEvent): void;
}

/** Builds one client over a fake bridge: the core requests answer from one function, and the spec
 * pushes the chat events by hand. */
function rig(answer: Answer): Rig {
  const handlers = new Map<string, (payload: unknown) => void>();
  const bridge = {
    core: {
      request: (channel: string, payload?: unknown): Promise<unknown> =>
        Promise.resolve().then(() => answer(channel, payload)),
    },
    workspace: {
      onWorkspaceEvent: (channel: string, listener: (payload: unknown) => void): void => {
        handlers.set(channel, listener);
      },
    },
  } as unknown as NodeWavenBridge;
  const client = new ChatClient(bridge, () => true);
  return {
    client,
    push: (event) => {
      handlers.get('chat.event')?.(event);
    },
  };
}

/** One whole chat of the core: one streaming slot that holds `content`, at one revision and one
 * piece count. */
function whole(revision: number, deltaSeq: number, content: string): CoreChat {
  return {
    id: 1,
    fileId: 'file-1',
    title: 'Chat 1',
    createdAt: '2026-01-01T00:00:00.000Z',
    entries: [{ role: 'assistant', content }],
    running: true,
    revision,
    deltaSeq,
  };
}

/** One streamed piece of the slot of the chat, at one revision and one piece number. */
function delta(revision: number, seq: number, content: string): CoreChatEvent {
  return { kind: 'delta', chatId: 1, revision, seq, index: 0, content };
}

/** Waits one event-loop turn so a fresh read of the client settles. */
function tick(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** The text of the streaming slot of the chat the client holds. */
function slotText(client: InstanceType<typeof ChatClient>): string {
  return client.get(1)?.entries[0]?.content ?? '';
}

describe('the chat client of the workspace page', () => {
  it('lands a whole chat that holds more pieces than it applied under the same revision, and drops the pieces the read carried', async () => {
    const { client, push } = rig(() => ({ chats: [whole(1, 0, '')] }));
    await client.load();
    push(delta(1, 1, 'A'));
    expect(slotText(client)).to.equal('A');

    // The read lands while pieces stream: it holds three, and the client applied one.
    push({ kind: 'chat', chat: whole(1, 3, 'ABC') });
    expect(slotText(client)).to.equal('ABC');

    // The pieces the read already carried are repeats. The next piece appends.
    for (const seq of [1, 2, 3]) {
      push(delta(1, seq, 'x'));
    }
    expect(slotText(client)).to.equal('ABC');
    push(delta(1, 4, 'D'));
    expect(slotText(client)).to.equal('ABCD');
  });

  it('keeps the pieces it applied when a whole chat of the same revision holds none of them, as the answer of a create does', async () => {
    const { client, push } = rig((channel) => (channel === 'chat.create' ? whole(1, 0, '') : { chats: [whole(1, 0, '')] }));
    await client.load();
    push(delta(1, 1, 'A'));

    // The pushed change of the create landed first, and a piece streamed since. Its answer repeats
    // the chat as the core built it, so it changes nothing.
    await client.create();
    expect(slotText(client)).to.equal('A');
  });

  it('drops the pieces a fresh read already carried when the changes that waited for it replay', async () => {
    let release: (value: unknown) => void = () => {};
    const { client, push } = rig((channel) => {
      if (channel === 'chat.get') {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      return channel === 'chat.list' ? { chats: [whole(1, 0, '')] } : undefined;
    });
    await client.load();

    // A gap orders a fresh read, and two pieces arrive while it runs.
    push({ kind: 'splice', chatId: 1, revision: 3, index: 0, remove: 0, entries: [] });
    push(delta(3, 1, 'A'));
    push(delta(3, 2, 'B'));
    await tick();
    release(whole(3, 2, 'AB'));
    await tick();
    expect(slotText(client)).to.equal('AB');

    // The piece after the read appends once.
    push(delta(3, 3, 'C'));
    expect(slotText(client)).to.equal('ABC');
  });
});
