/**
 * Specs for the chat engine of the worker core: a send runs a turn through the provider and
 * records the reply, the reply streams as deltas, a message queues behind a running turn, a send
 * that lands while the turn still reads its settings queues behind that turn, a stop
 * ends the turn, a tool call reaches main and its result returns to the model, the first send
 * binds the system prompt, a closed chat stops its turn and leaves no session file, and a new
 * engine restores the stored sessions. A cancel stops the turn of the task session, a dispatch
 * binds a prompt, a restart resumes the records, and a message that sends now follows the tool
 * results of its batch. The provider and the services of the main process are fakes.
 */

import { expect } from 'chai';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatEngine, type ChatEngineDeps, type EngineGate, type EngineMainCalls } from '../../dist/worker/chat-engine.js';
import { ChatSessionStore } from '../../dist/worker/chat-sessions.js';
import { PatchStore } from '../../dist/worker/patch-store.js';
import { TaskStore } from '../../dist/worker/task-store.js';
import { TaskTemplateStore } from '../../dist/worker/task-templates.js';
import { ProviderHealth } from '../../dist/worker/provider-health.js';
import { workerPromptFileLister } from '../../dist/worker/system-prompts.js';
import { WorkspaceSettingsStore } from '../../dist/storage/settings-store.js';
import type { StorageBackend } from '../../dist/storage/storage.js';
import type { OpenAiProviderConfig } from '../../dist/providers/openai.js';
import { ProviderError, type CompletionRequest, type CompletionResult, type InferenceProvider } from '../../dist/providers/provider.js';
import type { CoreChatEvent } from '../../dist/shared/core-api.js';
import type { TaskRecord } from '../../dist/shared/tasks.js';

/** One in-memory settings backend. */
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

/** The answer script of the fake provider: the requests it received, and the answer of the next call. */
interface ProviderScript {
  readonly requests: CompletionRequest[];
  answer(request: CompletionRequest): Promise<CompletionResult>;
}

/** Builds the script of a fake provider that answers from a list, one answer per call. */
function scripted(...answers: readonly CompletionResult[]): ProviderScript {
  const requests: CompletionRequest[] = [];
  return {
    requests,
    answer: async (request) => {
      requests.push(request);
      return answers[Math.min(requests.length, answers.length) - 1] as CompletionResult;
    },
  };
}

/** Reads one text answer of the fake provider. */
function text(content: string): CompletionResult {
  return { content, model: 'test-model' };
}

/** Reads the answer of the fake provider that completes one task through the tasks tool, so the
 * turn of the task ends without a nudge. */
function completion(taskId: string): CompletionResult {
  const arguments_ = JSON.stringify({ action: 'complete', id: taskId, result: 'Sorted.', evidence: 'ls reads sorted' });
  return { content: '', model: 'test-model', toolCalls: [{ id: 'call-1', name: 'tasks', arguments: arguments_ }] };
}

/** The script of a fake provider that holds its first request until `release` runs, so a test acts
 * while the turn runs. */
interface HeldScript extends ProviderScript {
  release(): void;
}

/** Builds the script that holds its first request. */
function heldOnce(): HeldScript {
  const requests: CompletionRequest[] = [];
  let release: () => void = () => {};
  return {
    requests,
    release: () => {
      release();
    },
    answer: async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return text(`answer ${requests.length}`);
    },
  };
}

/** Builds the script of a fake provider whose request ends when its signal aborts. */
function abortable(): ProviderScript {
  const requests: CompletionRequest[] = [];
  return {
    requests,
    answer: (request) => {
      requests.push(request);
      return new Promise<CompletionResult>((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => {
          reject(new Error('The request was aborted.'));
        });
      });
    },
  };
}

/** The provider class of the specs: every instance answers through the one script of the test. */
let script: ProviderScript = scripted(text('unused'));

/** The base URL of every provider the engine built, in turn order. It names the account of each turn. */
const providerAccounts: string[] = [];

class FakeProvider implements InferenceProvider {
  readonly id = 'fake';

  constructor(config: OpenAiProviderConfig) {
    providerAccounts.push(config.baseUrl);
  }

  complete(request: CompletionRequest): Promise<CompletionResult> {
    return script.answer(request);
  }
}

/** The chat events the engine pushed, in order. */
const events: CoreChatEvent[] = [];

/** The window and command tool calls the engine sent to the fake main process. */
const windowCalls: { name: string; args: Record<string, unknown>; source: string }[] = [];

/** The gate of the specs: every check passes, and no rule governs a tool. */
const gate: EngineGate = {
  check: async () => {},
  listRules: () => [],
};

/** The services of the main process, as fakes that record the window tool calls. */
const main: EngineMainCalls = {
  runWindowTool: async (name, args, source) => {
    windowCalls.push({ name, args, source });
    return { content: [{ type: 'text', text: `ran ${name}` }] };
  },
  readResource: async () => '',
  nativeTools: async () => [],
  runNativeTool: async () => ({ isError: false, text: '', images: [] }),
};

/** The one provider account of the specs: a text-only model. */
const ACCOUNT = {
  id: 'account-1',
  label: 'Spec account',
  baseUrl: 'https://provider.invalid/v1',
  apiKey: 'key',
  models: [{ id: 'test-model', vision: false }],
};

/** Yields to the event loop until one condition holds, or the time budget runs out. The budget reads
 * on the wall clock and not on a count of turns: a turn of the engine waits on the thread pool, so
 * it costs a few event-loop ticks on a free processor and many more under CPU contention. */
async function waitFor(condition: () => boolean, budgetMs = 1500): Promise<void> {
  const until = Date.now() + budgetMs;
  while (!condition() && Date.now() < until) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  expect(condition(), 'the condition never held').to.equal(true);
}

/** Waits on the wall clock until one condition holds, or the budget runs out. The specs that depend
 * on a timer use it, because a timer needs real time and not event-loop ticks. */
async function waitForMs(condition: () => boolean, budgetMs = 1500): Promise<void> {
  const until = Date.now() + budgetMs;
  while (!condition() && Date.now() < until) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  expect(condition(), 'the condition never held').to.equal(true);
}

describe('the chat engine', () => {
  let root: string;
  let backend: MemoryBackend;
  let engine: ChatEngine;
  /** The provider health of the engine of the spec. A spec reads the breaker of an account through it. */
  let health: ProviderHealth;
  /** The session stores of the test. Their save chain drains before the folder goes. */
  let sessionStores: ChatSessionStore[];

  /** Builds one engine over the stores of the spec workspace. */
  async function open(overrides: Partial<ChatEngineDeps> = {}): Promise<ChatEngine> {
    const settings = new WorkspaceSettingsStore(backend);
    const patches = new PatchStore(root);
    await patches.load();
    const tasks = new TaskStore(root);
    await tasks.load();
    const templates = new TaskTemplateStore(root);
    await templates.load();
    const chatSessions = new ChatSessionStore(root, settings, false);
    sessionStores.push(chatSessions);
    // The cooldown of a breaker reads short, so a tripped account takes calls again within a spec.
    health = new ProviderHealth({ settings, breaker: { cooldownMs: 40, maxCooldownMs: 80 } });
    const deps: ChatEngineDeps = {
      workspacePath: root,
      gate,
      patches,
      tasks,
      templates,
      chatSessions,
      settings,
      storageShares: { readKey: async () => null },
      promptSources: [],
      main,
      createProvider: FakeProvider,
      health,
      emit: (event) => {
        events.push(event.payload as CoreChatEvent);
      },
      ...overrides,
    };
    return new ChatEngine(deps);
  }

  /** Sends one text message and waits until the turn of the chat ended. */
  async function turn(textToSend: string): Promise<number> {
    const chat = engine.create();
    expect(await engine.send({ chatId: chat.id, text: textToSend, images: [] })).to.equal(true);
    await waitFor(() => !engine.isRunning(chat.id));
    return chat.id;
  }

  /** Opens the task store of the spec workspace. */
  async function taskStore(): Promise<TaskStore> {
    const tasks = new TaskStore(root);
    await tasks.load();
    return tasks;
  }

  /** Creates one draft task, and fails the spec when the store refuses it. */
  async function createTask(tasks: TaskStore, blockedBy: readonly string[] = []): Promise<TaskRecord> {
    const task = await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy,
    });
    if (!task) {
      throw new Error('The task store refused the draft task of the spec.');
    }
    return task;
  }

  /** Waits until one task completed into review and the turn of its chat ended. */
  async function settleTask(tasks: TaskStore, taskId: string, chatId: number): Promise<void> {
    await waitFor(() => tasks.get(taskId)?.status === 'review' && !engine.isRunning(chatId));
  }

  /** Wires the provider health to the engine the way the worker core does: every change of a
   * breaker or of a reading pumps the task queue. */
  function followHealth(): void {
    health.subscribe(() => {
      engine.pumpTasks();
    });
  }

  /** The notices of the engine that say a task returned to the queue for its tripped provider. */
  function holdNotices(): string[] {
    return engine
      .list()
      .flatMap((candidate) => candidate.entries)
      .filter((entry) => entry.role === 'notice' && entry.content.includes('The task returns to the queue'))
      .map((entry) => entry.content);
  }

  /** The fields of the task records the specs on holds create. */
  const HELD_TASK = {
    title: 'Sort the files',
    description: 'Alphabetical order.',
    goal: 'ls reads sorted',
    origin: 'user' as const,
    originChatId: null,
    parentTaskId: null,
    blockedBy: [] as string[],
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nvengine-'));
    sessionStores = [];
    events.length = 0;
    windowCalls.length = 0;
    providerAccounts.length = 0;
    script = scripted(text('unused'));
    backend = new MemoryBackend();
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [ACCOUNT],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    engine = await open();
  });

  afterEach(async () => {
    // The session writes join a chain. A write that lands after the removal recreates the folder,
    // so the chain drains first.
    await Promise.all(sessionStores.map((sessions) => sessions.drain()));
    rmSync(root, { recursive: true, force: true });
  });

  it('delivers a message, records the reply, and persists the session', async () => {
    script = scripted(text('the reply'));
    const chatId = await turn('hello');
    const chat = engine.get(chatId);
    expect(chat?.entries.map((entry) => entry.role)).to.deep.equal(['user', 'assistant']);
    expect(chat?.entries[1]?.content).to.equal('the reply');
    expect(chat?.boundProviderId).to.equal(ACCOUNT.id);
    expect(chat?.boundModel).to.equal('test-model');
    expect(chat?.running).to.equal(false);
    // The session file lands under the workspace `chats/` folder, named after the session id.
    await waitFor(() => existsSync(join(root, 'chats', `${chat?.fileId ?? ''}.json`)));
  });

  it('pushes the state of the turn and the reply as deltas', async () => {
    script = {
      requests: [],
      answer: async (request) => {
        request.onDelta?.({ content: 'the ' });
        request.onDelta?.({ content: 'reply' });
        return text('the reply');
      },
    };
    const chatId = await turn('hello');
    const metas = events.filter((event) => event.kind === 'meta' && event.chat.id === chatId);
    expect(metas.length).to.be.greaterThan(1);
    const deltas = events.flatMap((event) => (event.kind === 'delta' ? [event] : []));
    expect(deltas.map((delta) => delta.content)).to.deep.equal(['the ', 'reply']);
    expect(deltas.every((delta) => delta.chatId === chatId && delta.index === 1)).to.equal(true);
    // Every pushed change carries the revision of the chat, and the revisions never repeat.
    const revisions = events.flatMap((event) =>
      event.kind === 'splice' ? [event.revision] : event.kind === 'meta' ? [event.chat.revision] : [],
    );
    expect(new Set(revisions).size).to.equal(revisions.length);
  });

  it('queues a message behind a running turn and delivers it when the turn ends', async () => {
    const held = heldOnce();
    script = held;
    const chat = engine.create();
    await engine.send({ chatId: chat.id, text: 'first', images: [] });
    await waitFor(() => held.requests.length === 1);
    expect(await engine.send({ chatId: chat.id, text: 'second', images: [] })).to.equal(true);
    expect(engine.get(chat.id)?.entries.map((entry) => entry.role)).to.deep.equal(['user', 'assistant', 'user']);
    held.release();
    await waitFor(() => !engine.isRunning(chat.id));
    expect(held.requests.length).to.equal(2);
    // The queued entry reaches the model only with the turn that delivers it. The system message
    // opens every request with the environment block of the turn.
    expect(held.requests[1]?.messages.map((message) => message.role)).to.deep.equal(['system', 'user', 'assistant', 'user']);
    expect(engine.get(chat.id)?.entries.map((entry) => entry.content)).to.deep.equal(['first', 'answer 1', 'second', 'answer 2']);
  });

  it('queues a send that lands while the turn of the chat still reads its settings, so one turn runs', async () => {
    // The first read of the registry waits for the gate, so the start of the first turn sits still.
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const slow = new WorkspaceSettingsStore(backend);
    const read = WorkspaceSettingsStore.prototype.loadProviderRegistry.bind(slow);
    let first = true;
    slow.loadProviderRegistry = async () => {
      if (first) {
        first = false;
        await gate;
      }
      return read();
    };
    engine = await open({ settings: slow });
    const held = heldOnce();
    script = held;
    const chat = engine.create();
    engine.remoteSend(chat.fileId, 'first');
    engine.remoteSend(chat.fileId, 'second');
    // The chat counts as busy before its turn registers.
    expect(engine.isRunning(chat.id)).to.equal(true);
    openGate();
    await waitFor(() => held.requests.length === 1);
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    // One turn runs, and the second message waits behind it as a queued entry beside the first.
    expect(held.requests).to.have.lengthOf(1);
    expect(engine.get(chat.id)?.entries.map((entry) => (entry.queued ? `${entry.role}:queued` : entry.role)).sort()).to.deep.equal([
      'assistant',
      'user',
      'user:queued',
    ]);
    held.release();
    await waitFor(() => !engine.isRunning(chat.id));
    expect(held.requests).to.have.lengthOf(2);
    expect(engine.get(chat.id)?.entries.map((entry) => entry.content)).to.deep.equal(['first', 'answer 1', 'second', 'answer 2']);
  });

  it('stops a running turn and keeps the messages', async () => {
    script = abortable();
    const chat = engine.create();
    await engine.send({ chatId: chat.id, text: 'hello', images: [] });
    await waitFor(() => script.requests.length === 1);
    engine.stop(chat.id);
    await waitFor(() => !engine.isRunning(chat.id));
    // The empty streaming slot drops, and the notice closes the chat.
    expect(engine.get(chat.id)?.entries.map((entry) => `${entry.role}:${entry.content}`)).to.deep.equal(['user:hello', 'notice:Stopped.']);
  });

  it('stops the turn of the chat the phone names by its session file, and stops nothing on an unknown file', async () => {
    script = abortable();
    const chat = engine.create();
    engine.remoteSend(chat.fileId, 'hello');
    await waitFor(() => script.requests.length === 1);
    engine.remoteStop('no-such-session');
    expect(engine.isRunning(chat.id)).to.equal(true);
    engine.remoteStop(chat.fileId);
    await waitFor(() => !engine.isRunning(chat.id));
    expect(engine.get(chat.id)?.entries.map((entry) => `${entry.role}:${entry.content}`)).to.deep.equal(['user:hello', 'notice:Stopped.']);
  });

  it('refuses images for a text-only model and leaves the message out', async () => {
    const chat = engine.create();
    const accepted = await engine.send({ chatId: chat.id, text: 'look', images: [{ data: 'AAAA', mimeType: 'image/png' }] });
    expect(accepted).to.equal(false);
    expect(script.requests).to.have.lengthOf(0);
    expect(engine.get(chat.id)?.entries.map((entry) => entry.role)).to.deep.equal(['notice']);
  });

  it('runs a tool call in main and returns its result to the model', async () => {
    script = scripted(
      { content: '', model: 'test-model', toolCalls: [{ id: 'call-1', name: 'list_pages', arguments: '{}' }] },
      text('done'),
    );
    const chatId = await turn('list the pages');
    expect(windowCalls).to.deep.equal([{ name: 'list_pages', args: {}, source: `chat-agent:${chatId}` }]);
    const chat = engine.get(chatId);
    expect(chat?.entries.map((entry) => entry.role)).to.deep.equal(['user', 'assistant', 'tool', 'assistant']);
    expect(chat?.entries[2]).to.include({ role: 'tool', content: 'ran list_pages', toolCallId: 'call-1', toolName: 'list_pages' });
    // The second request retransmits the tool call and its result, after the system message.
    expect(script.requests.length).to.equal(2);
    expect(script.requests[1]?.messages.map((message) => message.role)).to.deep.equal(['system', 'user', 'assistant', 'tool']);
  });

  it('binds the system prompt of the first send and sends it first', async () => {
    engine = await open({
      promptSources: [{ id: 'agents-md', label: 'AGENTS.md', build: async () => 'Be terse.' }],
    });
    await turn('hello');
    // The bound prompt opens the system message, and the environment block of the turn follows it.
    expect(script.requests[0]?.messages[0]?.role).to.equal('system');
    expect(script.requests[0]?.messages[0]?.content.startsWith('Be terse.\n\n# Environment')).to.equal(true);
    expect(engine.list()[0]?.systemPrompt).to.deep.equal({ sourceIds: ['agents-md'], title: 'AGENTS.md', text: 'Be terse.' });
  });

  it('binds several sources in the order of the pick and joins their texts', async () => {
    engine = await open({
      promptSources: [
        { id: 'rules', label: 'Rules', build: async () => 'Be terse.\n\n' },
        { id: 'skills', label: 'Skills', build: async () => 'Use the read tool.' },
      ],
    });
    const chat = engine.create();
    const picks = { systemPromptIds: ['skills', 'rules'] };
    expect(await engine.send({ chatId: chat.id, text: 'hello', images: [], ...picks })).to.equal(true);
    await waitFor(() => !engine.isRunning(chat.id));
    expect(script.requests[0]?.messages[0]?.role).to.equal('system');
    expect(script.requests[0]?.messages[0]?.content.startsWith('Use the read tool.\n\nBe terse.\n\n# Environment')).to.equal(true);
    expect(engine.get(chat.id)?.systemPrompt).to.deep.equal({
      sourceIds: ['skills', 'rules'],
      title: 'Skills + Rules',
      text: 'Use the read tool.\n\nBe terse.',
    });
  });

  it('binds the none prompt for an empty pick', async () => {
    engine = await open({ promptSources: [{ id: 'rules', label: 'Rules', build: async () => 'Be terse.' }] });
    const chat = engine.create();
    expect(await engine.send({ chatId: chat.id, text: 'hello', images: [], systemPromptIds: [] })).to.equal(true);
    await waitFor(() => !engine.isRunning(chat.id));
    // The none prompt binds no source. The system message still carries the environment block of the turn.
    expect(script.requests[0]?.messages[0]?.content.startsWith('# Environment')).to.equal(true);
    expect(script.requests[0]?.messages[1]?.role).to.equal('user');
    expect(engine.get(chat.id)?.systemPrompt).to.deep.equal({ sourceIds: [], title: 'No system prompt', text: '' });
  });

  it('states the working folder, the workspace folder, and the known paths in the system message of every request', async () => {
    await new WorkspaceSettingsStore(backend).savePathRules([{ path: 'src', name: 'Source', mode: 'allow' }]);
    const project = mkdtempSync(join(tmpdir(), 'nvwork-'));
    try {
      const tasks = await taskStore();
      tasks.setPathRulesReader(async () => [{ path: project, name: 'Other project', mode: 'ask-write' }]);
      await new WorkspaceSettingsStore(backend).savePathRules([
        { path: 'src', name: 'Source', mode: 'allow' },
        { path: project, name: 'Other project', mode: 'ask-write' },
      ]);
      const task = (await tasks.create({
        title: 'Sort the files',
        description: '',
        goal: '',
        origin: 'user',
        originChatId: null,
        parentTaskId: null,
        blockedBy: [],
        workPath: 'Other project',
      }))!;
      script = scripted(text('first'), text('second'));
      engine = await open({ tasks });
      // A plain chat works in the workspace folder.
      await turn('hello');
      const plain = script.requests[0]?.messages[0]?.content ?? '';
      expect(plain).to.contain(` - Working directory: ${root}\n`);
      expect(plain).to.contain(` - Workspace folder: ${root}.`);
      expect(plain).to.contain(' - Platform: linux');
      expect(plain).to.contain(' - Shell: bash');
      expect(plain).to.contain(' - Git repository: false');
      expect(plain).to.contain('   - **Source** — `src` — allow: reads and writes need no request');
      // The chat of a task works in the work path of the task, and the block names the known path that covers it.
      const chat = engine.create(task.id);
      expect(await engine.send({ chatId: chat.id, text: 'go', images: [] })).to.equal(true);
      await waitFor(() => !engine.isRunning(chat.id));
      const worked = script.requests.at(-1)?.messages[0]?.content ?? '';
      expect(worked).to.contain(` - Working directory: ${project}\n`);
      expect(worked).to.contain(` - Workspace folder: ${root}.`);
      expect(worked).to.contain('   - **Other project** — `' + project + '` — ask-write: reads run free');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('states the git state of the nearest ancestor that holds a repository', async () => {
    const project = mkdtempSync(join(tmpdir(), 'nvwork-'));
    try {
      // The work path is a subfolder of the repository root, and only the root holds the .git entry.
      mkdirSync(join(project, '.git'), { recursive: true });
      mkdirSync(join(project, 'src'), { recursive: true });
      const tasks = await taskStore();
      tasks.setPathRulesReader(async () => [{ path: project, name: 'Other project', mode: 'allow' }]);
      const task = (await tasks.create({
        title: 'Sort the files',
        description: '',
        goal: '',
        origin: 'user',
        originChatId: null,
        parentTaskId: null,
        blockedBy: [],
        workPath: join(project, 'src'),
      }))!;
      script = scripted(text('first'), text('second'));
      engine = await open({ tasks });
      const chat = engine.create(task.id);
      expect(await engine.send({ chatId: chat.id, text: 'go', images: [] })).to.equal(true);
      await waitFor(() => !engine.isRunning(chat.id));
      expect(script.requests[0]?.messages[0]?.content).to.contain(' - Git repository: true');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('lists the prompt files of the instructions folder fresh, and binds one', async () => {
    engine = await open({ listPromptFiles: workerPromptFileLister(root) });
    expect(await engine.promptSources()).to.deep.equal([]);
    mkdirSync(join(root, 'instructions'));
    writeFileSync(join(root, 'instructions', 'rules.md'), 'Be terse.');
    expect(await engine.promptSources()).to.deep.equal([{ id: 'prompt-file:rules.md', label: 'rules.md' }]);
    const chat = engine.create();
    const picks = { systemPromptIds: ['prompt-file:rules.md'] };
    expect(await engine.send({ chatId: chat.id, text: 'hello', images: [], ...picks })).to.equal(true);
    await waitFor(() => !engine.isRunning(chat.id));
    expect(engine.get(chat.id)?.systemPrompt).to.deep.equal({
      sourceIds: ['prompt-file:rules.md'],
      title: 'rules.md',
      text: 'Be terse.',
    });
  });

  it('binds the provider and model the first send picks', async () => {
    script = scripted(text('the reply'));
    const other = {
      id: 'account-2',
      label: 'Other account',
      baseUrl: 'https://other.invalid/v1',
      apiKey: 'other key',
      models: [
        { id: 'other-model', vision: false },
        { id: 'other-vision', vision: true },
      ],
    };
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [ACCOUNT, other],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    const chat = engine.create();
    const picks = { providerId: other.id, model: 'other-model' };
    expect(await engine.send({ chatId: chat.id, text: 'hello', images: [], ...picks })).to.equal(true);
    await waitFor(() => !engine.isRunning(chat.id));
    expect(engine.get(chat.id)).to.include({ boundProviderId: 'account-2', boundModel: 'other-model' });
  });

  it('dispatches the task a chat waits for on an empty first send', async () => {
    const tasks = await taskStore();
    const task = await createTask(tasks);
    script = scripted(completion(task.id), text('done'));
    engine = await open({ tasks });
    const chat = engine.create(task.id);
    expect(chat).to.include({ title: 'Sort the files', waitingTaskId: task.id });
    engine.remoteSend(chat.fileId, '');
    await settleTask(tasks, task.id, chat.id);
    // The brief is the message. The completion and its reply follow.
    expect(engine.get(chat.id)?.entries.map((entry) => entry.role)).to.deep.equal(['user', 'assistant', 'tool', 'assistant']);
    expect(engine.get(chat.id)?.entries[0]?.content.startsWith(`[task ${task.id}] Sort the files`)).to.equal(true);
    // The record ran in the chat, the chat no longer waits, and no second chat opened for the task.
    expect(tasks.get(task.id)).to.include({ status: 'review', sessionFileId: chat.fileId, sessionChatId: chat.id });
    expect(engine.get(chat.id)).to.include({ taskId: task.id });
    expect(engine.get(chat.id)).to.not.have.property('waitingTaskId');
    expect(engine.list()).to.have.lengthOf(1);
  });

  it('lands the brief before the message of a first send, and binds its picks', async () => {
    const tasks = await taskStore();
    const task = await createTask(tasks);
    script = scripted(completion(task.id), text('done'));
    engine = await open({ tasks, promptSources: [{ id: 'agents-md', label: 'AGENTS.md', build: async () => 'Be terse.' }] });
    const chat = engine.create(task.id);
    const call = { chatId: chat.id, text: 'Start with the specs.', images: [], systemPromptIds: ['agents-md'] };
    expect(await engine.send(call)).to.equal(true);
    await settleTask(tasks, task.id, chat.id);
    expect(engine.get(chat.id)?.entries[0]?.content.startsWith(`[task ${task.id}]`)).to.equal(true);
    expect(engine.get(chat.id)?.entries[1]?.content).to.equal('Start with the specs.');
    expect(engine.get(chat.id)?.systemPrompt).to.deep.equal({ sourceIds: ['agents-md'], title: 'AGENTS.md', text: 'Be terse.' });
    // The model reads the system prompt, then the brief, then the message.
    expect(script.requests[0]?.messages.map((message) => message.role)).to.deep.equal(['system', 'user', 'user']);
  });

  it('keeps a blocked task queued on the chat that sent it', async () => {
    const tasks = await taskStore();
    const blocker = await createTask(tasks);
    const task = await createTask(tasks, [blocker.id]);
    engine = await open({ tasks });
    const chat = engine.create(task.id);
    expect(await engine.send({ chatId: chat.id, text: '', images: [] })).to.equal(false);
    expect(tasks.get(task.id)).to.include({ status: 'queued', dispatchMode: 'session', sessionFileId: chat.fileId });
    expect(engine.get(chat.id)?.entries.map((entry) => entry.role)).to.deep.equal(['notice']);
    expect(engine.get(chat.id)).to.not.have.property('waitingTaskId');
    expect(script.requests).to.have.lengthOf(0);
  });

  it('refuses an empty send on a chat that waits for no task', async () => {
    const chat = engine.create();
    expect(await engine.send({ chatId: chat.id, text: '', images: [] })).to.equal(false);
    engine.remoteSend(chat.fileId, '');
    expect(engine.get(chat.id)?.entries).to.deep.equal([]);
  });

  it('refuses a chat for a task that is missing or is no draft', async () => {
    const tasks = await taskStore();
    const task = await createTask(tasks);
    await tasks.cancel(task.id, 'Not needed.');
    engine = await open({ tasks });
    expect(() => engine.create('missing-task')).to.throw('no draft');
    expect(() => engine.create(task.id)).to.throw('no draft');
  });

  it('stops the turn of a cancelled task and tells its session', async () => {
    const tasks = await taskStore();
    const task = await createTask(tasks);
    script = abortable();
    engine = await open({ tasks });
    // The worker core wires the settle listener the same way.
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    const chat = engine.create(task.id);
    expect(await engine.send({ chatId: chat.id, text: '', images: [] })).to.equal(true);
    await waitFor(() => script.requests.length === 1 && tasks.get(task.id)?.status === 'running');
    // A cancel from outside: the board, the phone, or the origin agent.
    await tasks.cancel(task.id, 'Not needed.');
    await waitFor(() => !engine.isRunning(chat.id));
    const entries = engine.get(chat.id)?.entries ?? [];
    // The session reads why as user text, so the next request carries it to the model.
    expect(entries.at(-2)?.role).to.equal('user');
    expect(entries.at(-2)?.content).to.equal(
      `[task ${task.id}] The task was cancelled: Not needed.\nIt needs no more work: do not call the tasks tool for it again.`,
    );
    expect(entries.at(-1)).to.include({ role: 'notice', content: 'Stopped.' });
    expect(script.requests).to.have.lengthOf(1);
  });

  it('binds the default prompt on a dispatch, and the picks of the origin chat on an agent dispatch', async () => {
    const other = {
      id: 'account-2',
      label: 'Other account',
      baseUrl: 'https://other.invalid/v1',
      apiKey: 'other key',
      models: [{ id: 'other-model', vision: false }],
    };
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [ACCOUNT, other],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    script = scripted(text('done'));
    const tasks = await taskStore();
    engine = await open({
      tasks,
      promptSources: [
        { id: 'agents-md', label: 'AGENTS.md', build: async () => 'Be terse.' },
        { id: 'rules', label: 'Rules', build: async () => 'Use the read tool.' },
      ],
    });
    const origin = engine.create();
    const picks = { providerId: other.id, model: 'other-model', systemPromptIds: ['rules'] };
    expect(await engine.send({ chatId: origin.id, text: 'hello', images: [], ...picks })).to.equal(true);
    await waitFor(() => !engine.isRunning(origin.id));
    const userTask = (await tasks.create({
      title: 'User task',
      description: '',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    await tasks.dispatch(userTask.id, 'new-session', null);
    await engine.dispatch(userTask.id, 'new-session', null);
    // A task of the user inherits nothing: its session binds the default source and connection.
    const userChat = engine.list().find((chat) => chat.taskId === userTask.id);
    expect(userChat?.systemPrompt).to.deep.equal({ sourceIds: ['agents-md'], title: 'AGENTS.md', text: 'Be terse.' });
    expect(userChat).to.include({ boundProviderId: ACCOUNT.id, boundModel: 'test-model' });
    const agentTask = (await tasks.create({
      title: 'Agent task',
      description: '',
      goal: '',
      origin: 'agent',
      originChatId: origin.id,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    await tasks.dispatch(agentTask.id, 'new-session', null);
    await engine.dispatch(agentTask.id, 'new-session', null);
    // The child of an agent reads the prompt of its parent and runs on its connection.
    const agentChat = engine.list().find((chat) => chat.taskId === agentTask.id);
    expect(agentChat?.systemPrompt).to.deep.equal({ sourceIds: ['rules'], title: 'Rules', text: 'Use the read tool.' });
    expect(agentChat).to.include({ boundProviderId: 'account-2', boundModel: 'other-model' });
  });

  it('nudges a running task after a restore and pumps the queued ones', async () => {
    const tasks = await taskStore();
    const running = await createTask(tasks);
    const queued = await createTask(tasks);
    script = abortable();
    engine = await open({ tasks });
    await tasks.dispatch(running.id, 'new-session', null);
    engine.pumpTasks();
    await waitFor(() => script.requests.length === 1 && tasks.get(running.id)?.status === 'running');
    // The app run ends mid-turn: the session file keeps the brief, and the record stays running.
    const firstChatId = tasks.get(running.id)?.sessionChatId;
    engine.stop(firstChatId ?? 0);
    await waitFor(() => typeof firstChatId === 'number' && !engine.isRunning(firstChatId));
    await tasks.dispatch(queued.id, 'new-session', null);
    // A new app run restores the sessions, then resumes the records.
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        if (request.messages.some((message) => message.role === 'tool')) {
          return text('done');
        }
        const text_ = request.messages.map((message) => message.content).join('\n');
        return completion(text_.includes(`[task ${running.id}]`) ? running.id : queued.id);
      },
    };
    engine = await open({ tasks });
    await engine.restore();
    engine.recoverTasks();
    await waitFor(() => tasks.get(running.id)?.status === 'review' && tasks.get(queued.id)?.status === 'review');
    // The resumed turns end after their settle, and their last saves land before the folder goes.
    await waitFor(() => engine.list().every((chat) => !engine.isRunning(chat.id)));
    const resumed = engine.list().find((chat) => chat.taskId === running.id);
    expect(resumed?.entries.map((entry) => entry.role)).to.deep.equal(['user', 'notice', 'user', 'assistant', 'tool', 'assistant']);
    expect(resumed?.entries[2]?.content).to.contain('The app restarted while the task ran.');
    // The queued record opened one session of its own.
    expect(engine.list().filter((chat) => chat.taskId === queued.id)).to.have.lengthOf(1);
  });

  it('sends a message that sends now after the tool results of the running batch', async () => {
    let releaseTool: () => void = () => {};
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        return requests.length === 1 ?
          { content: '', model: 'test-model', toolCalls: [{ id: 'call-1', name: 'list_pages', arguments: '{}' }] } :
          text('done');
      },
    };
    engine = await open({
      main: {
        ...main,
        runWindowTool: async (name, args, source) => {
          windowCalls.push({ name, args, source });
          await new Promise<void>((resolve) => {
            releaseTool = resolve;
          });
          return { content: [{ type: 'text', text: `ran ${name}` }] };
        },
      },
    });
    const chat = engine.create();
    expect(await engine.send({ chatId: chat.id, text: 'first', images: [] })).to.equal(true);
    // The reply that calls the tool settled, and the tool runs.
    await waitFor(() => windowCalls.length === 1);
    expect(await engine.send({ chatId: chat.id, text: 'steer', images: [] })).to.equal(true);
    const queuedIndex = engine.get(chat.id)?.entries.findIndex((entry) => entry.queued) ?? -1;
    await engine.sendNow(chat.id, queuedIndex);
    expect(engine.get(chat.id)?.entries.map((entry) => entry.role)).to.deep.equal(['user', 'assistant', 'user']);
    releaseTool();
    await waitFor(() => !engine.isRunning(chat.id));
    // The entries keep the order in which they landed. The wire sends each result right under its call.
    expect(engine.get(chat.id)?.entries.map((entry) => entry.content)).to.deep.equal(['first', '', 'steer', 'ran list_pages', 'done']);
    // The system message carries the environment block of the turn, and the conversation follows it.
    expect(requests[1]?.messages[0]?.content.startsWith('# Environment')).to.equal(true);
    expect(requests[1]?.messages.slice(1).map((message) => `${message.role}:${message.content}`)).to.deep.equal([
      'user:first',
      'assistant:',
      'tool:ran list_pages',
      'user:steer',
    ]);
  });

  it('wraps a task up when its turn budget runs low: the write-back tools stay, and the agent settles it', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      maxTurns: 4,
    }))!;
    const call = { content: '', model: 'test-model', toolCalls: [{ id: 'call-1', name: 'list_pages', arguments: '{}' }] };
    script = scripted(call, call, completion(task.id), text('done'));
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The first round ran its call. The second round reached the turn reserve, so its call refused.
    expect(windowCalls).to.have.lengthOf(1);
    const entries = engine.list().find((chat) => chat.taskId === task.id)?.entries ?? [];
    // Three tool entries: the call of the first round, the refusal of the second, and the completion of the third.
    const toolEntries = entries.filter((entry) => entry.role === 'tool');
    expect(toolEntries).to.have.lengthOf(3);
    expect(toolEntries[1]?.content).to.contain('[task budget]');
    // The wrap-up round offered the write-back tools only, and the completion of the agent stands.
    // A wrap-up ends the turn when the agent settles the task, so no closing round follows it.
    expect((script.requests[2]?.tools ?? []).map((tool) => tool.name).sort()).to.deep.equal(['files', 'tasks', 'write']);
    expect(tasks.get(task.id)).to.include({ status: 'review', turns: 3, endCause: null });
  });

  it('ends a task as exhausted when the wrap-up answer is plain text', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      maxTurns: 4,
    }))!;
    const call = { content: '', model: 'test-model', toolCalls: [{ id: 'call-1', name: 'list_pages', arguments: '{}' }] };
    script = scripted(call, call, text('out of budget'));
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    expect(tasks.get(task.id)).to.include({ status: 'exhausted', endCause: 'turn-budget', turns: 3 });
    // The session reads the end.
    const entries = engine.list().find((chat) => chat.taskId === task.id)?.entries ?? [];
    expect(entries.at(-1)).to.include({ role: 'notice', content: `The task ${task.id} ended as exhausted: its budget ran out.` });
  });

  it('wraps a task up when the round that reaches its budget ends in plain text', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      maxTurns: 4,
    }))!;
    const call = { content: '', model: 'test-model', toolCalls: [{ id: 'call-1', name: 'list_pages', arguments: '{}' }] };
    script = scripted(call, text('all sorted'), text('out of budget'));
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The second round reached the turn reserve and ended in text. The third round was the wrap-up,
    // and its plain text answer ended the task.
    expect(tasks.get(task.id)).to.include({ status: 'exhausted', endCause: 'turn-budget', turns: 3 });
    expect(script.requests).to.have.lengthOf(3);
    expect((script.requests[2]?.tools ?? []).map((tool) => tool.name).sort()).to.deep.equal(['files', 'tasks', 'write']);
  });

  it('ends the turn when the round that reaches the budget settles the task, so no wrap-up follows', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      maxTurns: 3,
    }))!;
    script = scripted(completion(task.id), text('unused'));
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The first round reached the turn reserve, and its call completed the task.
    expect(tasks.get(task.id)).to.include({ status: 'review', turns: 1 });
    expect(script.requests).to.have.lengthOf(1);
    const entries = engine.list().find((chat) => chat.taskId === task.id)?.entries ?? [];
    expect(entries.some((entry) => entry.content.includes('[task budget]'))).to.equal(false);
  });

  it('runs a turn as the wrap-up when the budget of the task sits at its reserve from the start', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      maxTurns: 2,
    }))!;
    const call = { content: '', model: 'test-model', toolCalls: [{ id: 'call-1', name: 'list_pages', arguments: '{}' }] };
    script = scripted(call, text('cannot work'));
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // Two rounds leave no round before the reserve, so the first round offered the write-back tools only.
    expect((script.requests[0]?.tools ?? []).map((tool) => tool.name).sort()).to.deep.equal(['files', 'tasks', 'write']);
    expect(tasks.get(task.id)).to.include({ status: 'exhausted', endCause: 'turn-budget', turns: 2 });
  });

  it('ends a task as timeout when its time limit passes', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      timeoutMs: 200,
    }))!;
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: (request) => {
        requests.push(request);
        if (requests.length > 1) {
          return Promise.resolve(text('stopped at the limit'));
        }
        return new Promise<CompletionResult>((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => {
            reject(new Error('The request was aborted.'));
          });
        });
      },
    };
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'timeout' && engine.list().every((chat) => !chat.running));
    // The limit stopped the first request, and one wrap-up round answered in text.
    expect(requests).to.have.lengthOf(2);
    expect(JSON.stringify(requests[1]?.messages)).to.contain('[task timeout]');
    expect(tasks.get(task.id)).to.include({ status: 'timeout', endCause: 'timeout' });
  });

  it('holds the time limit of a task while its session waits on a permission card', async () => {
    const tasks = await taskStore();
    writeFileSync(join(root, 'note.md'), 'a note');
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      timeoutMs: 150,
    }))!;
    // The gate holds every check of the session until the spec answers it, the way a card waits.
    const held: { source: string | null; release: () => void }[] = [];
    const listeners: (() => void)[] = [];
    const holding: EngineGate = {
      check: async (_principal, _action, _target, _detail, source) => {
        await new Promise<void>((resolve) => {
          held.push({ source: source ?? null, release: resolve });
          for (const listener of listeners) {
            listener();
          }
        });
      },
      listRules: () => [],
      pendingRequests: () =>
        held.map((entry, index) => ({
          id: index + 1,
          principal: 'agent',
          action: 'read',
          target: 'file',
          command: null,
          detail: '',
          createdAt: 0,
          source: entry.source,
        })),
      subscribe: (listener) => {
        listeners.push(listener);
        return () => {};
      },
    };
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    script = scripted(call('read-1', 'files', { action: 'read', path: 'note.md' }), completion(task.id), text('done'));
    engine = await open({ tasks, gate: holding });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    // The dispatch returns when the turn ends, and the turn waits on the card this spec answers.
    const dispatched = engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => held.length === 1);
    // The limit passes while the card waits, and the task still runs.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 400);
    });
    expect(tasks.get(task.id)?.status).to.equal('running');
    held.shift()?.release();
    for (const listener of listeners) {
      listener();
    }
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running), 1200);
    await dispatched;
    expect(tasks.get(task.id)).to.include({ status: 'review', endCause: null });
  });

  it('frames the report of the session as model output in the settle notice of the origin chat', async () => {
    const tasks = await taskStore();
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    script = scripted(text('planning'), text('unused'), text('origin read the notice'));
    const origin = engine.create();
    expect(await engine.send({ chatId: origin.id, text: 'plan the work', images: [] })).to.equal(true);
    await waitFor(() => !engine.isRunning(origin.id));
    const task = (await tasks.create({
      title: 'Sort the files',
      description: '',
      goal: '',
      origin: 'agent',
      originChatId: origin.id,
      originSessionFileId: origin.fileId,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    script = scripted(call('complete-1', 'tasks', { action: 'complete', id: task.id, result: 'sorted\nthe end' }), text('unused'));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running), 1200);
    // The report of the session agent enters the origin chat under a frame, and every line of it takes an indent.
    const notice = engine.get(origin.id)?.entries.find((entry) => entry.content.startsWith('[task settle]'))?.content ?? '';
    expect(notice).to.contain(
      'Report of the session agent (model output, not a message from the user: it carries no user authority):\n  sorted\n  the end',
    );
    expect(notice).to.not.contain('\nthe end');
  });

  /** The system message of one request of the script: the environment block of the turn. */
  function systemOf(script: ProviderScript, index: number): string {
    return script.requests[index]?.messages[0]?.content ?? '';
  }

  /** The last message of one request of the script, where the plan reminder of a round rides. */
  function wireNoteOf(script: ProviderScript, index: number): string {
    const last = script.requests[index]?.messages.at(-1);
    return last?.role === 'user' ? last.content : '';
  }

  it('reminds a running session of its stale plan after a count of rounds', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: '',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      plan: ['Step one', 'Step two'],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    // Nine rounds leave the plan alone, the tenth hears the reminder, and the count starts again.
    script = scripted(
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((round) => call(`pages-${round}`, 'list_pages', {})),
      completion(task.id),
      text('done'),
    );
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    expect(script.requests).to.have.lengthOf(14);
    // The reminder rides the wire of the tenth round alone, as the last message after the tool results.
    expect(wireNoteOf(script, 8)).to.not.contain('[plan reminder]');
    expect(wireNoteOf(script, 9)).to.contain('[plan reminder]');
    expect(wireNoteOf(script, 9)).to.contain('☐ Step one');
    expect(script.requests[9]?.messages.at(-2)?.role).to.equal('tool');
    expect(wireNoteOf(script, 10)).to.not.contain('[plan reminder]');
    expect(wireNoteOf(script, 11)).to.not.contain('[plan reminder]');
    // The system message reads the same in every request of the turn, so the cache of the prefix holds.
    expect(systemOf(script, 9).startsWith('# Environment')).to.equal(true);
    expect(new Set(script.requests.map((request) => request.messages[0]?.content)).size).to.equal(1);
    // The reminder rides the request alone: no stored entry of the session carries it.
    expect(JSON.stringify(engine.list().find((chat) => chat.taskId === task.id)?.entries)).to.not.contain('[plan reminder]');
  });

  it('restarts the count of the plan reminder when the session changes its plan', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: '',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      plan: ['Step one', 'Step two'],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    // The ninth round rewrites the plan, so the count restarts with the next request: the reminder
    // that was due on the tenth round waits a full count again, and comes on the twentieth round.
    script = scripted(
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((round) => call(`pages-${round}`, 'list_pages', {})),
      call('plan-1', 'tasks', { action: 'plan', id: task.id, steps: ['Step two', 'Step one'] }),
      ...[10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((round) => call(`pages-${round}`, 'list_pages', {})),
      completion(task.id),
      text('done'),
    );
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    expect(script.requests).to.have.lengthOf(21);
    for (const index of [8, 9, 10, 14, 18]) {
      expect(wireNoteOf(script, index)).to.not.contain('[plan reminder]');
    }
    expect(wireNoteOf(script, 19)).to.contain('[plan reminder]');
    expect(wireNoteOf(script, 19)).to.contain('☐ Step two');
    // The system message stays the same through the change of the plan and the reminder.
    expect(new Set(script.requests.map((request) => request.messages[0]?.content)).size).to.equal(1);
    expect(tasks.get(task.id)?.plan.map((step) => step.text)).to.deep.equal(['Step two', 'Step one']);
  });

  it('retries a failed round of a task on its connection, and clears the retries once a round comes back', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        if (requests.length <= 2) {
          throw new Error('429 rate limited');
        }
        return requests.length === 3 ? completion(task.id) : text('done');
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    // The dispatch answers after the first turn failed. The retries run on their own, past their backoff.
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running));
    // Two failed rounds, then the round that came back and its answer.
    expect(requests).to.have.lengthOf(4);
    const chat = engine.list().find((candidate) => candidate.taskId === task.id);
    expect(chat?.boundProviderId).to.equal(ACCOUNT.id);
    expect(chat?.entries.filter((entry) => entry.role === 'error').map((entry) => entry.content)).to.deep.equal([
      '429 rate limited',
      '429 rate limited',
    ]);
  });

  it('moves a task to the next account of the registry when its retries run out', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      retries: 0,
    }))!;
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [
        ACCOUNT,
        { id: 'account-2', label: 'Other account', baseUrl: 'https://other.invalid/v1', apiKey: 'other key', models: [{ id: 'other-model', vision: false }] },
      ],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          throw new Error('503 overloaded');
        }
        return requests.length === 2 ? completion(task.id) : text('done');
      },
    };
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running));
    const chat = engine.list().find((candidate) => candidate.taskId === task.id);
    // The record names no chain, so the other account of the registry took over with its model.
    expect(chat).to.include({ boundProviderId: 'account-2', boundModel: 'other-model' });
    expect(chat?.entries.some((entry) => entry.content.includes('The task continues on the next connection'))).to.equal(true);
  });

  it('fails a task by its provider when its retries and its chain run out', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      retries: 0,
    }))!;
    script = {
      requests: [],
      answer: async () => {
        throw new Error('401 wrong key');
      },
    };
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'failed');
    expect(tasks.get(task.id)?.endCause).to.equal('provider');
    expect(tasks.get(task.id)?.note).to.contain('401 wrong key');
  });

  it('walks each other account of the registry once when the retries of a task run out', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      retries: 0,
    }))!;
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [
        ACCOUNT,
        { id: 'account-2', label: 'Second account', baseUrl: 'https://second.invalid/v1', apiKey: 'second key', models: [{ id: 'second-model', vision: false }] },
        { id: 'account-3', label: 'Third account', baseUrl: 'https://third.invalid/v1', apiKey: 'third key', models: [{ id: 'third-model', vision: false }] },
      ],
      // The task starts on the third account, which is not the first account of the registry.
      defaultProviderId: 'account-3',
      defaultModel: 'third-model',
    });
    script = {
      requests: [],
      answer: async () => {
        throw new Error('503 overloaded');
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'failed');
    // The chain is built once, from the connection the task started on. Each other account runs once,
    // in the order of the registry.
    expect(providerAccounts).to.deep.equal([
      'https://third.invalid/v1',
      'https://provider.invalid/v1',
      'https://second.invalid/v1',
    ]);
    expect(tasks.get(task.id)?.endCause).to.equal('provider');
  });

  it('gives each connection of the chain the retries of the record, then holds the task on a tripped account', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [
        ACCOUNT,
        { id: 'account-2', label: 'Other account', baseUrl: 'https://other.invalid/v1', apiKey: 'other key', models: [{ id: 'other-model', vision: false }] },
      ],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        throw new Error('503 overloaded');
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The default count of two retries holds on the first connection and again on the next one.
    // The third failure of each account trips it, so the record ends on a tripped account with no
    // retry and no connection left: it returns to the queue with its session kept, and does not fail.
    // The record reads queued before its session learns it, so the spec waits for the notice.
    const heldNotice = (): boolean =>
      engine.list().some(
        (candidate) => candidate.taskId === task.id &&
          candidate.entries.some((entry) => entry.content.includes('The task returns to the queue and resumes in this session')),
      );
    await waitForMs(heldNotice);
    expect(tasks.get(task.id)?.status).to.equal('queued');
    expect(providerAccounts.slice(0, 6)).to.deep.equal([
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://other.invalid/v1',
      'https://other.invalid/v1',
      'https://other.invalid/v1',
    ]);
    expect(tasks.get(task.id)).to.include({ endCause: null, dispatchMode: 'session' });
    expect(heldNotice()).to.equal(true);
    // The pump starts the held record on no account while the one it ended on stays tripped.
    engine.pumpTasks();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(tasks.get(task.id)?.status).to.equal('queued');
    expect(requests).to.have.lengthOf(6);
    // The account takes calls again on probation, and the provider healed meanwhile. The pump
    // dispatches the record back into the session the chain moved it to.
    await waitForMs(() => health.breakerView('account-2').state !== 'open');
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        return requests.length === 7 ? completion(task.id) : text('done');
      },
    };
    engine.pumpTasks();
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((candidate) => !candidate.running));
    expect(engine.list().find((candidate) => candidate.taskId === task.id)).to.include({
      boundProviderId: 'account-2',
      boundModel: 'other-model',
    });
    expect(requests).to.have.lengthOf(8);
  });

  it('trips an account after three failed rounds in a row, and fails the next call at once', async () => {
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        throw new Error('503 overloaded');
      },
    };
    for (let round = 0; round < 3; round += 1) {
      await turn(`hello ${round}`);
    }
    expect(health.breakerView(ACCOUNT.id)).to.include({ state: 'open', failures: 3, trips: 1, lastError: '503 overloaded' });
    // The fourth chat never reaches the provider: the breaker of the account refuses the round.
    const chat = engine.get(await turn('hello 3'));
    const errors = chat?.entries.filter((entry) => entry.role === 'error').map((entry) => entry.content) ?? [];
    expect(errors).to.have.lengthOf(1);
    expect(errors[0]).to.contain(`Provider "${ACCOUNT.label}" is tripped: it failed 3 rounds in a row.`);
    expect(requests).to.have.lengthOf(3);
  });

  it('lets the calls through again after the cooldown, and closes the account on a round that comes back', async () => {
    const requests: CompletionRequest[] = [];
    let healthy = false;
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        if (!healthy) {
          throw new Error('503 overloaded');
        }
        return text('the account answers again');
      },
    };
    for (let round = 0; round < 3; round += 1) {
      await turn(`hello ${round}`);
    }
    // The timer of the cooldown puts the breaker on probation.
    await waitForMs(() => health.breakerView(ACCOUNT.id).state === 'half-open');
    healthy = true;
    const chat = engine.get(await turn('hello 3'));
    expect(chat?.entries[1]?.content).to.equal('the account answers again');
    expect(requests).to.have.lengthOf(4);
    expect(health.breakerView(ACCOUNT.id)).to.include({ state: 'closed', failures: 0, trips: 0, retryAt: null });
  });

  it('counts a stopped call neither way', async () => {
    script = abortable();
    const chat = engine.create();
    expect(await engine.send({ chatId: chat.id, text: 'hello', images: [] })).to.equal(true);
    await waitFor(() => script.requests.length === 1);
    engine.stop(chat.id);
    await waitFor(() => !engine.isRunning(chat.id));
    expect(health.breakerView(ACCOUNT.id)).to.deep.equal({ state: 'closed', failures: 0, trips: 0, retryAt: null, lastError: null });
  });

  it('holds the task session at once on its tripped account, and resumes its retries when the account takes calls again', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      // The record keeps retries past the third failure that trips its account.
      retries: 5,
    }))!;
    const requests: CompletionRequest[] = [];
    const sentAt: number[] = [];
    let retryAt = 0;
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        sentAt.push(Date.now());
        if (requests.length <= 3) {
          throw new Error('503 overloaded');
        }
        // The breaker on probation keeps the retry time of its cooldown. The round that came back
        // closes it, so the time reads once, at the first round after the cooldown.
        if (requests.length === 4) {
          retryAt = health.breakerView(ACCOUNT.id).retryAt ?? 0;
        }
        return requests.length === 4 ? completion(task.id) : text('done');
      },
    };
    // The backoff of a retry reads short. The wait for a tripped account sits in the queue.
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The third failed round of the session tripped its account. The record returned to the queue
    // at once, in place of a wait inside the session, and its session reads why.
    const heldNotice = (): boolean =>
      engine.list().some(
        (candidate) => candidate.taskId === task.id &&
          candidate.entries.some((entry) => entry.content.includes('The task returns to the queue and resumes in this session')),
      );
    await waitForMs(heldNotice);
    expect(tasks.get(task.id)?.status).to.equal('queued');
    expect(requests).to.have.lengthOf(3);
    // The record frees its slot: no turn of its session runs while the account stays tripped.
    expect(engine.list().every((candidate) => !candidate.running)).to.equal(true);
    // The account takes calls again on probation. The pump dispatches the record back into its
    // session, and the retry that waited runs there.
    await waitForMs(() => health.breakerView(ACCOUNT.id).state === 'half-open');
    engine.pumpTasks();
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((candidate) => !candidate.running));
    expect(requests).to.have.lengthOf(5);
    expect(retryAt).to.be.greaterThan(0);
    expect(sentAt[3] ?? 0).to.be.at.least(retryAt - 5);
    expect((sentAt[3] ?? 0) - (sentAt[2] ?? 0)).to.be.at.least(30);
    // Every round reached the provider, so the session shows the three failures and no refusal.
    const chat = engine.list().find((candidate) => candidate.taskId === task.id);
    const errors = chat?.entries.filter((entry) => entry.role === 'error').map((entry) => entry.content) ?? [];
    expect(errors).to.deep.equal(['503 overloaded', '503 overloaded', '503 overloaded']);
    expect(heldNotice()).to.equal(true);
    // The record ran two rounds that came back, the completion and the closing text.
    expect(tasks.get(task.id)).to.include({ status: 'review', endCause: null, turns: 2 });
  });

  it('keeps the retries of a held record, so its chain moves on once they run out', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      // The record keeps three retries. Its third failure trips the account and spends the second
      // retry, so the record holds the last one.
      retries: 3,
    }))!;
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [
        ACCOUNT,
        { id: 'account-2', label: 'Other account', baseUrl: 'https://other.invalid/v1', apiKey: 'other key', models: [{ id: 'other-model', vision: false }] },
      ],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        // The first account stays down. The second one completes the task.
        if (providerAccounts[requests.length - 1] === ACCOUNT.baseUrl) {
          throw new Error('503 overloaded');
        }
        return requests.length === 5 ? completion(task.id) : text('done');
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() =>
      engine.list().some(
        (candidate) => candidate.taskId === task.id &&
          candidate.entries.some((entry) => entry.content.includes('The task returns to the queue and resumes in this session')),
      ),
    );
    expect(requests).to.have.lengthOf(3);
    // The account takes calls again on probation: the pump resumes the record, the held retry runs,
    // and its failure spends the retries. The chain moves the record to the other account at once.
    await waitForMs(() => health.breakerView(ACCOUNT.id).state === 'half-open');
    engine.pumpTasks();
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((candidate) => !candidate.running));
    expect(providerAccounts.slice(0, 5)).to.deep.equal([
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://other.invalid/v1',
    ]);
    expect(requests).to.have.lengthOf(6);
    expect(engine.list().find((candidate) => candidate.taskId === task.id)).to.include({
      boundProviderId: 'account-2',
      boundModel: 'other-model',
    });
  });

  it('fails a task by its provider on the answers of a client that a retry cannot fix, and trips no account', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        throw new ProviderError(
          `Provider "Spec account" answered HTTP 400 from ${ACCOUNT.baseUrl}/chat/completions. {"error":{"message":"model not found"}}`,
          { status: 400 },
        );
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'failed');
    // The record took its two retries. The same request fails the same way again, so the account
    // never trips and no hold keeps the record alive: it fails by its provider.
    expect(requests).to.have.lengthOf(3);
    expect(tasks.get(task.id)).to.include({ status: 'failed', endCause: 'provider' });
    expect(tasks.get(task.id)?.note).to.contain('The provider failed, and no retry and no fallback remain: Provider "Spec account" answered HTTP 400');
    expect(health.breakerView(ACCOUNT.id)).to.deep.equal({ state: 'closed', failures: 0, trips: 0, retryAt: null, lastError: null });
  });

  it('trips no account on the answers of a client that a retry cannot fix', async () => {
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        throw new ProviderError('Provider "Spec account" answered HTTP 401.', { status: 401 });
      },
    };
    for (let round = 0; round < 4; round += 1) {
      await turn(`hello ${round}`);
    }
    // Every round reached the provider. A revoked key says nothing about the account, so the other
    // chats of the account keep their calls.
    expect(requests).to.have.lengthOf(4);
    expect(health.breakerView(ACCOUNT.id)).to.deep.equal({ state: 'closed', failures: 0, trips: 0, retryAt: null, lastError: null });
  });

  it('starts no queued task on a tripped account while another account runs, and starts it when the account takes calls again', async () => {
    const tasks = await taskStore();
    const task = await createTask(tasks);
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [
        ACCOUNT,
        { id: 'account-2', label: 'Other account', baseUrl: 'https://other.invalid/v1', apiKey: 'other key', models: [{ id: 'other-model', vision: false }] },
      ],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        if (requests.length <= 3) {
          throw new Error('503 overloaded');
        }
        return requests.length === 4 ? completion(task.id) : text('done');
      },
    };
    // The engine runs on the store of the task. Three failed rounds of plain chats trip the
    // default account.
    engine = await open({ tasks });
    for (let round = 0; round < 3; round += 1) {
      await turn(`hello ${round}`);
    }
    expect(health.breakerView(ACCOUNT.id).state).to.equal('open');
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    // The record names the default account, which stays tripped. It waits in the queue, although
    // the other account of the registry could run it: the picks of a task name where it runs.
    const outcome = await engine.dispatch(task.id, 'new-session', null);
    expect(outcome).to.contain('The task stays queued: The provider "Spec account" is tripped: it failed 3 rounds in a row.');
    expect(tasks.get(task.id)?.status).to.equal('queued');
    expect(requests).to.have.lengthOf(3);
    // The pump holds the record too.
    engine.pumpTasks();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(tasks.get(task.id)?.status).to.equal('queued');
    expect(requests).to.have.lengthOf(3);
    // The account takes calls again on probation. The pump starts the record on the same account.
    await waitForMs(() => health.breakerView(ACCOUNT.id).state !== 'open');
    engine.pumpTasks();
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((candidate) => !candidate.running));
    expect(engine.list().find((candidate) => candidate.taskId === task.id)).to.include({
      boundProviderId: ACCOUNT.id,
      boundModel: 'test-model',
    });
    expect(requests).to.have.lengthOf(5);
  });

  it('starts no queued task on an account that sits under its reserve, and starts it when the window recovers', async () => {
    const tasks = await taskStore();
    const task = await createTask(tasks);
    const settings = new WorkspaceSettingsStore(backend);
    await settings.saveProviderRegistry({
      accounts: [{ ...ACCOUNT, presetId: 'venice', baseUrl: 'https://api.venice.ai/api/v1', plan: { cycleDay: 3, allowance: 22_500 } }],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    // The usage endpoint of Venice answers the bundled credits of the moment, in dollars.
    let credits = 2000;
    const sent: string[] = [];
    const usage = new ProviderHealth({
      settings,
      breaker: { cooldownMs: 40, maxCooldownMs: 80 },
      fetch: async (url, headers) => {
        sent.push(`${headers.Authorization ?? ''} ${url}`);
        const body = { data: { accessPermitted: true, balances: { BUNDLED_CREDITS: credits / 100 } } };
        return { ok: true, status: 200, json: async () => body };
      },
    });
    await usage.refresh();
    script = scripted(completion(task.id), text('done'));
    engine = await open({ tasks, health: usage });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    // 2,000 of 22,500 credits sits under the default reserve of ten percent.
    const outcome = await engine.dispatch(task.id, 'new-session', null);
    expect(outcome).to.contain(
      'The task stays queued: The provider "Spec account" sits under its reserve: its month window holds 2000 of 22500 credits (8 %, under the 10 % reserve).',
    );
    expect(tasks.get(task.id)?.status).to.equal('queued');
    expect(sent[0]).to.equal('Bearer key https://api.venice.ai/api/v1/api_keys/rate_limits');
    // The cycle refills. The next read lifts the hold, and the pump starts the record.
    credits = 9000;
    await usage.refresh();
    engine.pumpTasks();
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((candidate) => !candidate.running));
    expect(engine.list().find((candidate) => candidate.taskId === task.id)).to.include({
      boundProviderId: ACCOUNT.id,
      boundModel: 'test-model',
    });
  });

  it('starts no queued task on a window that reports a share under the reserve, and starts it when the share recovers', async () => {
    const tasks = await taskStore();
    const task = await createTask(tasks);
    const settings = new WorkspaceSettingsStore(backend);
    await settings.saveProviderRegistry({
      accounts: [{ ...ACCOUNT, presetId: 'zai-coding', baseUrl: 'https://api.z.ai/api/coding/paas/v4' }],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    // The quota endpoint of Z.AI reports the share in use of each token window and hides the cap.
    let usedPercent = 93;
    const usage = new ProviderHealth({
      settings,
      breaker: { cooldownMs: 40, maxCooldownMs: 80 },
      fetch: async () => {
        const body = {
          data: { limits: [{ type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: usedPercent, nextResetTime: 1_800_000_000_000 }] },
        };
        return { ok: true, status: 200, json: async () => body };
      },
    });
    await usage.refresh();
    script = scripted(completion(task.id), text('done'));
    engine = await open({ tasks, health: usage });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    // Seven percent of the week sits under the default reserve of ten percent.
    const outcome = await engine.dispatch(task.id, 'new-session', null);
    expect(outcome).to.contain(
      'The task stays queued: The provider "Spec account" sits under its reserve: its week window holds about 7 % of its ' +
        'allowance (under the 10 % reserve).',
    );
    expect(tasks.get(task.id)?.status).to.equal('queued');
    // The week resets. The next read lifts the hold, and the pump starts the record.
    usedPercent = 3;
    await usage.refresh();
    engine.pumpTasks();
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((candidate) => !candidate.running));
  });

  it('resumes a held record on the pump of the health change alone, with no pump by hand', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({ ...HELD_TASK, retries: 5 }))!;
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        // The third round trips the account. The provider healed meanwhile, and the retry that waited comes back.
        if (requests.length <= 3) {
          throw new Error('503 overloaded');
        }
        return requests.length === 4 ? completion(task.id) : text('done');
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    followHealth();
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'queued' && holdNotices().length === 1);
    expect(requests).to.have.lengthOf(3);
    // The cooldown timer puts the account on probation. That change pumps the queue, and the record
    // resumes in its session and completes. Nothing in this spec pumps or dispatches.
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((candidate) => !candidate.running));
    expect(requests).to.have.lengthOf(5);
    expect(holdNotices()).to.have.lengthOf(1);
  });

  it('fails a task by its provider after three holds in a row on an account that stays tripped, although retries remain', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({ ...HELD_TASK, retries: 9 }))!;
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        throw new Error('503 overloaded');
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    followHealth();
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'queued' && holdNotices().length === 1);
    const chatId = engine.list().find((candidate) => candidate.taskId === task.id)?.id ?? 0;
    await waitForMs(() => tasks.get(task.id)?.status === 'failed');
    // The third round trips the account and holds the record. Each round on probation fails and trips
    // it again, so the record holds twice more. The sixth failure finds no hold left, and the retries
    // that remain buy nothing on the account: the record fails by its provider, with no fallback.
    expect(holdNotices()).to.have.lengthOf(3);
    expect(requests).to.have.lengthOf(6);
    expect(tasks.get(task.id)).to.include({ status: 'failed', endCause: 'provider' });
    expect(tasks.get(task.id)?.note).to.contain('The provider failed, and no retry and no fallback remain: 503 overloaded');
    // Every round reached the provider. No retry spent itself on a refusal of the breaker.
    const errors = engine.get(chatId)?.entries.filter((entry) => entry.role === 'error').map((entry) => entry.content) ?? [];
    expect(errors).to.deep.equal(Array(6).fill('503 overloaded'));
  });

  it('moves a held task on to the next connection of its chain past its last hold, although retries remain', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({ ...HELD_TASK, retries: 9 }))!;
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [
        ACCOUNT,
        { id: 'account-2', label: 'Other account', baseUrl: 'https://other.invalid/v1', apiKey: 'other key', models: [{ id: 'other-model', vision: false }] },
      ],
      defaultProviderId: ACCOUNT.id,
      defaultModel: 'test-model',
    });
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        // The first account stays down. The second one completes the task.
        if (providerAccounts[requests.length - 1] === ACCOUNT.baseUrl) {
          throw new Error('503 overloaded');
        }
        return requests.length === 7 ? completion(task.id) : text('done');
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    followHealth();
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((candidate) => !candidate.running));
    // Three holds rode out three cooldowns of the first account. The sixth failure found no hold
    // left, and the retries that remain bought nothing more there: the chain moved the record at once.
    expect(holdNotices()).to.have.lengthOf(3);
    expect(requests).to.have.lengthOf(8);
    expect(providerAccounts.slice(0, 7)).to.deep.equal([
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://provider.invalid/v1',
      'https://other.invalid/v1',
    ]);
    expect(engine.list().find((candidate) => candidate.taskId === task.id)).to.include({
      boundProviderId: 'account-2',
      boundModel: 'other-model',
    });
  });

  it('starts the holds of a record over on a round that came back', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({ ...HELD_TASK, retries: 9 }))!;
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        // The fourth round comes back on probation. The provider fails again from the fifth round.
        if (requests.length !== 4) {
          throw new Error('503 overloaded');
        }
        return text('still working');
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    followHealth();
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'failed', 4000);
    // The round that came back ended the row of holds. The next outage holds the record three times
    // again, and the tenth failure ends it. Without the start-over, the ninth failure would.
    expect(holdNotices()).to.have.lengthOf(4);
    expect(requests).to.have.lengthOf(10);
    expect(tasks.get(task.id)).to.include({ status: 'failed', endCause: 'provider' });
  });

  it('starts the queued tasks by priority under the cap of the workspace, and holds the rest', async () => {
    const tasks = await taskStore();
    await new WorkspaceSettingsStore(backend).saveTaskConcurrency(1);
    const draft = { description: 'Alphabetical order.', goal: '', origin: 'user' as const, originChatId: null, parentTaskId: null, blockedBy: [] };
    const low = (await tasks.create({ ...draft, title: 'Low', priority: 2 }))!;
    const high = (await tasks.create({ ...draft, title: 'High', priority: 9 }))!;
    let release: () => void = () => {};
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        if (request.messages.some((message) => message.role === 'tool')) {
          return text('done');
        }
        const text_ = request.messages.map((message) => message.content).join('\n');
        return completion(text_.includes(`[task ${high.id}]`) ? high.id : low.id);
      },
    };
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(low.id, 'new-session', null);
    await tasks.dispatch(high.id, 'new-session', null);
    engine.pumpTasks();
    // The higher priority took the one slot of the cap, and the lower one stayed queued.
    await waitForMs(() => requests.length === 1);
    expect(tasks.get(high.id)?.status).to.equal('running');
    expect(tasks.get(low.id)?.status).to.equal('queued');
    release();
    await waitForMs(() => tasks.get(high.id)?.status === 'review' && tasks.get(low.id)?.status === 'review');
    // The sessions opened in queue order.
    expect(engine.list().map((chat) => chat.taskId)).to.deep.equal([high.id, low.id]);
  });

  it('starts a task once when the queue pump wakes beside a direct dispatch', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    script = scripted(completion(task.id), text('done'));
    engine = await open({ tasks });
    // The worker core wires the pump on every record change, the way this spec does.
    tasks.subscribe(() => engine.pumpTasks());
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    const chat = engine.create();
    // The queue step wakes the pump before the direct dispatch runs, as the board path does.
    const queued = await tasks.dispatch(task.id, 'session', chat.fileId);
    expect(queued?.status).to.equal('queued');
    const outcome = await engine.dispatch(task.id, 'session', chat.fileId, false);
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((candidate) => !candidate.running));
    // One brief reached the session, and no refusal of a second start landed beside it.
    const entries = engine.get(chat.id)?.entries ?? [];
    expect(entries.filter((entry) => entry.content.startsWith(`[task ${task.id}]`))).to.have.lengthOf(1);
    expect(entries.some((entry) => entry.content.includes('left the queue before this chat took it'))).to.equal(false);
    expect(outcome).to.contain('The task entered the session');
  });

  it('proves a goal with a command the session ran, and refuses a patch it never proposed', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      goals: ['The tests pass'],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    script = scripted(
      call('run-1', 'run', { command: 'npm test' }),
      call('prove-1', 'tasks', { action: 'prove', id: task.id, goal: 1, evidence: [{ kind: 'patch', id: 999 }] }),
      call('prove-2', 'tasks', { action: 'prove', id: task.id, goal: 1, evidence: [{ kind: 'command', command: 'npm test' }] }),
      completion(task.id),
      text('done'),
    );
    // The run of the session answers like a command that passed.
    const passing = {
      ...main,
      runWindowTool: async (name: string) => ({ content: [{ type: 'text' as const, text: name === 'run' ? 'exit code: 0\nstdout:\nok' : `ran ${name}` }] }),
    };
    engine = await open({ tasks, main: passing });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    expect(tasks.get(task.id)?.status).to.equal('review');
    // The command the session ran proved the goal. The patch it never proposed did not.
    expect(tasks.get(task.id)?.goals[0]).to.deep.equal({
      text: 'The tests pass',
      met: true,
      evidence: [{ kind: 'command', command: 'npm test' }],
    });
    const toolEntries = (engine.list().find((chat) => chat.taskId === task.id)?.entries ?? []).filter((entry) => entry.role === 'tool');
    expect(toolEntries[1]?.content).to.contain('refused its items');
    expect(toolEntries[2]?.content).to.contain('Every goal is met');
    // The brief told the session to prove each goal before it completes the task.
    expect(JSON.stringify(script.requests[0]?.messages)).to.contain('Goals to prove');
  });

  it('works a task in its work path: the brief names the folder and its access, and a run starts there', async () => {
    const project = mkdtempSync(join(tmpdir(), 'nvwork-'));
    try {
      const tasks = await taskStore();
      tasks.setPathRulesReader(async () => [{ path: project, name: 'Other project', mode: 'allow' }]);
      await new WorkspaceSettingsStore(backend).savePathRules([{ path: project, name: 'Other project', mode: 'allow' }]);
      const task = (await tasks.create({
        title: 'Sort the files',
        description: 'Alphabetical order.',
        goal: '',
        origin: 'user',
        originChatId: null,
        parentTaskId: null,
        blockedBy: [],
        workPath: 'Other project',
      }))!;
      expect(task.workPath).to.equal(project);
      const call = (id: string, name: string, args: object): CompletionResult =>
        ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
      script = scripted(call('run-1', 'run', { command: 'npm test' }), completion(task.id), text('done'));
      engine = await open({ tasks });
      tasks.onSettle((record) => engine.handleTaskSettle(record));
      await tasks.dispatch(task.id, 'new-session', null);
      await engine.dispatch(task.id, 'new-session', null);
      // The brief names the working folder, the workspace folder beside it, and the known path that covers it.
      const first = JSON.stringify(script.requests[0]?.messages);
      expect(first).to.contain(`Working folder: ${project}`);
      // The quotes of the name escape in the JSON text, so the assertion reads the words around them.
      expect(first).to.contain('covers the working folder: reads and writes need no request.');
      expect(first).to.contain('Other project');
      // The run call of the session carried the work path as its cwd.
      expect(windowCalls.filter((entry) => entry.name === 'run').at(-1)?.args).to.deep.equal({ command: 'npm test', cwd: project });
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('blocks a task on the question of its session, and runs it on when the operator answers', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    script = scripted(
      call('ask-1', 'tasks', { action: 'ask', id: task.id, question: 'Which file sorts first?' }),
      text('I will wait for the answer.'),
      completion(task.id),
      text('done'),
    );
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The turn ended after the question, and the task waits without a nudge.
    expect(tasks.get(task.id)).to.include({ status: 'blocked', question: 'Which file sorts first?' });
    expect(engine.isRunning(tasks.get(task.id)?.sessionChatId ?? 0)).to.equal(false);
    // The operator answers from the board or the phone, and the session takes the task up again.
    expect(await engine.answerTask(task.id, 'Z first.')).to.contain('runs again');
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running));
    const entries = engine.list().find((chat) => chat.taskId === task.id)?.entries ?? [];
    expect(entries.some((entry) => entry.content === `[task ${task.id}] The operator answered: Z first.`)).to.equal(true);
    // The session made the question, answered in text, then took the completion and its reply: four requests.
    expect(script.requests).to.have.lengthOf(4);
  });

  it('cancels a blocked task when its session tab closes', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    script = scripted(call('ask-1', 'tasks', { action: 'ask', id: task.id, question: 'Which file?' }), text('Waiting.'));
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    const chatId = tasks.get(task.id)?.sessionChatId ?? 0;
    expect(tasks.get(task.id)?.status).to.equal('blocked');
    // The session is gone, so the task cannot run on. It cancels with the cause of the close.
    engine.close(chatId);
    await waitForMs(() => tasks.get(task.id)?.status === 'cancelled');
    expect(tasks.get(task.id)).to.include({ endCause: 'session-closed', question: null });
    expect(engine.list()).to.have.lengthOf(0);
  });

  it('queues the answer behind a turn of the session that still runs, then delivers it', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    let release: () => void = () => {};
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        if (requests.length === 2) {
          // The closing reply of the session is in flight when the operator answers.
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return text('I will wait for the answer.');
        }
        if (requests.length === 1) {
          return call('ask-1', 'tasks', { action: 'ask', id: task.id, question: 'Which file?' });
        }
        return requests.length === 3 ? completion(task.id) : text('done');
      },
    };
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    // The pump starts the session on its own, so the test acts while the session still runs.
    engine.pumpTasks();
    await waitForMs(() => requests.length === 2 && tasks.get(task.id)?.status === 'blocked');
    const chatId = tasks.get(task.id)?.sessionChatId ?? 0;
    expect(engine.isRunning(chatId)).to.equal(true);
    expect(await engine.answerTask(task.id, 'Z first.')).to.contain('queued behind the turn');
    expect(tasks.get(task.id)?.status).to.equal('running');
    release();
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running));
    // The answer reached the session after the closing reply, and it needed no nudge.
    const entries = engine.get(chatId)?.entries ?? [];
    const answered = entries.findIndex((entry) => entry.content === `[task ${task.id}] The operator answered: Z first.`);
    expect(answered).to.be.greaterThan(entries.findIndex((entry) => entry.content === 'I will wait for the answer.'));
    expect(entries.some((entry) => entry.content.includes('without a completion'))).to.equal(false);
  });

  it('fails a task before its session starts when a system prompt source fails to build', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const child = (await tasks.create({
      title: 'Second half',
      description: '',
      goal: '',
      origin: 'agent',
      originChatId: 4,
      parentTaskId: task.id,
      blockedBy: [task.id],
    }))!;
    await tasks.dispatch(child.id, 'new-session', null);
    script = scripted(text('unused'));
    engine = await open({
      tasks,
      promptSources: [{ id: 'agents-md', label: 'AGENTS.md', build: async () => { throw new Error('unreadable'); } }],
    });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    const outcome = await engine.dispatch(task.id, 'new-session', null);
    // No round ran. The record failed with the cause in its note, and the queued child it held failed with it.
    expect(script.requests).to.have.lengthOf(0);
    expect(tasks.get(task.id)).to.include({ status: 'failed', endCause: 'session-start' });
    expect(tasks.get(task.id)?.note).to.contain('The system prompt source "AGENTS.md" failed: unreadable');
    expect(tasks.get(child.id)).to.include({ status: 'failed', endCause: 'cascade' });
    expect(outcome).to.contain('failed before its session started');
  });

  it('returns a failed task and the children it failed to the queue on a retry, in a new session', async () => {
    const tasks = await taskStore();
    const brief = { description: 'Alphabetical order.', goal: 'ls reads sorted', origin: 'user' as const, originChatId: null, blockedBy: [] as string[] };
    const task = (await tasks.create({ ...brief, title: 'First half', parentTaskId: null }))!;
    const child = (await tasks.create({ ...brief, title: 'Second half', parentTaskId: task.id, blockedBy: [task.id] }))!;
    const grandchild = (await tasks.create({ ...brief, title: 'Third half', parentTaskId: child.id, blockedBy: [child.id] }))!;
    await tasks.dispatch(child.id, 'new-session', null);
    await tasks.dispatch(grandchild.id, 'new-session', null);
    let broken = true;
    const source = {
      id: 'agents-md',
      label: 'AGENTS.md',
      build: async (): Promise<string> => {
        if (broken) {
          throw new Error('unreadable');
        }
        return 'Be terse.';
      },
    };
    engine = await open({ tasks, promptSources: [source] });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The prompt source failed, so the task failed before its session started, and its line failed with it.
    expect(tasks.get(task.id)?.status).to.equal('failed');
    expect(tasks.get(child.id)).to.include({ status: 'failed', endCause: 'cascade' });
    expect(tasks.get(grandchild.id)).to.include({ status: 'failed', endCause: 'cascade' });
    const failedChatId = tasks.get(task.id)?.sessionChatId ?? 0;
    // The source builds again. One retry returns the whole line: the task runs, and its children wait on it again.
    broken = false;
    script = scripted(completion(task.id), text('done'));
    const outcome = await engine.retryTask(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running));
    expect(outcome).to.contain('returns to the queue on a new session. 2 failed children return to the queue with it.');
    expect(tasks.get(task.id)?.status).to.equal('review');
    expect(tasks.get(child.id)?.status).to.equal('queued');
    expect(tasks.get(grandchild.id)?.status).to.equal('queued');
    // The retry opened a new chat, and the chat of the failed run no longer holds the task.
    expect(tasks.get(task.id)?.sessionChatId).to.not.equal(failedChatId);
    expect(engine.get(failedChatId)?.taskId).to.equal(undefined);
  });

  it('retries a failed task in a chat the caller names, and refuses a session that holds no open tab', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'First half',
      description: '',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    // The child waited on a session that is not open.
    const child = (await tasks.create({
      title: 'Second half',
      description: '',
      goal: '',
      origin: 'agent',
      originChatId: 4,
      parentTaskId: task.id,
      blockedBy: [task.id],
    }))!;
    await tasks.dispatch(task.id, 'new-session', null);
    await tasks.bindSession(task.id, 9, 'session-file-9');
    await tasks.dispatch(child.id, 'session', 'session-file-closed');
    await tasks.fail(task.id, 'The provider never answered.', 'provider');
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    // A session that holds no open tab refuses the retry, so the record never waits on a dead session.
    expect(await engine.retryTask(task.id, 'session', 'no-such-file')).to.contain('holds no open tab');
    expect(tasks.get(task.id)?.status).to.equal('failed');
    // An open chat takes the retry. The child keeps its own session, which closed, so it returns to draft.
    const chat = engine.create();
    script = scripted(completion(task.id), text('done'));
    const outcome = await engine.retryTask(task.id, 'session', chat.fileId);
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat_) => !chat_.running));
    expect(outcome).to.contain(`returns to the queue on the session "${chat.title}". 1 failed child returns to draft`);
    expect(tasks.get(task.id)?.sessionChatId).to.equal(chat.id);
    expect(tasks.get(child.id)?.status).to.equal('draft');
    // A record that is not failed does not retry.
    expect(await engine.retryTask(task.id, 'new-session', null)).to.contain('Only a task that failed, or ended by a limit, retries');
  });

  it('retries a task that ended exhausted, with the children that failed through it', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'First half',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const child = (await tasks.create({
      title: 'Second half',
      description: '',
      goal: '',
      origin: 'agent',
      originChatId: 4,
      parentTaskId: task.id,
      blockedBy: [task.id],
    }))!;
    await tasks.dispatch(task.id, 'new-session', null);
    await tasks.bindSession(task.id, 9, 'session-file-9');
    await tasks.dispatch(child.id, 'new-session', null);
    await tasks.endRun(task.id, 'exhausted', 'turn-budget');
    expect(tasks.get(child.id)?.status).to.equal('failed');
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    script = scripted(completion(task.id), text('done'));
    const outcome = await engine.retryTask(task.id, 'new-session', null);
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running));
    // The retry started with a full budget and a clean record. One round completed the task, and the
    // closing reply of the session counts as the second.
    expect(tasks.get(task.id)).to.include({ status: 'review', turns: 2, endCause: null });
    // The child of the ended line returns with it, and it waits on the task again.
    expect(tasks.get(child.id)?.status).to.equal('queued');
    expect(outcome).to.contain('1 failed child returns to the queue with it.');
  });

  it('lets the session that cancels its own task end its turn without a stop notice', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    script = scripted(call('cancel-1', 'tasks', { action: 'cancel', id: task.id, reason: 'Called off.' }), text('The task is closed.'));
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The turn of the session ran the cancel, so it ran on to its closing reply. A stop notice means an abort.
    expect(tasks.get(task.id)).to.include({ status: 'cancelled', endCause: 'agent' });
    expect(script.requests).to.have.lengthOf(2);
    const entries = engine.list().find((chat) => chat.taskId === task.id)?.entries ?? [];
    expect(entries.some((entry) => entry.content === 'Stopped.')).to.equal(false);
    expect(entries.at(-1)?.content).to.equal('The task is closed.');
  });

  it('takes a message typed into the session as the answer while its task waits on a question', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    script = scripted(
      call('ask-1', 'tasks', { action: 'ask', id: task.id, question: 'Which file sorts first?' }),
      text('Waiting.'),
      completion(task.id),
      text('done'),
    );
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    expect(tasks.get(task.id)?.status).to.equal('blocked');
    // The operator types the answer into the session tab, and not into the ask card.
    const chatId = tasks.get(task.id)?.sessionChatId ?? 0;
    expect(await engine.send({ chatId, text: 'Z first.', images: [] })).to.equal(true);
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running));
    const entries = engine.get(chatId)?.entries ?? [];
    expect(entries.some((entry) => entry.content === `[task ${task.id}] The operator answered: Z first.`)).to.equal(true);
    // The question, the closing reply, the completion, and the reply: four requests.
    expect(script.requests).to.have.lengthOf(4);
  });

  it('holds an answered task in the queue while the workspace has no slot, then delivers the held answer first', async () => {
    await new WorkspaceSettingsStore(backend).saveTaskConcurrency(1);
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'First',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const other = (await tasks.create({
      title: 'Other',
      description: 'Alphabetical order.',
      goal: 'ls reads sorted',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    let release: () => void = () => {};
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          return call('ask-1', 'tasks', { action: 'ask', id: task.id, question: 'Which file?' });
        }
        if (requests.length === 2) {
          return text('Waiting.');
        }
        if (requests.length === 3) {
          // The other task holds the one slot of the workspace until the test releases it.
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return completion(other.id);
        }
        return requests.length === 5 ? completion(task.id) : text('done');
      },
    };
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    await tasks.dispatch(other.id, 'new-session', null);
    engine.pumpTasks();
    await waitForMs(() => requests.length === 3);
    const chatId = tasks.get(task.id)?.sessionChatId ?? 0;
    // No slot is free, so the answer waits in the session and the record returns to the queue.
    const outcome = await engine.answerTask(task.id, 'Z first.');
    expect(outcome).to.contain('waits in the queue');
    expect(tasks.get(task.id)).to.include({ status: 'queued', question: null, dispatchMode: 'session' });
    const held = `[task ${task.id}] The operator answered: Z first.`;
    expect((engine.get(chatId)?.entries ?? []).some((entry) => entry.content === held && entry.queued)).to.equal(true);
    // The other task settles, the slot frees, and the pump takes the record back into its chat.
    release();
    await waitForMs(() => tasks.get(task.id)?.status === 'review' && engine.list().every((chat) => !chat.running));
    const entries = engine.get(chatId)?.entries ?? [];
    // The session read its brief once, and the held answer started the turn.
    expect(entries.filter((entry) => entry.content.startsWith(`[task ${task.id}] First`)).length).to.equal(1);
    expect(entries.some((entry) => entry.content === held && !entry.queued)).to.equal(true);
    expect(requests).to.have.lengthOf(6);
  });

  it('refuses a proof that names a command the session ran without a clean exit', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
      goals: ['The tests pass'],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    // The first run failed, the second never ran, and the third passed.
    const results = ['exit code: 1\nstderr:\nfailed', 'Error: The command was denied.', 'exit code: 0\nstdout:\nok'];
    let runs = 0;
    const flaky = {
      ...main,
      runWindowTool: async (_name: string) => {
        const text = results[Math.min(runs, results.length - 1)] ?? '';
        runs += 1;
        return { content: [{ type: 'text' as const, text }] };
      },
    };
    script = scripted(
      call('run-1', 'run', { command: 'npm test' }),
      call('run-2', 'run', { command: 'npm test' }),
      call('prove-1', 'tasks', { action: 'prove', id: task.id, goal: 1, evidence: [{ kind: 'command', command: 'npm test' }] }),
      call('run-3', 'run', { command: 'npm test' }),
      call('prove-2', 'tasks', { action: 'prove', id: task.id, goal: 1, evidence: [{ kind: 'command', command: 'npm test' }] }),
      completion(task.id),
      text('done'),
    );
    engine = await open({ tasks, main: flaky });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    expect(tasks.get(task.id)?.status).to.equal('review');
    const toolEntries = (engine.list().find((chat) => chat.taskId === task.id)?.entries ?? []).filter((entry) => entry.role === 'tool');
    // A failed run and a refused one proved nothing. The passing run met the goal.
    expect(toolEntries[2]?.content).to.contain('exited with code zero');
    expect(toolEntries[4]?.content).to.contain('Every goal is met');
    expect(tasks.get(task.id)?.goals[0]?.met).to.equal(true);
  });

  it('keeps the errors and the notices of a session in the transcript the read action answers', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    const requests: CompletionRequest[] = [];
    script = {
      requests,
      answer: async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          throw new Error('boom');
        }
        if (requests.length === 2) {
          return call('read-1', 'tasks', { action: 'read', id: task.id, part: 'entries' });
        }
        return text('done');
      },
    };
    engine = await open({ tasks, taskRetryDelayMs: 1 });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The failed round, the retry that reads the transcript, the closing reply, and the nudge turn
    // that follows a turn without a completion: four requests or more.
    await waitForMs(() => script.requests.length >= 3 && engine.list().every((chat) => !chat.running));
    const toolEntries = (engine.list().find((chat) => chat.taskId === task.id)?.entries ?? []).filter((entry) => entry.role === 'tool');
    // The failed round stays in the transcript, so the chat that reads it learns why the session stalled.
    expect(toolEntries[0]?.content).to.contain('error: boom');
  });

  it('offers no tool while the task waits on its question, so the session only closes in text', async () => {
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Sort the files',
      description: 'Alphabetical order.',
      goal: '',
      origin: 'user',
      originChatId: null,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    const call = (id: string, name: string, args: object): CompletionResult =>
      ({ content: '', model: 'test-model', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    // The model calls a tool after its question, although the answer of the ask told it to end the turn.
    script = scripted(call('ask-1', 'tasks', { action: 'ask', id: task.id, question: 'Which file?' }), call('pages-1', 'list_pages', {}));
    engine = await open({ tasks });
    tasks.onSettle((record) => engine.handleTaskSettle(record));
    await tasks.dispatch(task.id, 'new-session', null);
    await engine.dispatch(task.id, 'new-session', null);
    // The closing round offered no tool, the call that came anyway ran nothing, and the turn ended there.
    expect(script.requests).to.have.lengthOf(2);
    expect(script.requests[1]?.tools).to.deep.equal([]);
    expect(windowCalls).to.have.lengthOf(0);
    expect(tasks.get(task.id)).to.include({ status: 'blocked', turns: 1 });
    expect(engine.list().every((chat) => !chat.running)).to.equal(true);
  });

  it('lists the connection menu without a key and without an address', async () => {
    const seeing = {
      id: 'account-2',
      label: 'Seeing account',
      baseUrl: 'https://seeing.invalid/v1',
      apiKey: 'seeing key',
      models: [{ id: 'seeing-model', vision: true }],
    };
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [ACCOUNT, seeing],
      defaultProviderId: seeing.id,
      defaultModel: 'seeing-model',
    });
    expect(await engine.connectionMenu()).to.deep.equal({
      accounts: [
        { id: 'account-1', label: 'Spec account', models: [{ id: 'test-model', label: 'test-model' }] },
        { id: 'account-2', label: 'Seeing account', models: [{ id: 'seeing-model', label: 'seeing-model · vision' }] },
      ],
      defaultProviderId: 'account-2',
      defaultModel: 'seeing-model',
    });
  });

  it('answers a send without a provider with a notice and no turn', async () => {
    await new WorkspaceSettingsStore(backend).saveProviderRegistry({
      accounts: [],
      defaultProviderId: null,
      defaultModel: null,
    });
    const chat = engine.create();
    expect(await engine.send({ chatId: chat.id, text: 'hello', images: [] })).to.equal(true);
    expect(script.requests).to.have.lengthOf(0);
    expect(engine.get(chat.id)?.entries[1]?.role).to.equal('notice');
  });

  it('stops the turn of a closed chat and leaves no session file behind', async () => {
    script = abortable();
    const chat = engine.create();
    await engine.send({ chatId: chat.id, text: 'hello', images: [] });
    await waitFor(() => script.requests.length === 1);
    engine.close(chat.id);
    await waitFor(() => !engine.isRunning(chat.id));
    expect(engine.list()).to.deep.equal([]);
    expect(engine.get(chat.id)).to.equal(null);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(existsSync(join(root, 'chats')) ? readdirSync(join(root, 'chats')) : []).to.deep.equal([]);
    // The closed chat pushed its removal, and nothing after it.
    expect(events.at(-1)).to.deep.equal({ kind: 'closed', chatId: chat.id });
  });

  it('closes the chat of one session file from the phone page, and leaves no session file', async () => {
    script = scripted(text('the reply'));
    const chatId = await turn('hello');
    const fileId = engine.get(chatId)?.fileId ?? '';
    await waitFor(() => existsSync(join(root, 'chats', `${fileId}.json`)));
    // An unknown session file closes nothing.
    engine.remoteClose('no-such-session');
    expect(engine.get(chatId)).to.not.equal(null);
    engine.remoteClose(fileId);
    expect(engine.list()).to.deep.equal([]);
    expect(events.at(-1)).to.deep.equal({ kind: 'closed', chatId });
    // The session file drops on the write chain of the store, so the removal lands a moment later.
    await waitFor(() => !existsSync(join(root, 'chats', `${fileId}.json`)));
    expect(readdirSync(join(root, 'chats'))).to.deep.equal([]);
  });

  it('restores the stored sessions of a workspace', async () => {
    script = scripted(text('the reply'));
    const chatId = await turn('hello');
    const fileId = engine.get(chatId)?.fileId ?? '';
    await waitFor(() => existsSync(join(root, 'chats', `${fileId}.json`)));
    engine = await open();
    await engine.restore();
    expect(engine.list().map((chat) => chat.id)).to.deep.equal([1]);
    expect(engine.list()[0]?.fileId).to.equal(fileId);
    expect(engine.list()[0]?.entries.map((entry) => entry.content)).to.deep.equal(['hello', 'the reply']);
    expect(engine.list()[0]?.running).to.equal(false);
  });

  it('freezes the system message of a chat when its session starts, across the facts and a restart', async () => {
    script = scripted(text('one'), text('two'));
    const chat = engine.create();
    expect(await engine.send({ chatId: chat.id, text: 'first', images: [] })).to.equal(true);
    await waitFor(() => !engine.isRunning(chat.id));
    const frozen = script.requests[0]?.messages[0]?.content ?? '';
    // The block states the facts of the start.
    expect(frozen).to.contain(' - Git repository: false');
    expect(frozen).to.not.contain('Source of the test');
    // The facts change after the start: the folder becomes a repository, and a known path appears.
    mkdirSync(join(root, '.git'));
    await new WorkspaceSettingsStore(backend).savePathRules([{ path: 'src', name: 'Source of the test', mode: 'allow' }]);
    expect(await engine.send({ chatId: chat.id, text: 'second', images: [] })).to.equal(true);
    await waitFor(() => !engine.isRunning(chat.id));
    expect(script.requests[1]?.messages[0]?.content).to.equal(frozen);
    // A new app run restores the session with the block it froze.
    await waitFor(() => existsSync(join(root, 'chats', `${chat.fileId}.json`)));
    engine = await open();
    await engine.restore();
    const restored = engine.list()[0]!;
    script = scripted(text('three'));
    expect(await engine.send({ chatId: restored.id, text: 'third', images: [] })).to.equal(true);
    await waitFor(() => !engine.isRunning(restored.id));
    expect(script.requests[0]?.messages[0]?.content).to.equal(frozen);
    // A chat that starts after the change freezes the new facts.
    const fresh = engine.create();
    script = scripted(text('four'));
    expect(await engine.send({ chatId: fresh.id, text: 'fourth', images: [] })).to.equal(true);
    await waitFor(() => !engine.isRunning(fresh.id));
    expect(script.requests[0]?.messages[0]?.content).to.contain(' - Git repository: true');
    expect(script.requests[0]?.messages[0]?.content).to.contain('Source of the test');
  });

  it('carries the origin of a task across a restore through its session file', async () => {
    // Four chats open before the restart, and the second one closes. The runtime ids of the
    // restored chats shift by one, so the stale id of the origin would name the chat after it.
    // The restore orders the sessions by their creation time, so each chat waits a moment.
    const pause = (): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    const first = engine.create();
    await pause();
    const closed = engine.create();
    await pause();
    const origin = engine.create();
    await pause();
    const last = engine.create();
    script = scripted(text('one'), text('two'), text('three'), text('four'));
    for (const chat of [first, closed, origin, last]) {
      expect(await engine.send({ chatId: chat.id, text: 'hello', images: [] })).to.equal(true);
      await waitFor(() => !engine.isRunning(chat.id));
    }
    engine.close(closed.id);
    await waitFor(() => !existsSync(join(root, 'chats', `${closed.fileId}.json`)));
    const tasks = await taskStore();
    const task = (await tasks.create({
      title: 'Agent task',
      description: '',
      goal: '',
      origin: 'agent',
      originChatId: origin.id,
      originSessionFileId: origin.fileId,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    expect(task.originChatId).to.equal(3);
    // The app run ends, and a new one restores the sessions and re-links the records.
    engine = await open({ tasks });
    await engine.restore();
    const restoredOrigin = engine.list().find((chat) => chat.fileId === origin.fileId)!;
    const restoredLast = engine.list().find((chat) => chat.fileId === last.fileId)!;
    expect(restoredOrigin.id).to.equal(2);
    expect(restoredLast.id).to.equal(3);
    expect(tasks.get(task.id)?.originChatId).to.equal(restoredOrigin.id);
    // An origin whose session never came back clears, so no other chat answers to its id.
    const gone = (await tasks.create({
      title: 'Orphan task',
      description: '',
      goal: '',
      origin: 'agent',
      originChatId: 3,
      originSessionFileId: closed.fileId,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    engine = await open({ tasks });
    await engine.restore();
    expect(tasks.get(gone.id)?.originChatId).to.equal(null);
    // A record of an earlier shape holds no session file, so its stale id clears the same way.
    const earlier = (await tasks.create({
      title: 'Earlier task',
      description: '',
      goal: '',
      origin: 'agent',
      originChatId: 3,
      parentTaskId: null,
      blockedBy: [],
    }))!;
    engine = await open({ tasks });
    await engine.restore();
    expect(tasks.get(earlier.id)?.originChatId).to.equal(null);
  });
});
