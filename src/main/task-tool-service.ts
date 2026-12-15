/**
 * The task tool of the main process: the `tasks` tool of the MCP host. The records and the task
 * sessions live in the worker core, so the handler runs the tool there as the `mcp` principal,
 * with no permission card: the cards belong to the chat agent. The chat agent carries the same
 * definition from the core of the worker, so the two surfaces serve one tool.
 */

import { TASK_TOOL_DEFINITIONS } from '../shared/task-tool.js';
import type { McpToolDescriptor, McpToolResult } from './mcp-host.js';
import { coreRequest } from './worker-service.js';

/** The caller a tool call carries, mirroring the session service shape. */
interface Caller {
  readonly principal: string;
  readonly source?: string;
}

/** Wraps one text as a tool result. */
function textResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }] };
}

/** Builds the tasks tool of the host: the shared definition with its handler over the worker core.
 * The core request carries no timeout, because the wait action of the tool sleeps until a task
 * settles. */
export function createTaskTools(): McpToolDescriptor[] {
  return TASK_TOOL_DEFINITIONS.map((definition) => ({
    ...definition,
    handler: async (args: Record<string, unknown>, caller: Caller): Promise<McpToolResult> => {
      const text = await coreRequest('task.tool', { principal: caller.principal, args, source: caller.source ?? null });
      return textResult(typeof text === 'string' ? text : 'The worker core answered without a text.');
    },
  }));
}
