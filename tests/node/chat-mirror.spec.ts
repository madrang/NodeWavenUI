/**
 * Specs for the chat mirror of the phone page: whole loads, in-place entry splices and deltas,
 * sequence deduplication across mid-stream loads, gap resyncs, and adopted newly created chats.
 */

import { expect } from 'chai';
import { ChatMirror, type MirrorChange, type MirrorChat } from '../../dist/renderer/remote/chat-mirror.js';

/** Builds one server-listed chat session with defaults. */
function session(overrides: Partial<MirrorChat> = {}): MirrorChat {
  return {
    id: 'file-1',
    chatId: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    title: 'Chat 1',
    entries: [],
    revision: 0,
    deltaSeq: 0,
    running: false,
    ...overrides,
  };
}

/** Builds one engine-pushed whole chat payload matching CoreChat. */
function coreChat(overrides: Partial<MirrorChat> = {}): Record<string, unknown> {
  const chat = session(overrides);
  const { id: fileId, chatId: id, ...rest } = chat;
  return { id, fileId, ...rest };
}

/** Waits one microtask turn so a resync promise settles. */
function tick(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

describe('the phone chat mirror', () => {
  it('loads chats in order, applies splices, deltas, and meta updates in place, and closes chats', async () => {
    const changes: MirrorChange[] = [];
    const errors: unknown[] = [];
    const mirror = new ChatMirror(async () => [session()], (error) => {
      errors.push(error);
    });
    mirror.subscribe((change) => {
      changes.push(change);
    });
    await mirror.load();
    expect(mirror.list().map((chat) => chat.id)).to.deep.equal(['file-1']);

    mirror.readAndReceive({
      kind: 'splice',
      chatId: 1,
      revision: 1,
      index: 0,
      remove: 0,
      entries: [{ role: 'assistant', content: '' }],
    });
    mirror.readAndReceive({ kind: 'delta', chatId: 1, revision: 1, seq: 1, index: 0, content: 'Hel' });
    mirror.readAndReceive({ kind: 'delta', chatId: 1, revision: 1, seq: 2, index: 0, content: 'lo', reasoning: 'think' });
    mirror.readAndReceive({
      kind: 'meta',
      chat: { id: 1, fileId: 'file-1', title: 'Renamed', createdAt: '2026-01-01T00:00:00.000Z', running: true, revision: 2, deltaSeq: 2 },
    });

    const chat = mirror.byFileId('file-1');
    expect(chat?.title).to.equal('Renamed');
    expect(chat?.running).to.equal(true);
    expect(chat?.revision).to.equal(2);
    expect(chat?.deltaSeq).to.equal(2);
    expect(chat?.entries).to.deep.equal([{ role: 'assistant', content: 'Hello', reasoning: 'think' }]);

    mirror.readAndReceive({ kind: 'closed', chatId: 1 });
    expect(mirror.byFileId('file-1')).to.equal(null);
    expect(mirror.list()).to.deep.equal([]);
    expect(changes.map((change) => change.kind)).to.deep.equal(['entries', 'delta', 'delta', 'meta', 'closed']);
    expect(errors).to.deep.equal([]);
  });

  it('queues events during an in-flight load, drops pieces the snapshot holds, and replays later pieces', async () => {
    let resolveLoad!: (value: unknown) => void;
    const mirror = new ChatMirror(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
      () => undefined,
    );
    const loading = mirror.load();

    // Events land on the stream while /api/chat/sessions is still in flight.
    mirror.readAndReceive({ kind: 'delta', chatId: 1, revision: 1, seq: 1, index: 0, content: 'Hel' });
    mirror.readAndReceive({ kind: 'delta', chatId: 1, revision: 1, seq: 2, index: 0, content: 'lo' });

    // The snapshot already contains delta 1 but not delta 2.
    resolveLoad([
      session({
        revision: 1,
        deltaSeq: 1,
        running: true,
        entries: [{ role: 'assistant', content: 'Hel' }],
      }),
    ]);
    await loading;

    const chat = mirror.byChatId(1);
    expect(chat?.deltaSeq).to.equal(2);
    expect(chat?.entries).to.deep.equal([{ role: 'assistant', content: 'Hello' }]);
  });

  it('resyncs on a revision gap or a delta sequence gap and emits reload', async () => {
    let loads = 0;
    const snapshots: MirrorChat[][] = [
      [session({ revision: 1, deltaSeq: 1, entries: [{ role: 'assistant', content: 'A' }] })],
      [session({ revision: 1, deltaSeq: 3, entries: [{ role: 'assistant', content: 'ABC' }] })],
      [session({ revision: 4, deltaSeq: 3, entries: [{ role: 'assistant', content: 'ABC' }, { role: 'user', content: 'next' }] })],
    ];
    const changes: MirrorChange[] = [];
    const mirror = new ChatMirror(async () => snapshots[loads++] ?? [], () => undefined);
    mirror.subscribe((change) => {
      changes.push(change);
    });
    await mirror.load();

    // Delta seq 3 skips seq 2: triggers resync.
    mirror.readAndReceive({ kind: 'delta', chatId: 1, revision: 1, seq: 3, index: 0, content: 'C' });
    await tick();
    expect(loads).to.equal(2);
    expect(mirror.byChatId(1)?.entries[0]?.content).to.equal('ABC');

    // Revision 4 skips revisions 2 and 3: triggers resync.
    mirror.readAndReceive({ kind: 'splice', chatId: 1, revision: 4, index: 1, remove: 0, entries: [{ role: 'user', content: 'next' }] });
    await tick();
    expect(loads).to.equal(3);
    expect(mirror.byChatId(1)?.revision).to.equal(4);
    expect(changes.map((change) => change.kind)).to.deep.equal(['reload', 'reload']);
  });

  it('adopts a newly created chat and ignores the duplicate stream chat event', () => {
    const changes: MirrorChange[] = [];
    const mirror = new ChatMirror(async () => [], () => undefined);
    mirror.subscribe((change) => {
      changes.push(change);
    });

    const adopted = mirror.adopt(session({ id: 'file-2', chatId: 2, title: 'Chat 2' }));
    expect(adopted?.id).to.equal('file-2');

    // The same chat arriving over SSE does not emit a duplicate change.
    mirror.readAndReceive({ kind: 'chat', chat: coreChat({ id: 'file-2', chatId: 2, title: 'Chat 2' }) });
    expect(mirror.list()).to.have.lengthOf(1);
    expect(changes).to.deep.equal([{ kind: 'chat', chatId: 2 }]);
  });

  it('carries the token usage of a chat: a whole chat and a meta event set the counts, zero is a count, and an absent count clears', async () => {
    const mirror = new ChatMirror(async () => [session({ contextTokens: 12_000 })], () => undefined);
    await mirror.load();
    const chat = mirror.byChatId(1);
    if (!chat) {
      throw new Error('The mirror holds no chat.');
    }
    expect(chat.contextTokens).to.equal(12_000);
    expect(chat.outputTokens).to.equal(undefined);

    /** One meta event of the chat at the next revision, carrying the fields a case names. */
    const meta = (fields: Record<string, unknown>): Record<string, unknown> => ({
      kind: 'meta',
      chat: {
        id: 1,
        fileId: 'file-1',
        title: 'Chat 1',
        createdAt: '2026-01-01T00:00:00.000Z',
        running: false,
        revision: chat.revision + 1,
        deltaSeq: chat.deltaSeq,
        ...fields,
      },
    });
    const cases: readonly {
      readonly fields: Record<string, unknown>;
      readonly reads: { readonly contextTokens: number | undefined; readonly outputTokens: number | undefined };
    }[] = [
      { fields: { contextTokens: 0, outputTokens: 340 }, reads: { contextTokens: 0, outputTokens: 340 } },
      { fields: { contextTokens: 24_500 }, reads: { contextTokens: 24_500, outputTokens: undefined } },
      { fields: {}, reads: { contextTokens: undefined, outputTokens: undefined } },
    ];
    for (const item of cases) {
      mirror.readAndReceive(meta(item.fields));
      expect({ contextTokens: chat.contextTokens, outputTokens: chat.outputTokens }).to.deep.equal(item.reads);
    }
  });
});
