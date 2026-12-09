/**
 * The chat mirror of the phone page: the counterpart of the chat client of the workspace page
 * (`src/renderer/chat-client.ts`) over the event stream of the remote server. It keeps one session
 * per chat for the life of the chat and applies the state changes the engine pushes on the `chat`
 * events in place, so a view that holds a chat reads its changes. A session lists by its file id,
 * the id of every chat route of the server, and carries the runtime id, the revision, and the piece
 * count the events name. A change the mirror cannot place (a chat it holds not yet, a gap in the
 * revisions, or a gap in the pieces) orders a fresh read of the whole list. The changes that arrive
 * while a read runs wait and replay after it: a piece the read already holds drops by its number.
 */

import {
  readChatEvent,
  type CoreChatEntry,
  type CoreChatEvent,
  type CoreChatMeta,
  type CoreSystemPrompt,
} from '../../shared/core-api.js';

/** One chat session of the phone page: the shape the server lists, with the runtime id, the
 * revision, and the piece count the events name. */
export interface MirrorChat {
  /** The session file id, the id of every chat route of the server. */
  readonly id: string;
  /** The runtime id of the chat, the one the `chat` events name. */
  readonly chatId: number;
  readonly createdAt: string;
  title: string;
  /** The entries of the chat in the shape the engine stores them: a reply carries its reasoning
   * and its tool calls, and a tool result carries the call it answers. */
  entries: CoreChatEntry[];
  /** Counts the state changes of the chat. A repeated change, or one a whole read already carried,
   * changes nothing, and a gap orders a fresh read. */
  revision: number;
  /** Counts the streamed pieces of the chat. A piece of a lower number is stale, and a gap orders a
   * fresh read. */
  deltaSeq: number;
  /** True while an agent turn of the chat runs. */
  running: boolean;
  /** The system prompt the chat bound on its first message, when it sent one. */
  systemPrompt?: CoreSystemPrompt;
  /** The draft task the chat waits for. Its first send dispatches the task into the chat. */
  waitingTaskId?: string;
  /** The provider account and the model the chat bound on its first message, when it sent one. */
  boundProviderId?: string;
  boundModel?: string;
  /** The context tokens of the last request, when the provider reported usage. */
  contextTokens?: number;
  /** The output tokens of the whole chat, summed over the requests the provider reported. */
  outputTokens?: number;
}

/** One chat state change the views render from. */
export type MirrorChange =
  | { readonly kind: 'reload' } |
  { readonly kind: 'chat' | 'closed'; readonly chatId: number } |
  { readonly kind: 'entries'; readonly chatId: number } |
  { readonly kind: 'meta'; readonly chatId: number; readonly runningChanged: boolean } |
  { readonly kind: 'delta'; readonly chatId: number; readonly index: number; readonly entry: CoreChatEntry };

/** Reads one session the server lists. Returns null on an invalid shape. */
export function readMirrorChat(value: unknown): MirrorChat | null {
  if (typeof value !== 'object' || !value) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.id !== 'string' ||
    typeof candidate.chatId !== 'number' ||
    !Array.isArray(candidate.entries) ||
    typeof candidate.revision !== 'number' ||
    typeof candidate.deltaSeq !== 'number'
  ) {
    return null;
  }
  return value as MirrorChat;
}

/** Reads one whole chat the engine pushes on a `chat` event: the core shape names the runtime id
 * `id` and the session file `fileId`. Returns null on an invalid shape. */
function readWholeChat(value: unknown): MirrorChat | null {
  if (typeof value !== 'object' || !value) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.id !== 'number' ||
    typeof candidate.fileId !== 'string' ||
    !Array.isArray(candidate.entries) ||
    typeof candidate.revision !== 'number' ||
    typeof candidate.deltaSeq !== 'number'
  ) {
    return null;
  }
  const { id: chatId, fileId, ...rest } = candidate;
  return { chatId, id: fileId, ...rest } as unknown as MirrorChat;
}

/** True on one chat state the engine pushes on a `meta` event: the fields the mirror keeps. */
function isMeta(value: CoreChatMeta): boolean {
  return typeof value.id === 'number' && typeof value.revision === 'number' && typeof value.deltaSeq === 'number';
}

/** The state fields of one chat, the entries aside, as the core sends them on a `meta` event and on
 * a whole chat. */
type MetaFields = Pick<
  CoreChatMeta,
  'title' |
    'revision' |
    'deltaSeq' |
    'running' |
    'systemPrompt' |
    'waitingTaskId' |
    'boundProviderId' |
    'boundModel' |
    'contextTokens' |
    'outputTokens'
>;

/** Copies the state of one chat onto its mirror, the entries aside. */
function applyMeta(chat: MirrorChat, meta: MetaFields): void {
  chat.title = meta.title;
  chat.revision = meta.revision;
  chat.deltaSeq = meta.deltaSeq;
  chat.running = meta.running;
  if (meta.systemPrompt) {
    chat.systemPrompt = meta.systemPrompt;
  } else {
    delete chat.systemPrompt;
  }
  if (meta.waitingTaskId) {
    chat.waitingTaskId = meta.waitingTaskId;
  } else {
    delete chat.waitingTaskId;
  }
  if (meta.boundProviderId) {
    chat.boundProviderId = meta.boundProviderId;
  } else {
    delete chat.boundProviderId;
  }
  if (meta.boundModel) {
    chat.boundModel = meta.boundModel;
  } else {
    delete chat.boundModel;
  }
  // Zero tokens is a real count, so only a missing number clears the usage.
  if (typeof meta.contextTokens === 'number') {
    chat.contextTokens = meta.contextTokens;
  } else {
    delete chat.contextTokens;
  }
  if (typeof meta.outputTokens === 'number') {
    chat.outputTokens = meta.outputTokens;
  } else {
    delete chat.outputTokens;
  }
}

/** The chat mirror of the phone page. Every chat state lives in the worker core. */
export class ChatMirror {
  private readonly readSessions: () => Promise<unknown>;
  private readonly onError: (error: unknown) => void;
  /** The runtime ids in creation order. */
  private readonly order: number[] = [];
  private readonly chats = new Map<number, MirrorChat>();
  /** The runtime id of each session file id. */
  private readonly fileIds = new Map<string, number>();
  private readonly listeners = new Set<(change: MirrorChange) => void>();
  /** The in-flight fresh read, when one runs. The changes that arrive meanwhile wait and replay after it. */
  private reading: Promise<void> | null = null;
  private waiting: CoreChatEvent[] = [];

  /**
   * @param readSessions Reads every chat of the engine, in creation order.
   * @param onError Hears the failure of a fresh read the mirror ordered itself.
   */
  constructor(readSessions: () => Promise<unknown>, onError: (error: unknown) => void) {
    this.readSessions = readSessions;
    this.onError = onError;
  }

  /** Reads every chat of the engine into the mirror, in creation order. The read replaces every held
   * chat, drops the ones that left, and replays the changes that arrived meanwhile. A concurrent call
   * joins the read already running. */
  async load(): Promise<void> {
    if (this.reading) {
      return this.reading;
    }
    const task = (async (): Promise<void> => {
      try {
        const answer = await this.readSessions();
        if (!Array.isArray(answer)) {
          throw new Error('The server answered the chat list with an invalid shape.');
        }
        const fresh = answer.map(readMirrorChat).filter((chat): chat is MirrorChat => Boolean(chat));
        const live = new Set(fresh.map((chat) => chat.chatId));
        for (const chatId of [...this.order]) {
          if (!live.has(chatId)) {
            this.remove(chatId);
          }
        }
        for (const chat of fresh) {
          this.install(chat, true);
        }
      } catch (error) {
        this.waiting = [];
        throw error;
      } finally {
        this.reading = null;
      }
      const pending = this.waiting;
      this.waiting = [];
      for (const event of pending) {
        this.receive(event);
      }
    })();
    this.reading = task;
    return task;
  }

  /** Reads every chat in creation order. */
  list(): readonly MirrorChat[] {
    return this.order.map((id) => this.chats.get(id)).filter((chat): chat is MirrorChat => Boolean(chat));
  }

  /** Reads one chat by its session file id, or null when the engine holds none. */
  byFileId(fileId: string): MirrorChat | null {
    const chatId = this.fileIds.get(fileId);
    return typeof chatId === 'number' ? (this.chats.get(chatId) ?? null) : null;
  }

  /** Reads one chat by its runtime id, or null when the engine holds none. */
  byChatId(chatId: number): MirrorChat | null {
    return this.chats.get(chatId) ?? null;
  }

  /** Subscribes to every state change of every chat. */
  subscribe(listener: (change: MirrorChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Reads one pushed change of the stream and applies it. A payload of another shape changes nothing. */
  readAndReceive(payload: unknown): void {
    const event = readChatEvent(payload);
    if (event) {
      this.receive(event);
    }
  }

  /** Lands one whole session a route of the server answered, in the shape the list reads. The
   * change the engine pushes for the same session repeats it. Answers the chat, or null on an
   * invalid shape. */
  adopt(value: unknown): MirrorChat | null {
    const chat = readMirrorChat(value);
    if (!chat) {
      return null;
    }
    if (this.install(chat, false)) {
      this.emit({ kind: 'chat', chatId: chat.chatId });
    }
    return this.chats.get(chat.chatId) ?? null;
  }

  /** Applies one pushed change. */
  private receive(event: CoreChatEvent): void {
    if (this.reading) {
      this.waiting.push(event);
      return;
    }
    if (event.kind === 'chat') {
      const chat = readWholeChat(event.chat);
      if (chat && this.install(chat, false)) {
        this.emit({ kind: 'chat', chatId: chat.chatId });
      }
      return;
    }
    if (event.kind === 'closed') {
      if (this.remove(event.chatId)) {
        this.emit({ kind: 'closed', chatId: event.chatId });
      }
      return;
    }
    // The remaining changes carry their chat in one of two shapes: a state change names it inside.
    const chatId = event.kind === 'meta' ? event.chat.id : event.chatId;
    const chat = this.chats.get(chatId);
    // A change of a chat the mirror holds not yet orders a fresh read: the list brings it.
    if (!chat) {
      this.resync();
      return;
    }
    if (event.kind === 'delta') {
      // A piece from an older revision, or one the mirror already holds, is stale.
      if (event.revision < chat.revision || event.seq <= chat.deltaSeq) {
        return;
      }
      const slot = chat.entries[event.index];
      // A piece from a newer revision or past the next sequence number means the mirror missed a change.
      if (event.revision > chat.revision || event.seq > chat.deltaSeq + 1 || !slot || slot.role !== 'assistant') {
        this.resync();
        return;
      }
      const next: CoreChatEntry = {
        ...slot,
        content: slot.content + (event.content ?? ''),
        ...(event.reasoning ? { reasoning: (slot.reasoning ?? '') + event.reasoning } : {}),
      };
      chat.entries[event.index] = next;
      chat.deltaSeq = event.seq;
      this.emit({ kind: 'delta', chatId, index: event.index, entry: next });
      return;
    }
    const incoming = event.kind === 'meta' ? event.chat.revision : event.revision;
    // A repeated change, or one a whole read already carried, changes nothing.
    if (incoming <= chat.revision) {
      return;
    }
    // A gap means the mirror missed a change: the list reads fresh.
    if (incoming > chat.revision + 1 || (event.kind === 'splice' && event.index > chat.entries.length)) {
      this.resync();
      return;
    }
    if (event.kind === 'meta') {
      // A meta event whose piece count jumped past the applied pieces means the mirror missed deltas.
      if (!isMeta(event.chat) || event.chat.deltaSeq > chat.deltaSeq) {
        this.resync();
        return;
      }
      const wasRunning = chat.running;
      applyMeta(chat, event.chat);
      this.emit({ kind: 'meta', chatId, runningChanged: wasRunning !== chat.running });
      return;
    }
    chat.revision = incoming;
    chat.entries.splice(event.index, event.remove, ...event.entries);
    this.emit({ kind: 'entries', chatId });
  }

  /** Lands one whole chat in the mirror: a new chat, or the fresh read of a held one. Answers false
   * on a repeat: a whole chat that is not newer than the applied changes, in its revision or in its
   * pieces. */
  private install(core: MirrorChat, replace: boolean): boolean {
    const existing = this.chats.get(core.chatId);
    if (
      existing &&
      !replace &&
      (core.revision < existing.revision || (core.revision === existing.revision && core.deltaSeq <= existing.deltaSeq))
    ) {
      return false;
    }
    if (!existing) {
      const chat: MirrorChat = { ...core, entries: [...core.entries] };
      this.chats.set(core.chatId, chat);
      this.fileIds.set(core.id, core.chatId);
      this.order.push(core.chatId);
      return true;
    }
    existing.entries.splice(0, existing.entries.length, ...core.entries);
    applyMeta(existing, core);
    return true;
  }

  /** Removes one chat from the mirror. False when the mirror held none. */
  private remove(chatId: number): boolean {
    const chat = this.chats.get(chatId);
    if (!chat || !this.chats.delete(chatId)) {
      return false;
    }
    this.fileIds.delete(chat.id);
    this.order.splice(this.order.indexOf(chatId), 1);
    return true;
  }

  /** Reads the whole list fresh, then tells the views to render it whole. A read already running
   * covers the gap. */
  private resync(): void {
    if (this.reading) {
      return;
    }
    void this.load()
      .then(() => {
        this.emit({ kind: 'reload' });
      })
      .catch((error: unknown) => {
        // The next change that cannot be placed orders another read.
        this.onError(error);
      });
  }

  /** Fires every listener with one change. */
  private emit(change: MirrorChange): void {
    for (const listener of this.listeners) {
      listener(change);
    }
  }
}
