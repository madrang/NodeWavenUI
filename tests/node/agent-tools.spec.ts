/**
 * Specs for the tool list of the chat agent: a `run` call that names no cwd carries the working
 * folder of the chat, a call that names one keeps it, and the other window and command tools
 * carry no cwd.
 */

import { expect } from 'chai';
import { availableAgentTools, type AgentToolDeps } from '../../dist/worker/agent-tools.js';

describe('the tool list of the chat agent', () => {
  it('sends the working folder as the cwd of a run call that names none', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const deps = {
      gate: { check: async () => {} },
      mcpClients: { nativeTools: () => [] },
      runWindowTool: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        return { content: [{ type: 'text', text: 'ok' }], isError: false };
      },
      workspacePath: '/work/workspace',
      workPath: '/work/project',
      storageShares: { readKey: async () => null },
      toolRules: () => [],
      source: 'chat-agent:1',
      chatId: 1,
      sessionFileId: 'spec-session',
      patchStore: {},
      pathRules: () => [],
    } as unknown as AgentToolDeps;
    const tools = availableAgentTools(deps);
    const run = tools.find((tool) => tool.name === 'run')!;
    await run.run({ command: 'npm test' });
    await run.run({ command: 'npm test', cwd: '/elsewhere' });
    const screenshot = tools.find((tool) => tool.name === 'screenshot')!;
    await screenshot.run({ pageId: 3 });
    expect(calls).to.deep.equal([
      { name: 'run', args: { command: 'npm test', cwd: '/work/project' } },
      { name: 'run', args: { command: 'npm test', cwd: '/elsewhere' } },
      { name: 'screenshot', args: { pageId: 3 } },
    ]);
  });
});
