/**
 * Specs for the permission gate of the worker core: a remembered workspace choice stores a rule
 * that covers the call the card showed and nothing wider, a remembered chat choice stays in the
 * memory of the gate for that chat and that call alone and dies with the chat, a stored deny
 * holds under a remembered chat allow, and the gate reads the stored rules after its ready.
 */

import { expect } from 'chai';
import { WorkerPermissionGate } from '../../dist/worker/permission-gate.js';
import type { PermissionRule, PermissionTarget } from '../../dist/shared/permissions.js';

/** A rule store that keeps its saves in memory and counts them. */
class MemoryStore {
  rules: PermissionRule[] = [];
  loads = 0;
  saves = 0;

  async loadPermissionRules(): Promise<readonly PermissionRule[]> {
    this.loads += 1;
    return this.rules;
  }

  async savePermissionRules(rules: readonly PermissionRule[]): Promise<void> {
    this.rules = [...rules];
    this.saves += 1;
  }
}

/** One guarded call that sits in the queue of the gate: its promise, and the id its card answers. */
interface QueuedCall {
  readonly call: Promise<void>;
  readonly id: number;
}

describe('the permission gate', () => {
  let store: MemoryStore;
  let gate: WorkerPermissionGate;

  beforeEach(() => {
    store = new MemoryStore();
    gate = new WorkerPermissionGate(store, () => {});
  });

  it('reads the stored rules after its ready, and loads them once', async () => {
    const stored: PermissionRule = {
      id: 'allow-read',
      enabled: true,
      principal: 'agent',
      resource: 'tool',
      actions: ['read'],
      effect: 'allow',
    };
    store.rules = [stored];
    // The gate holds no rule before the load, so a reader that does not wait reads an empty list.
    expect(gate.listRules()).to.deep.equal([]);
    await gate.ready();
    expect(gate.listRules()).to.deep.equal([stored]);
    await gate.ready();
    expect(store.loads).to.equal(1);
  });

  it('stores a remembered allow of one run as that command line only', async () => {
    const first = await queued(gate, 'run', { kind: 'command', command: 'npm test' }, 'chat-agent:1');
    await gate.resolveRequest(first.id, true, true);
    await first.call;
    expect(store.saves).to.equal(1);
    expect(store.rules[0]).to.deep.include({
      enabled: true,
      principal: 'agent',
      resource: 'command',
      actions: ['run'],
      effect: 'allow',
      pathPrefix: 'npm test',
    });
    await gate.check('agent', 'run', { kind: 'command', command: 'npm test' }, 'detail', 'chat-agent:1');
    const other = await queued(gate, 'run', { kind: 'command', command: 'npm test; rm -rf ~' }, 'chat-agent:1');
    await gate.resolveRequest(other.id, false, false);
    expect(await settled(other.call)).to.include('Permission denied');
  });

  it('carries the explanation of a denial to the agent, and a denial without one reads as before', async () => {
    const explained = await queued(gate, 'run', { kind: 'command', command: 'npm test' }, 'chat-agent:1');
    await gate.resolveRequest(explained.id, false, false, 'workspace', 'Use the test script of the workspace instead.');
    const message = await settled(explained.call);
    expect(message).to.include('Permission denied: the user rejected "agent" run on');
    expect(message).to.include('The user explains: Use the test script of the workspace instead.');
    const bare = await queued(gate, 'run', { kind: 'command', command: 'npm test' }, 'chat-agent:1');
    await gate.resolveRequest(bare.id, false, false);
    expect(await settled(bare.call)).to.not.include('The user explains');
  });

  it('stores a remembered allow of one read as that path only', async () => {
    const first = await queued(gate, 'read', { kind: 'file', path: '/work/a.md' }, 'chat-agent:1');
    await gate.resolveRequest(first.id, true, true);
    await first.call;
    expect(store.rules[0]).to.deep.include({
      resource: 'file',
      actions: ['read'],
      effect: 'allow',
      pathPrefix: '/work/a.md',
    });
    await gate.check('agent', 'read', { kind: 'file', path: '/work/a.md' }, 'detail', 'chat-agent:1');
    const other = await queued(gate, 'read', { kind: 'file', path: '/work/b.md' }, 'chat-agent:1');
    await gate.resolveRequest(other.id, false, false);
    expect(await settled(other.call)).to.include('Permission denied');
  });

  it('keeps a remembered chat choice in memory, for that chat and that path alone', async () => {
    const first = await queued(gate, 'read', { kind: 'file', path: '/work/a.md' }, 'chat-agent:1');
    await gate.resolveRequest(first.id, true, true, 'chat');
    await first.call;
    expect(store.saves).to.equal(0);
    expect(gate.listRules()).to.deep.equal([]);
    // The same path in the same chat reads with no card.
    await gate.check('agent', 'read', { kind: 'file', path: '/work/a.md' }, 'detail', 'chat-agent:1');
    // Another path of the same chat asks again.
    const otherPath = await queued(gate, 'read', { kind: 'file', path: '/work/other.md' }, 'chat-agent:1');
    await gate.resolveRequest(otherPath.id, false, false);
    expect(await settled(otherPath.call)).to.include('Permission denied');
    // The same path in another chat asks too.
    const other = await queued(gate, 'read', { kind: 'file', path: '/work/a.md' }, 'chat-agent:2');
    await gate.resolveRequest(other.id, false, false);
    expect(await settled(other.call)).to.include('Permission denied');
  });

  it('keeps a remembered chat choice of one run to that command line', async () => {
    const first = await queued(gate, 'run', { kind: 'command', command: 'npm test' }, 'chat-agent:1');
    await gate.resolveRequest(first.id, true, true, 'chat');
    await first.call;
    expect(store.saves).to.equal(0);
    // The same command in the same chat runs with no card.
    await gate.check('agent', 'run', { kind: 'command', command: 'npm test' }, 'detail', 'chat-agent:1');
    expect(gate.pendingRequests()).to.deep.equal([]);
    // Any other command asks again, even one that starts with the same words.
    const other = await queued(gate, 'run', { kind: 'command', command: 'npm test; rm -rf ~' }, 'chat-agent:1');
    await gate.resolveRequest(other.id, false, false);
    expect(await settled(other.call)).to.include('Permission denied');
  });

  it('drops the choices of a chat with the chat', async () => {
    const first = await queued(gate, 'read', { kind: 'file', path: '/work/a.md' }, 'chat-agent:1');
    await gate.resolveRequest(first.id, true, true, 'chat');
    await first.call;
    gate.revokeChatChoices(1);
    const again = await queued(gate, 'read', { kind: 'file', path: '/work/a.md' }, 'chat-agent:1');
    await gate.resolveRequest(again.id, false, false);
    expect(await settled(again.call)).to.include('Permission denied');
  });

  it('holds a stored deny under a remembered chat allow', async () => {
    const first = await queued(gate, 'vault.search', { kind: 'tool', name: 'vault.search' }, 'chat-agent:1');
    await gate.resolveRequest(first.id, true, true, 'chat');
    await first.call;
    await gate.addRule({
      id: 'deny-rule',
      enabled: true,
      principal: 'agent',
      resource: 'tool',
      actions: ['vault.search'],
      effect: 'deny',
    });
    const denied = await settled(
      gate.check('agent', 'vault.search', { kind: 'tool', name: 'vault.search' }, 'detail', 'chat-agent:1'),
    );
    expect(denied).to.include('Permission denied');
  });
});

/** Starts one guarded call and resolves once the gate queues the request. */
async function queued(
  gate: WorkerPermissionGate,
  action: string,
  target: PermissionTarget,
  source: string | null,
): Promise<QueuedCall> {
  const call = gate.check('agent', action, target, `detail ${action}`, source);
  for (let wait = 0; gate.pendingRequests().length === 0 && wait < 50; wait += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const request = gate.pendingRequests()[0];
  expect(request).to.not.equal(undefined);
  return { call, id: request!.id };
}

/** Awaits one call and reads how it settled: `allowed`, or the message of its refusal. */
async function settled(call: Promise<void>): Promise<string> {
  try {
    await call;
    return 'allowed';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
