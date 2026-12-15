/**
 * Specs for the tasks tool: the wait action wakes on a record change, so a settle answers at once
 * and a change elsewhere holds the wait, the list action prints short ids that the other actions
 * resolve, and the list action narrows the rows to the children of one parent. The flavor of the
 * MCP host serves the same definition with no permission card, because the cards belong to the
 * chat agent.
 */

import { expect } from 'chai';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore, type TaskCreateInput } from '../../dist/worker/task-store.js';
import { TaskTemplateStore } from '../../dist/worker/task-templates.js';
import type { PermissionCheck } from '../../dist/worker/agent-tools.js';
import { createHostTasksTool, createTasksTool, type TaskToolDeps } from '../../dist/worker/task-tools.js';
import { decidePermission, type PermissionRule } from '../../dist/shared/permissions.js';
import { TASK_TOOL_DEFINITION } from '../../dist/shared/task-tool.js';
import type { TaskRecord } from '../../dist/shared/tasks.js';

/** One draft of the specs: a record of the agent of chat 7, with no brief and no goal. */
function draft(title: string, parentTaskId: string | null = null): TaskCreateInput {
  return { title, description: '', goal: '', origin: 'agent', originChatId: 7, parentTaskId, blockedBy: [] };
}

/** Yields to the event loop once, so a subscription of the test arms. */
function tick(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe('the tasks tool', () => {
  let root: string;
  let store: TaskStore;
  let templates: TaskTemplateStore;
  let deps: TaskToolDeps;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nvtasktool-'));
    store = new TaskStore(root);
    await store.load();
    templates = new TaskTemplateStore(root);
    await templates.load();
    deps = {
      store,
      templates,
      dispatch: async () => '',
      retry: async () => '',
      send: async () => '',
      setTaskName: async () => '',
      verifyEvidence: (_task, evidence) => ({ verified: evidence, refused: [] }),
      readEntries: () => null,
      chatId: 7,
      sessionFileId: 'spec-session',
      check: { check: async () => {} },
      dispatchAllowed: () => false,
      source: 'spec',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('wakes the wait on the settle of the task it watches', async () => {
    const tool = createTasksTool(deps);
    const task = (await store.create(draft('Sort the files')))!;
    const waiting = tool.run({ action: 'wait', id: task.id, timeoutMs: 600000 });
    await tick();
    await store.cancel(task.id, 'Called off.');
    const output = await Promise.race([
      waiting,
      new Promise<string>((resolve) => {
        setTimeout(() => resolve('still waiting'), 1000);
      }),
    ]);
    // A poll of one second would keep the wait past the race.
    expect(output).to.not.equal('still waiting');
    expect((output as { text: string }).text).to.contain('Called off.');
  });

  it('holds the wait through a change elsewhere, then wakes on the settle', async () => {
    const tool = createTasksTool(deps);
    const task = (await store.create(draft('Sort the files')))!;
    let answered = false;
    const waiting = tool.run({ action: 'wait', id: task.id, timeoutMs: 600000 }).then((output) => {
      answered = true;
      return output;
    });
    await tick();
    // A record that lands changes the store, but the watched task still lives.
    await store.create(draft('Other work'));
    await tick();
    expect(answered).to.equal(false);
    await store.cancel(task.id, null);
    const output = await waiting;
    expect(output.text).to.contain('settled');
  });

  it('reads a task by the short id the list prints', async () => {
    const tool = createTasksTool(deps);
    const task = (await store.create(draft('Sort the files')))!;
    const list = await tool.run({ action: 'list' });
    const short = task.id.slice(0, 8);
    expect(list.text.startsWith(`${short} [draft] Sort the files`)).to.equal(true);
    const read = await tool.run({ action: 'read', id: short });
    expect(read.text).to.contain(`id: ${short} (${task.id})`);
  });

  it('lists the children of one parent', async () => {
    const tool = createTasksTool(deps);
    const parent = (await store.create(draft('Parent')))!;
    await store.create(draft('Child', parent.id));
    await store.create(draft('Unrelated'));
    const list = await tool.run({ action: 'list', parentTaskId: parent.id });
    expect(list.text.split('\n')).to.have.lengthOf(1);
    expect(list.text).to.contain('Child');
    expect(list.text).to.contain(`parent ${parent.id.slice(0, 8)}`);
  });

  it('lets only the session that runs a task write its plan', async () => {
    const tool = createTasksTool(deps);
    const task = (await store.create(draft('Planned')))!;
    await store.dispatch(task.id, 'new-session', null);
    // A chat that does not run the task writes nothing.
    let refusal = '';
    try {
      await tool.run({ action: 'plan', id: task.id, steps: ['Read'] });
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    expect(refusal).to.contain('Only the session that runs');
    await store.bindSession(task.id, 7, 'session-file-7');
    const written = await tool.run({
      action: 'plan',
      id: task.id,
      steps: ['Read the files', { text: 'Sort them', state: 'in_progress' }, { text: 'Check', state: 'unknown' }],
    });
    expect(written.text).to.equal(`The plan of task ${task.id} holds 3 steps.`);
    // A bare text and an unknown state both read as pending.
    expect(store.get(task.id)?.plan).to.deep.equal([
      { text: 'Read the files', state: 'pending' },
      { text: 'Sort them', state: 'in_progress' },
      { text: 'Check', state: 'pending' },
    ]);
    const read = await tool.run({ action: 'read', id: task.id });
    expect(read.text).to.contain('☐ Read the files');
    expect(read.text).to.contain('▶ Sort them');
  });

  it('holds a completion while a goal stays open, and refuses a proof with evidence the engine refuses', async () => {
    const tool = createTasksTool(deps);
    const task = (await store.create({ ...draft('Proven'), goals: ['The tests pass'] }))!;
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-file-7');
    const refusal = async (call: Record<string, unknown>): Promise<string> => {
      try {
        await tool.run(call);
        return '';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    expect(await refusal({ action: 'complete', id: task.id, result: 'Done.' })).to.contain('keeps 1 open goals');
    // The engine refuses a patch the session never proposed.
    let holds = false;
    const verifying = (): TaskToolDeps => ({
      ...deps,
      verifyEvidence: (_task, evidence) => ({
        verified: holds ? evidence : [],
        refused: holds ? [] : ['patch 999 is no patch the session of the task proposed'],
      }),
    });
    let message = '';
    try {
      await createTasksTool(verifying()).run({ action: 'prove', id: task.id, goal: 1, evidence: [{ kind: 'patch', id: 999 }] });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('refused its items');
    expect(store.get(task.id)?.goals[0]?.met).to.equal(false);
    holds = true;
    const proved = await createTasksTool(verifying()).run({
      action: 'prove',
      id: task.id,
      goal: 'The tests pass',
      evidence: [{ kind: 'patch', id: 999 }],
    });
    expect(proved.text).to.contain('Every goal is met');
    const done = await tool.run({ action: 'complete', id: task.id, result: 'Done.' });
    expect(done.text).to.contain('waits for the user review');
  });

  it('reads the transcript of the session when the caller asks for the entries', async () => {
    const task = (await store.create(draft('Read')))!;
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-file-7');
    deps = { ...deps, readEntries: () => 'user: the brief\nassistant: the reply' };
    const reading = createTasksTool(deps);
    const transcript = await reading.run({ action: 'read', id: task.id, part: 'entries' });
    expect(transcript.text).to.equal('user: the brief\nassistant: the reply');
    // A chat that neither runs the task nor caused it reads no transcript.
    const outsider = createTasksTool({ ...deps, chatId: 8 });
    let message = '';
    try {
      await outsider.run({ action: 'read', id: task.id, part: 'entries' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('may not read the session');
  });

  it('lets only the session that runs a task ask its operator, and answers a wait with the question', async () => {
    const task = (await store.create(draft('Asking')))!;
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-file-7');
    let message = '';
    try {
      await createTasksTool({ ...deps, chatId: 8 }).run({ action: 'ask', id: task.id, question: 'Which file?' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('may ask its operator');
    const asked = await createTasksTool(deps).run({ action: 'ask', id: task.id, question: 'Which file?' });
    expect(asked.text).to.contain('now waits (blocked)');
    // The wait of a parent answers with the question, so the parent can answer or wait again.
    const waiting = createTasksTool({ ...deps, chatId: 8 }).run({ action: 'wait', id: task.id, timeoutMs: 600000 });
    const answer = (await Promise.race([
      waiting,
      new Promise<string>((resolve) => {
        setTimeout(() => resolve('still waiting'), 1000);
      }),
    ])) as { text: string };
    expect(answer.text).to.contain('waits on the answer of the operator: Which file?');
  });

  it('creates a task from a template, and an argument of the create overrides the template', async () => {
    const tool = createTasksTool(deps);
    const template = await templates.save({
      ...(await store.create(draft('Cleanup')))!,
      description: 'Clean the build folders.',
      goal: 'The tree builds again.',
      category: 'Chores',
    });
    // The template fills the brief, the goal, and the category. The title of the call overrides.
    const created = await tool.run({ action: 'create', template: template.id.slice(0, 8), title: 'My cleanup' });
    expect(created.text).to.contain('My cleanup');
    const task = store.list().find((record) => record.title === 'My cleanup');
    expect(task).to.include({ description: 'Clean the build folders.', goal: 'The tree builds again.', category: 'Chores' });
    // The templates action lists the templates with their short ids and their categories.
    const listed = await tool.run({ action: 'templates' });
    expect(listed.text).to.contain('[Chores] Cleanup');
    // A template that matches no template refuses the create.
    let message = '';
    try {
      await tool.run({ action: 'create', template: 'no-such-template' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('matches no template');
  });

  it('reads a proof the way a model sends it: the goal as text, and the proof as JSON text', async () => {
    const task = (await store.create({ ...draft('Proven'), goals: ['The tests pass', 'The readme reads well'] }))!;
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-file-7');
    const tool = createTasksTool(deps);
    const proved = await tool.run({
      action: 'prove',
      id: task.id,
      goal: '2',
      proof: '[{"kind": "command", "command": "npm test"}]',
    });
    expect(proved.text).to.contain('Goal 2 of task');
    expect(store.get(task.id)?.goals.map((goal) => goal.met)).to.deep.equal([false, true]);
    // The proof also takes a list, and the goal its text.
    const again = await tool.run({ action: 'prove', id: task.id, goal: 'The tests pass', proof: [{ kind: 'patch', id: 4 }] });
    expect(again.text).to.contain('Every goal is met');
    // A proof that is no list still refuses.
    let refusal = '';
    try {
      await tool.run({ action: 'prove', id: task.id, goal: 1, proof: 'npm test' });
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    expect(refusal).to.contain('needs a list');
  });

  it('takes the short id the list prints in every action that changes the record', async () => {
    let dispatchedAs = '';
    let sentTo = '';
    deps = {
      ...deps,
      dispatch: async (id) => {
        dispatchedAs = id;
        return 'A new chat session opened for the task.';
      },
      send: async (id) => {
        sentTo = id;
        return 'The message entered the session.';
      },
    };
    const tool = createTasksTool(deps);
    const task = (await store.create({ ...draft('Sorted'), goals: ['The tests pass'] }))!;
    const short = task.id.slice(0, 8);
    // The dispatch resolves the record first, so the store and the engine read the full id.
    await tool.run({ action: 'dispatch', id: short, mode: 'new-session' });
    expect(dispatchedAs).to.equal(task.id);
    expect(store.get(task.id)?.status).to.equal('queued');
    await store.bindSession(task.id, 7, 'session-file-7');
    expect((await tool.run({ action: 'plan', id: short, steps: ['Read'] })).text).to.contain('holds 1 steps');
    expect((await tool.run({ action: 'goals', id: short, goals: ['The tests pass'] })).text).to.contain('holds 1 goals');
    const proved = await tool.run({ action: 'prove', id: short, goal: 1, proof: [{ kind: 'command', command: 'npm test' }] });
    expect(proved.text).to.contain('Goal 1 of task');
    await tool.run({ action: 'send', id: short, message: 'Keep going.' });
    expect(sentTo).to.equal(task.id);
    expect((await tool.run({ action: 'ask', id: short, question: 'Which file?' })).text).to.contain('now waits (blocked)');
    await store.unblock(task.id);
    expect((await tool.run({ action: 'complete', id: short, result: 'Sorted.' })).text).to.contain('waits for the user review');
    expect((await tool.run({ action: 'cancel', id: short, reason: 'No longer needed.' })).text).to.contain('cancelled');
    expect((await tool.run({ action: 'reopen', id: short })).text).to.contain('reopened as a draft');
    expect(store.get(task.id)?.status).to.equal('draft');
    const other = (await store.create(draft('Failed')))!;
    await store.dispatch(other.id, 'new-session', null);
    await store.bindSession(other.id, 7, 'session-file-8');
    const failed = await tool.run({ action: 'fail', id: other.id.slice(0, 8), reason: 'No way through.' });
    expect(failed.text).to.contain('failed');
    expect(store.get(other.id)?.status).to.equal('failed');
  });

  it('refuses a goals action that names no goals, so a missing argument keeps the checklist', async () => {
    const task = (await store.create({ ...draft('Kept'), goals: ['The tests pass'] }))!;
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-file-7');
    let message = '';
    try {
      await createTasksTool(deps).run({ action: 'goals', id: task.id });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('The argument "goals" needs a list of goal texts');
    expect(store.get(task.id)?.goals.map((goal) => goal.text)).to.deep.equal(['The tests pass']);
    // An empty list still clears the checklist.
    const cleared = await createTasksTool(deps).run({ action: 'goals', id: task.id, goals: [] });
    expect(cleared.text).to.contain('holds 0 goals');
    expect(store.get(task.id)?.goals).to.deep.equal([]);
  });

  it('refuses a token cap under the smallest cap a record takes, and takes that smallest cap', async () => {
    const tool = createTasksTool(deps);
    let message = '';
    try {
      await tool.run({ action: 'create', title: 'Small budget', maxTokens: 10_000 });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    // A small cap sits at the wrap-up reserve from the first round, so the create refuses it.
    expect(message).to.contain('The argument "maxTokens" needs 40000 or more');
    expect(store.list()).to.have.lengthOf(0);
    await tool.run({ action: 'create', title: 'Full budget', maxTokens: 40_000 });
    expect(store.list().find((record) => record.title === 'Full budget')?.maxTokens).to.equal(40_000);
    // The round budget takes its own minimum.
    message = '';
    try {
      await tool.run({ action: 'create', title: 'Few rounds', maxTurns: 2 });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('The argument "maxTurns" needs 4 or more');
    expect(store.list()).to.have.lengthOf(1);
    await tool.run({ action: 'create', title: 'Four rounds', maxTurns: 4 });
    expect(store.list().find((record) => record.title === 'Four rounds')?.maxTurns).to.equal(4);
  });

  it('names the parent a create misses, and refuses a step of a plan without text', async () => {
    const tool = createTasksTool(deps);
    let message = '';
    try {
      await tool.run({ action: 'create', title: 'Orphan', parentTaskId: 'no-such-parent' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('The parent task no-such-parent matches no record');
    const task = (await store.create(draft('Planned')))!;
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-file-7');
    message = '';
    try {
      await tool.run({ action: 'plan', id: task.id, steps: ['Read', ''] });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('Every step of the plan needs a text');
    expect(store.get(task.id)?.plan).to.deep.equal([]);
  });

  it('retries a failed task by its short id on the session the call names, and only from its session or its origin chat', async () => {
    const task = (await store.create(draft('Retried')))!;
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-file-7');
    await store.fail(task.id, 'The provider never answered.', 'provider');
    let retriedAs = '';
    deps = {
      ...deps,
      retry: async (id, mode, sessionFileId) => {
        retriedAs = `${id} ${mode} ${sessionFileId ?? '-'}`;
        return 'The task returns to the queue.';
      },
    };
    const retried = await createTasksTool(deps).run({ action: 'retry', id: task.id.slice(0, 8), mode: 'session', sessionFileId: 'session-file-9' });
    expect(retried.text).to.equal('The task returns to the queue.');
    expect(retriedAs).to.equal(`${task.id} session session-file-9`);
    // A chat that neither ran the task nor created it retries nothing.
    let message = '';
    try {
      await createTasksTool({ ...deps, chatId: 8 }).run({ action: 'retry', id: task.id });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('may not retry');
  });

  it('takes the work path of a create, names the folder in the reply, and prints it in the read', async () => {
    mkdirSync(join(root, 'docs'));
    store.setPathRulesReader(async () => [{ path: 'docs', name: 'Docs', mode: 'allow' }]);
    const tool = createTasksTool(deps);
    const created = await tool.run({ action: 'create', title: 'Sort the files', workPath: 'Docs' });
    const task = store.list()[0]!;
    expect(task.workPath).to.equal(join(root, 'docs'));
    expect(created.text).to.contain(`It works in ${join(root, 'docs')}.`);
    const read = await tool.run({ action: 'read', id: task.id });
    expect(read.text).to.contain(`work path: ${join(root, 'docs')}`);
    const plain = await tool.run({ action: 'create', title: 'Plain' });
    expect(plain.text).to.not.contain('It works in');
    expect(store.list().find((record) => record.title === 'Plain')?.workPath).to.equal(null);
  });

  it('names a task whose session waits on a permission card in the read', async () => {
    const tool = createTasksTool(deps);
    const task = (await store.create(draft('Sort the files')))!;
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-7');
    const waiting = createTasksTool({ ...deps, pendingRequests: () => [{ source: 'chat-agent:7' }] });
    expect((await waiting.run({ action: 'read', id: task.id })).text).to.contain('waits: the session waits on a permission card');
    // A card of another chat holds nothing.
    const elsewhere = createTasksTool({ ...deps, pendingRequests: () => [{ source: 'chat-agent:9' }] });
    expect((await elsewhere.run({ action: 'read', id: task.id })).text).to.not.contain('waits:');
    expect((await tool.run({ action: 'read', id: task.id })).text).to.not.contain('waits:');
  });

  /** One running task whose session is chat 7, with the fields the create names. */
  async function runningTask(create: Partial<TaskCreateInput> = {}): Promise<TaskRecord> {
    const task = (await store.create({ ...draft('Sort the files'), ...create }))!;
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-7');
    return task;
  }

  it('takes the ask limit of a create, keeps zero as asking off, and sets none without the argument', async () => {
    const tool = createTasksTool(deps);
    await tool.run({ action: 'create', title: 'Sort the files', maxAsks: 3 });
    await tool.run({ action: 'create', title: 'Name the files', maxAsks: 0 });
    await tool.run({ action: 'create', title: 'Move the files' });
    // An argument of another shape reads as absent.
    await tool.run({ action: 'create', title: 'Copy the files', maxAsks: -1 });
    const taskOf = (title: string): TaskRecord => store.list().find((task) => task.title === title)!;
    expect(taskOf('Sort the files').maxAsks).to.equal(3);
    expect(taskOf('Name the files').maxAsks).to.equal(0);
    expect(taskOf('Move the files').maxAsks).to.equal(null);
    expect(taskOf('Copy the files').maxAsks).to.equal(null);
    expect((await tool.run({ action: 'read', id: taskOf('Sort the files').id })).text).to.contain('asks: 0 of 3 this stretch');
    expect((await tool.run({ action: 'read', id: taskOf('Move the files').id })).text).to.contain('the default of the workspace applies');
  });

  it('refuses an ask past the limit of the record, and counts the asks of one running stretch', async () => {
    const task = await runningTask({ maxAsks: 2 });
    const tool = createTasksTool(deps);
    expect((await tool.run({ action: 'ask', id: task.id, question: 'Which folder?' })).text).to.contain('now waits (blocked)');
    await store.unblock(task.id);
    await tool.run({ action: 'ask', id: task.id, question: 'Which branch?' });
    await store.unblock(task.id);
    // The third ask changes nothing: the task runs on and nothing blocks.
    const refused = await tool.run({ action: 'ask', id: task.id, question: 'Which name?' });
    expect(refused.text).to.contain('spent its 2 asks');
    expect(store.get(task.id)).to.include({ status: 'running', asks: 2 });
    expect((await tool.run({ action: 'read', id: task.id })).text).to.contain('asks: 2 of 2 this stretch');
  });

  it('binds the default of the workspace to a record that sets no limit', async () => {
    const task = await runningTask();
    const limited = createTasksTool({ ...deps, workspaceAskLimit: async () => 1 });
    await limited.run({ action: 'ask', id: task.id, question: 'Which folder?' });
    await store.unblock(task.id);
    expect((await limited.run({ action: 'ask', id: task.id, question: 'Which branch?' })).text).to.contain('spent its 1 ask');
    // The limit of the record wins over the default of the workspace, and zero turns asking off.
    const own = await runningTask({ maxAsks: 0 });
    const off = createTasksTool({ ...deps, workspaceAskLimit: async () => 5 });
    expect((await off.run({ action: 'ask', id: own.id, question: 'Which?' })).text).to.contain('Asks are off');
    expect(store.get(own.id)).to.include({ status: 'running', asks: 0 });
  });

  it('turns asking off with a default of zero on the workspace', async () => {
    const task = await runningTask();
    const off = createTasksTool({ ...deps, workspaceAskLimit: async () => 0 });
    expect((await off.run({ action: 'ask', id: task.id, question: 'Which?' })).text).to.contain('Asks are off');
    expect(store.get(task.id)).to.include({ status: 'running', asks: 0 });
  });

  it('lets a task ask without a limit', async () => {
    const task = await runningTask();
    const tool = createTasksTool(deps);
    for (const question of ['One?', 'Two?', 'Three?', 'Four?']) {
      expect((await tool.run({ action: 'ask', id: task.id, question })).text).to.contain('now waits (blocked)');
      await store.unblock(task.id);
    }
    expect(store.get(task.id)?.asks).to.equal(4);
  });

  it('clears the asks with the running stretch', async () => {
    const task = await runningTask();
    const tool = createTasksTool(deps);
    await tool.run({ action: 'ask', id: task.id, question: 'One?' });
    await store.unblock(task.id);
    await store.cancel(task.id, 'Called off.');
    await store.reopen(task.id);
    expect(store.get(task.id)).to.include({ status: 'draft', asks: 0 });
  });

  it('lists the record actions each chat holds, as the read answers', async () => {
    const task = (await store.create(draft('Sort the files')))!;
    const tool = createTasksTool(deps);
    // A draft of chat 7, its origin: it reads, waits, dispatches, sends, cancels, and writes the checklist and the parent link.
    expect((await tool.run({ action: 'read', id: task.id })).text).to.contain(
      'actions (this chat): read, wait, dispatch, send, cancel, goals, parent',
    );
    // Another chat only reads and waits.
    const other = createTasksTool({ ...deps, chatId: 8 });
    expect((await other.run({ action: 'read', id: task.id })).text).to.contain('actions (this chat): read, wait');
    // The session that runs the task writes its plan and settles the work.
    await store.dispatch(task.id, 'new-session', null);
    await store.bindSession(task.id, 7, 'session-7');
    expect((await tool.run({ action: 'read', id: task.id })).text).to.contain(
      'actions (this chat): read, wait, send, cancel, plan, goals, parent, prove, ask, complete, fail',
    );
    // A failed record reopens and retries for the chat that owns it, and its plan no longer changes.
    await store.fail(task.id, 'Broke.');
    expect((await tool.run({ action: 'read', id: task.id })).text).to.contain(
      'actions (this chat): read, wait, send, reopen, retry, goals, parent',
    );
  });

  it('sets the parent of a task from its session or its origin chat, and refuses the other chats and a bad link', async () => {
    const tool = createTasksTool(deps);
    const parent = (await store.create(draft('Parent')))!;
    const child = (await store.create(draft('Child')))!;
    const grandchild = (await store.create(draft('Grandchild', child.id)))!;
    /** Reads the refusal of one call, or an empty text when the call runs. */
    const refusal = async (call: Record<string, unknown>): Promise<string> => {
      try {
        await tool.run(call);
        return '';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    // The short id of the list output names the parent, the record keeps the full id, and the read names the link.
    const linked = await tool.run({ action: 'parent', id: child.id.slice(0, 8), parentTaskId: parent.id.slice(0, 8) });
    expect(linked.text).to.contain(`now sits under the parent ${parent.id}.`);
    expect(store.get(child.id)?.parentTaskId).to.equal(parent.id);
    expect((await tool.run({ action: 'read', id: child.id })).text).to.contain(`parent: ${parent.id.slice(0, 8)}`);
    // A link that closes a loop refuses: the record under itself, or under its own child.
    expect(await refusal({ action: 'parent', id: parent.id, parentTaskId: grandchild.id })).to.contain(
      'cannot sit under itself or under one of its own children',
    );
    // A parent that matches no record refuses too, and the link stays whole.
    expect(await refusal({ action: 'parent', id: child.id, parentTaskId: 'no-such-parent' })).to.contain('matches no record');
    expect(store.get(child.id)?.parentTaskId).to.equal(parent.id);
    // A call that names no argument changes nothing, so a missing argument never clears a link.
    expect(await refusal({ action: 'parent', id: child.id })).to.contain('The argument "parentTaskId" needs');
    expect(store.get(child.id)?.parentTaskId).to.equal(parent.id);
    // An argument of another shape than a text or a null refuses: a number, a boolean, a list,
    // and an object never clear a link.
    for (const value of [7, false, {}, []]) {
      expect(await refusal({ action: 'parent', id: child.id, parentTaskId: value }), JSON.stringify(value)).to.contain(
        'The argument "parentTaskId" needs',
      );
      expect(store.get(child.id)?.parentTaskId).to.equal(parent.id);
    }
    // An empty text clears the link, and so does a null: the clear an agent of the MCP host sends.
    for (const value of ['', null]) {
      await tool.run({ action: 'parent', id: child.id, parentTaskId: parent.id });
      const cleared = await tool.run({ action: 'parent', id: child.id, parentTaskId: value });
      expect(cleared.text, JSON.stringify(value)).to.contain('sits under no parent');
      expect(store.get(child.id)?.parentTaskId).to.equal(null);
    }
    // A chat that neither runs the task nor caused it sets no parent.
    let message = '';
    try {
      await createTasksTool({ ...deps, chatId: 8 }).run({ action: 'parent', id: child.id, parentTaskId: parent.id });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).to.contain('may not set the parent');
    expect(store.get(child.id)?.parentTaskId).to.equal(null);
  });
});

/** One check the gate of the host specs received. */
interface HostCheck {
  readonly principal: string;
  readonly action: string;
  readonly tool: string;
  readonly source: string | null | undefined;
  readonly preauthorized: boolean | undefined;
}

describe('the tasks tool of the MCP host', () => {
  let root: string;
  let store: TaskStore;
  let templates: TaskTemplateStore;
  /** The checks the gate received. */
  let checks: HostCheck[];
  /** The permission rules the gate reads. */
  let rules: PermissionRule[];
  /** The decisions of the pipeline that ended on a card. The host shows none. */
  let cards: number;
  /** The checks that reached the deps of a chat. The host asks nothing there. */
  let chatChecks: number;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nvhosttask-'));
    store = new TaskStore(root);
    await store.load();
    templates = new TaskTemplateStore(root);
    await templates.load();
    checks = [];
    rules = [];
    cards = 0;
    chatChecks = 0;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** The gate of the worker core as the specs see it: every check lands in the list, the decision
   * pipeline of the permissions decides it, and a card counts and refuses, because no user sits at
   * the gate of the specs. */
  function gate(): PermissionCheck {
    return {
      check: async (principal, action, target, _detail, source, preauthorized) => {
        const tool = target.kind === 'tool' ? target.name : target.kind;
        checks.push({ principal, action, tool, source, preauthorized });
        const decision = decidePermission(principal, action, target, rules, preauthorized);
        if (decision === 'deny') {
          throw new Error(`Permission denied: "${principal}" may not run "${action}" on tool ${tool}.`);
        }
        if (decision === 'ask') {
          cards += 1;
          throw new Error('The gate of the specs shows no card.');
        }
      },
    };
  }

  /** The host tool over the deps of chat 7, a chat that owns no record until a test makes one. */
  function host(source: string | null = 'mcp-session-1') {
    return createHostTasksTool(
      {
        store,
        templates,
        dispatch: async () => 'dispatched',
        retry: async () => 'retried',
        send: async () => 'sent',
        setTaskName: async () => 'named',
        verifyEvidence: (_task, evidence) => ({ verified: evidence, refused: [] }),
        readEntries: () => null,
        chatId: 7,
        sessionFileId: 'spec-session',
        check: {
          check: async () => {
            chatChecks += 1;
          },
        },
        dispatchAllowed: () => false,
        source: 'chat-agent:7',
      },
      gate(),
      source,
    );
  }

  /** Reads the refusal of one call, or an empty text when the call runs. */
  async function refusal(call: Record<string, unknown>): Promise<string> {
    try {
      await host().run(call);
      return '';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  it('serves the definition the chat agent serves', () => {
    const deps: TaskToolDeps = {
      store,
      templates,
      dispatch: async () => '',
      retry: async () => '',
      send: async () => '',
      setTaskName: async () => '',
      verifyEvidence: (_task, evidence) => ({ verified: evidence, refused: [] }),
      readEntries: () => null,
      chatId: 7,
      sessionFileId: 'spec-session',
      check: { check: async () => {} },
      dispatchAllowed: () => false,
      source: 'spec',
    };
    for (const tool of [createTasksTool(deps), host()]) {
      expect(tool.name).to.equal(TASK_TOOL_DEFINITION.name);
      expect(tool.description).to.equal(TASK_TOOL_DEFINITION.description);
      expect(tool.inputSchema).to.equal(TASK_TOOL_DEFINITION.inputSchema);
    }
  });

  it('runs every action with no card, and a deny rule on the tool refuses the host', async () => {
    const properties = TASK_TOOL_DEFINITION.inputSchema['properties'] as Record<string, { readonly enum?: readonly string[] }>;
    const actions = properties['action']?.enum ?? [];
    expect(actions.length).to.be.greaterThan(0);
    /** The calls of the walk, each on a record that does not exist: every action of the schema,
     * the transcript read, and an action the schema does not name. */
    const calls: readonly Record<string, unknown>[] = [
      ...actions.map((action) => ({ action, id: 'missing' })),
      { action: 'read', id: 'missing', part: 'entries' },
      { action: 'no-such-action', id: 'missing' },
    ];
    /** The rules of the workspace, and whether the host tool runs under them. */
    const cases: readonly { readonly rules: readonly PermissionRule[]; readonly runs: boolean }[] = [
      { rules: [], runs: true },
      {
        rules: [{ id: 'allow-host-tasks', enabled: true, principal: 'mcp', resource: 'tool', actions: ['tasks'], effect: 'allow' }],
        runs: true,
      },
      {
        rules: [{ id: 'deny-host-tasks', enabled: true, principal: 'mcp', resource: 'tool', actions: ['tasks'], effect: 'deny' }],
        runs: false,
      },
    ];
    for (const item of cases) {
      rules = [...item.rules];
      for (const call of calls) {
        checks = [];
        const count = store.list().length;
        const message = await refusal(call);
        const action = String(call['action']);
        // The name action serves a chat, so the host refuses it before the gate.
        if (action === 'name') {
          expect(message).to.contain('The MCP host holds no chat');
          expect(checks).to.have.length(0);
        } else if (item.runs) {
          // Each call reaches the gate once, and the pipeline of the permissions asks nothing from the host.
          expect(checks, `the checks of ${action}`).to.have.length(1);
          expect(checks[0]).to.include({ principal: 'mcp', action: 'tasks', tool: 'tasks', source: 'mcp-session-1' });
          expect(checks[0]?.preauthorized).to.equal(undefined);
        } else {
          expect(message, `the refusal of ${action}`).to.contain('Permission denied');
        }
        expect(chatChecks).to.equal(0);
        expect(store.list().length).to.equal(count);
      }
    }
    // The cards belong to the chat agent: the pipeline of the host ended on none.
    expect(cards).to.equal(0);
  });

  it('owns every record with no card, and the proof of a goal still needs the evidence the engine verifies', async () => {
    const parent = (await store.create(draft('Review the findings')))!;
    const child = (await store.create(draft('One finding')))!;
    const tool = host();
    // The host holds no chat and needs no approval: the parent link, the checklist, and a record of
    // its own that names no origin chat.
    const linked = await tool.run({ action: 'parent', id: child.id, parentTaskId: parent.id });
    expect(linked.text).to.contain(`now sits under the parent ${parent.id}.`);
    expect((await tool.run({ action: 'goals', id: child.id, goals: ['One finding stands alone'] })).text).to.contain(
      'holds 1 goals',
    );
    const created = await tool.run({ action: 'create', title: 'Second finding', parentTaskId: parent.id });
    const ownId = /Task ([0-9a-f-]{36}) created/.exec(created.text)?.[1];
    expect(store.list().find((task) => task.title === 'Second finding')).to.include({
      parentTaskId: parent.id,
      origin: 'agent',
      originChatId: null,
    });
    expect(checks).to.have.length(3);
    expect(cards).to.equal(0);
    // The read of a record names every action of the record: the ones of a session and an owner,
    // on a record the host created and on a record of a chat.
    expect((await tool.run({ action: 'read', id: ownId ?? '' })).text).to.contain(
      'actions: read, wait, dispatch, send, cancel, plan, goals, parent',
    );
    expect((await tool.run({ action: 'read', id: child.id })).text).to.contain(
      'actions: read, wait, dispatch, send, cancel, plan, goals, parent',
    );
    await store.dispatch(child.id, 'new-session', null);
    await store.bindSession(child.id, 9, 'session-9');
    expect((await tool.run({ action: 'read', id: child.id })).text).to.contain('plan, goals, parent, prove, ask, complete, fail');
    // The host owns the record, but the checklist still holds the completion back until a proof the
    // engine verifies meets the goal.
    expect(await refusal({ action: 'complete', id: child.id, result: 'Done' })).to.contain('keeps 1 open goals');
    const plan = await tool.run({ action: 'plan', id: child.id, steps: ['Read the code'] });
    expect(plan.text).to.contain('holds 1 steps');
    const proved = await tool.run({ action: 'prove', id: child.id, goal: 1, proof: [{ kind: 'command', command: 'npm test' }] });
    expect(proved.text).to.contain('Goal 1 of task');
    expect((await tool.run({ action: 'complete', id: child.id, result: 'Done' })).text).to.contain('waits for the user review');
    expect(chatChecks).to.equal(0);
    expect(cards).to.equal(0);
  });
});
