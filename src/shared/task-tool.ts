/**
 * The definition of the tasks tool: name, description, and input schema. The worker core builds the
 * tool over the task records for the chat agent, and the MCP host of the main process serves the same
 * definition through the core, like the window tools and the command tools: one list, two surfaces,
 * no drift.
 */

import { TASK_MIN_TOKEN_CAP, TASK_MIN_TURN_CAP } from './tasks.js';
import type { WindowToolDefinition } from './window-tools.js';

/** The static definition of the tasks tool. */
export const TASK_TOOL_DEFINITION: WindowToolDefinition = {
  name: 'tasks',
  description:
    'Manages the tasks of the workspace. Action name titles the work of this chat: it renames the tab, groups the patch events, and feeds the commit title. The other actions serve the dispatchable task records: create starts a draft (title, description, goal, goals, workPath, maxAsks, parentTaskId, blockedBy, the caps maxTokens, maxTurns, timeLimitMs, and the plan), dispatch binds one to a chat session, list and read inspect them (list narrows by status or parentTaskId, and read answers the record or the transcript of the session), send steers a task session, plan replaces the steps of the plan of the task the session runs (only the session agent), goals replaces the checklist of a task (its session or its origin chat), parent sets the parent of a task (its session or its origin chat: the id of the new parent, or an empty text or a null for none), prove meets one goal of the checklist with a proof list that the engine verifies (only the session agent), ask puts a question to the operator and blocks the task until the answer arrives (only the session agent; a limit of the record or of the workspace counts the asks of the running stretch, and a spent limit refuses the ask), templates lists the task templates of the workspace, complete and fail settle the work of the session agent (only the session agent), wait blocks until review or a terminal state, cancel stops a task of this chat, and reopen returns one settled task of this chat to a draft that the user approves and dispatches again. retry returns one failed task of this chat and the children it failed to the queue, on a new session or on the session the call names. A task leaves the queue only when every blockedBy task reached done. A budget that runs low or a time limit that passes wraps the session up: it keeps the write-back tools only, and the task then ends as exhausted or timeout unless the agent settles it. One task holds one independent outcome. Its goals list the verifiable end results of that outcome, never separate findings or features. When work yields several independent items, create one parent task first without a checklist, then create one child task per item with parentTaskId.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'name',
          'create',
          'dispatch',
          'list',
          'read',
          'send',
          'plan',
          'goals',
          'parent',
          'prove',
          'ask',
          'templates',
          'complete',
          'fail',
          'wait',
          'cancel',
          'reopen',
          'retry',
        ],
        description: 'The task action to run.',
      },
      title: { type: 'string', description: 'The task title. Actions name and create.' },
      description: { type: 'string', description: 'The task description: the later commit description on name, the brief on create.' },
      goal: {
        type: ['string', 'integer'],
        description:
          'The completion test in prose on create. On prove, the goal to meet: its number from 1, or its text. Actions create and prove.',
      },
      goals: {
        type: 'array',
        items: { type: 'string' },
        description:
          'The checklist of the task: one verifiable end result per item. A goal names what holds when the task is done, so it is never a step and never a second finding. A finding that stands alone takes a child task of its own. Each goal stays open until the session proves it, and complete refuses while one is open. Actions create and goals.',
      },
      evidence: {
        type: 'string',
        description: 'The evidence of the goal test, as text. Action complete only.',
      },
      proof: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['patch', 'command'] },
            id: { type: 'integer' },
            command: { type: 'string' },
          },
          required: ['kind'],
        },
        description:
          'The proof of a goal, as a list. Each item names a patch this session proposed (kind patch, id), or a command this session ran (kind command, command). The engine verifies each item. Action prove only.',
      },
      parentTaskId: {
        type: 'string',
        description:
          'The parent task on create: the record that groups this task with its siblings and names the scope of the whole effort in its description. Create the parent first, then pass its id on each child. A dispatch starts a session on the brief of that record alone, so the goals of the children do not count for the parent: the parent carries no checklist. On parent, the new parent of the task: its full id or the short start, and an empty string or a null clears the link. On list, the parent whose children the rows name.',
      },
      blockedBy: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Task ids that must reach done before this task may run. Leave empty for independent sibling tasks so they can run in any order. Action create only.',
      },
      maxTokens: {
        type: 'integer',
        description: `The token cap of the whole task: prompt and completion tokens summed over its rounds. Absent means no cap. The smallest cap is ${TASK_MIN_TOKEN_CAP}. Action create only.`,
      },
      maxTurns: {
        type: 'integer',
        description: `The round cap of the whole task. Absent means no cap. The smallest cap is ${TASK_MIN_TURN_CAP}. Action create only.`,
      },
      timeLimitMs: {
        type: 'integer',
        description: 'The wall-clock cap of one running stretch, in milliseconds. Absent means no cap. Action create only.',
      },
      maxAsks: {
        type: 'integer',
        description:
          'The questions one running stretch of the task allows. Absent means the default of the workspace applies, which is no limit when the workspace sets none. 0 turns asking off for the task. Action create only.',
      },
      retries: {
        type: 'integer',
        description:
          'How many times the session retries a round its provider failed on the same connection. Absent means two. Action create only.',
      },
      fallbacks: {
        type: 'array',
        items: {
          type: 'object',
          properties: { providerId: { type: 'string' }, model: { type: 'string' } },
          required: ['providerId', 'model'],
        },
        description:
          'The connections the session tries in order when its own fails. Absent means the other accounts of the registry. Action create only.',
      },
      priority: {
        type: 'integer',
        description: 'The place of the task in the queue, from 0 to 10. The queue starts the higher numbers first. Absent means 5. Action create only.',
      },
      plan: {
        type: 'array',
        items: { type: 'string' },
        description: 'The steps of the plan of the task, in order. Each starts pending. Action create only.',
      },
      steps: {
        type: 'array',
        items: {
          anyOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                text: { type: 'string' },
                state: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              },
              required: ['text'],
            },
          ],
        },
        description:
          'The plan of the task, in order: the step texts, or objects with a text and a state. The list replaces the stored plan. Action plan only.',
      },
      id: {
        type: 'string',
        description: 'The task id, full or the short start that action list prints. Every action but name, create, and list.',
      },
      part: {
        type: 'string',
        enum: ['record', 'entries'],
        description:
          'What read answers: the record (the default), or the transcript of the session of the task. Action read only.',
      },
      question: {
        type: 'string',
        description:
          'The question of the session for the operator: one focused question that a sentence answers, with what the session tried. A last resort for a decision that belongs to the operator. The task waits (blocked) until the operator answers. Action ask only.',
      },
      template: {
        type: 'string',
        description:
          'The id of a task template to copy: its title, its brief, its goal, its checklist, its plan, and its category. An argument of the create overrides the field of the template. Action create only.',
      },
      category: {
        type: 'string',
        description: 'The group of the task, the name of a category. An empty string means none. Action create only.',
      },
      workPath: {
        type: 'string',
        description:
          'The folder the session of the task works in: the path or the name of a known path, or an absolute path. A relative path of the tools joins it, and a run call starts there. Absent means the workspace folder. Action create only.',
      },
      mode: { type: 'string', enum: ['new-session', 'session'], description: 'How the dispatch or the retry binds the session. Actions dispatch and retry.' },
      sessionFileId: { type: 'string', description: 'The chat session file that takes the task. Session mode only.' },
      message: { type: 'string', description: 'The message into the task session. Action send only.' },
      amend: { type: 'boolean', description: 'True to change the open task of this chat. Action name only.' },
      result: { type: 'string', description: 'The completion summary. Action complete only.' },
      reason: { type: 'string', description: 'The reason of a fail or a cancel.' },
      status: { type: 'string', description: 'The status filter. Action list only.' },
      timeoutMs: { type: 'integer', description: 'The wait cap in milliseconds, 1000 to 600000. Action wait only.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

/** Every tasks tool of the app. */
export const TASK_TOOL_DEFINITIONS: readonly WindowToolDefinition[] = [TASK_TOOL_DEFINITION];
