/**
 * The tools of the chat agent, built by the worker core. The registry joins the built-in `read`
 * tool with the file tools and the task tool, with the window tools the MCP host serves and the
 * command tools the host leaves out, and with the native tools of the connected MCP endpoints,
 * named `<sanitized-label>.<tool>`.
 * Every window tool runs in the main process with the `agent` principal, so the same permission
 * cards and rules govern it: the engine calls main for them, the way the phone calls the worker.
 */

import type { ChatImage, ToolDefinition } from '../providers/provider.js';
import type { PermissionRule, PrincipalKind, PermissionTarget } from '../shared/permissions.js';
import { agentToolRule, CHAT_AGENT_SOURCE } from '../shared/permissions.js';
import type { PathRule } from '../shared/permissions.js';
import type { McpCallResult, McpNativeTool } from '../shared/mcp-endpoints.js';
import { COMMAND_TOOL_DEFINITIONS } from '../shared/command-tool.js';
import { WINDOW_TOOL_DEFINITIONS, type McpToolResult } from '../shared/window-tools.js';
import { harnessFolderListing, KNOWN_PATHS_URI, knownPathsDocument, readHarnessDoc } from '../shared/harness-docs.js';
import { readTextFile } from './node-file-system.js';
import {
  checkRead,
  createFileTools,
  inWorkspace,
  resolveWorkspacePath,
  runFileGrep,
  runFileLines,
  runFileRead,
  runFileWindow,
  runFolder,
  type AgentToolDepsCheck,
  type FileToolDeps,
} from './file-tools.js';
import { createTasksTool, type TaskToolDeps } from './task-tools.js';
import type { PatchStore } from './patch-store.js';

/** The permission check the tools need. The permission gate of the worker core implements it. */
export interface PermissionCheck {
  check(
    principal: PrincipalKind,
    action: string,
    target: PermissionTarget,
    detail: string,
    source?: string | null,
    preauthorized?: boolean,
  ): Promise<void>;
}

export { CHAT_AGENT_SOURCE };

/** True when a deny rule governs the tool, so the agent list hides it. */
function toolDenied(name: string, rules: readonly PermissionRule[]): boolean {
  return agentToolRule(name, rules)?.effect === 'deny';
}

/** One tool result: the text the model reads and the images a vision model sees. */
export interface AgentToolOutput {
  readonly text: string;
  readonly images?: readonly ChatImage[];
}

/** One tool the chat agent may call. */
export interface AgentTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<AgentToolOutput>;
}

/** The MCP client surface the tools need: the resource reads and the native tools. The connections
 * live in the main process, so the engine answers these calls from there. */
export interface AgentMcpSurface {
  /** Reads one resource of the server that lists it. */
  readResource(uri: string): Promise<string>;
  /** Reads the cached native tool descriptors of the connected endpoints. */
  nativeTools(): readonly McpNativeTool[];
  /** Runs one native tool. */
  runNativeTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
}

/** The storage sharing surface the read tool needs. */
export interface AgentStorageShares {
  /** Reads one record of one shared storage. Null when the record is empty. */
  readKey(storageId: string, key: string): Promise<string | null>;
}

/** The dependencies the built-in tools need. */
export interface AgentToolDeps {
  readonly gate: PermissionCheck;
  readonly mcpClients: AgentMcpSurface;
  /** Runs one window or command tool in the main process as the agent principal. The source names
   * the chat whose turn sent the call, so the permission card lands in that chat's tab. */
  readonly runWindowTool: (name: string, args: Record<string, unknown>, source: string) => Promise<McpToolResult>;
  /** The absolute path of the workspace directory: the root of the workspace-relative known paths,
   * and the folder the config guard reads. */
  readonly workspacePath: string;
  /** The absolute path of the working folder of the chat: a relative path joins it, and a `run`
   * call starts there. The work path of the task the chat runs, else the workspace directory. */
  readonly workPath: string;
  /** The storage sharing of the workspace. `read` serves the storages shared read-only. */
  readonly storageShares: AgentStorageShares;
  /** Reads the permission rules, so the tool rules decide the ask, allow, and disable states. */
  readonly toolRules: () => readonly PermissionRule[];
  /** The source the permission checks of this tool set attribute their requests to, scoped to the
   * chat whose turn runs them, so the approval card lands in that chat's tab. */
  readonly source: string;
  /** The numeric id of the chat whose turn builds the tools, for the file tools. */
  readonly chatId: number;
  /** The session file id of that chat, the patch identity that survives restores. */
  readonly sessionFileId: string | null;
  /** The patch store that holds every write proposal of the agent. */
  readonly patchStore: PatchStore;
  /** Reads the known paths of the workspace, which grant or refuse agent access per path. */
  readonly pathRules: () => readonly PathRule[];
  /** The deps of the tasks tool, when the workspace wires the task store. Without it the tool stays out. */
  readonly tasks?: TaskToolDeps;
}

async function readWorkspaceFile(path: string): Promise<string> {
  const text = await readTextFile(path);
  if (typeof text !== 'string') {
    throw new Error(`The file ${path} could not be read.`);
  }
  return text;
}

/** Reads one file URI. The path resolves and passes the read gate of the path actions, so the known
 * paths and the config guard decide it the same way. An allow rule on the read tool preauthorizes
 * the pipeline check, so it prompts no more, but a deny rule still blocks the file. */
async function readFileUri(uri: string, deps: AgentToolDeps, preauthorized: boolean): Promise<string> {
  let decoded: string;
  try {
    // A file URI writes a Windows drive after a slash, which the path of the host does not.
    decoded = decodeURIComponent(new URL(uri).pathname).replace(/^\/(?=[A-Za-z]:\/)/, '');
  } catch {
    throw new Error(`The URI ${uri} is not a valid file URI.`);
  }
  const path = await resolveWorkspacePath(decoded, deps.workPath);
  // The allow rule of the read tool covers the files of the workspace only. Outside the workspace
  // a known path reads free, and any other path asks one card.
  const inside = await inWorkspace(deps, path);
  const gate: AgentToolDepsCheck = {
    check: (principal, action, target, detail, source) =>
      deps.gate.check(principal, action, target, detail, source, preauthorized && inside),
  };
  await checkRead(
    { check: gate, workspacePath: deps.workspacePath, pathRules: deps.pathRules, source: deps.source },
    path,
    `file ${path}`,
  );
  return readWorkspaceFile(path);
}

/** Reads one storage URI. The storage sharing settings carry the grant, so no request card shows. */
async function readStorageUri(uri: string, deps: AgentToolDeps): Promise<string> {
  const rest = uri.slice('storage://'.length);
  const separator = rest.indexOf('/');
  if (separator <= 0) {
    throw new Error('A storage URI needs the form storage://<storageId>/<key>.');
  }
  const storageId = rest.slice(0, separator);
  const key = rest.slice(separator + 1);
  const value = await deps.storageShares.readKey(storageId, key);
  return value ?? `(the record "${key}" is empty)`;
}

/** The actions of the `read` tool that read a path. The read action also reads a URI. */
type PathAction = 'read' | 'lines' | 'window' | 'folder' | 'grep';

const PATH_ACTIONS: readonly PathAction[] = ['read', 'lines', 'window', 'folder', 'grep'];

/** The parameters each path action needs beside `action`. The same list builds the conditionals
 * of the schema and guards the dispatch. */
const PATH_REQUIRED: Readonly<Record<PathAction, readonly string[]>> = {
  read: [],
  lines: ['path', 'startLine', 'endLine'],
  window: ['path'],
  folder: ['path'],
  grep: ['path', 'pattern'],
};

/** Checks that a value is one path action of the `read` tool. */
function isPathAction(value: string): value is PathAction {
  return PATH_ACTIONS.some((action) => action === value);
}

/** True when one argument of a call is present: the call carries it, and it is neither undefined
 * nor an empty string. Its type is checked where the action reads it. */
function present(args: Record<string, unknown>, name: string): boolean {
  return Object.hasOwn(args, name) && typeof args[name] !== 'undefined' && args[name] !== '';
}

/** The file tool dependencies of one agent tool set: the patch store, the identity of the chat,
 * and the gates. */
function fileDepsOf(deps: AgentToolDeps): FileToolDeps {
  return {
    check: deps.gate,
    workspacePath: deps.workspacePath,
    workPath: deps.workPath,
    chatId: deps.chatId,
    sessionFileId: deps.sessionFileId,
    source: deps.source,
    store: deps.patchStore,
    pathRules: deps.pathRules,
  };
}

/** Reads one URI: the scheme names the provider that serves it. */
async function readUri(uri: string, deps: AgentToolDeps): Promise<string> {
  if (uri.length === 0) {
    throw new Error('The read tool needs a uri string.');
  }
  if (uri.startsWith('harness:')) {
    // The known-paths document renders from the live rules, so it answers with the registered
    // state of the moment instead of a shipped file.
    if (uri === KNOWN_PATHS_URI) {
      return knownPathsDocument(deps.pathRules());
    }
    const folder = harnessFolderListing(uri);
    if (folder) {
      return folder;
    }
    return readHarnessDoc(uri);
  }
  if (uri.startsWith('file:')) {
    const preauthorized = agentToolRule('read', deps.toolRules())?.effect === 'allow';
    return readFileUri(uri, deps, preauthorized);
  }
  if (uri.startsWith('storage:')) {
    return readStorageUri(uri, deps);
  }
  return deps.mcpClients.readResource(uri);
}

/**
 * Builds the `read` tool: every read of the chat agent. The path actions read files and folders
 * through the read gate and the virtual view of the chat, and the read action also serves a URI.
 * The descriptor follows the action tools of the Obsidian MCP plugin: a purpose line, one bullet
 * per action, and the parameters each action needs as schema conditionals and as a dispatch guard.
 * Exported for the specs.
 */
export function createReadTool(deps: AgentToolDeps): AgentTool {
  return {
    name: 'read',
    description:
      'Reads files and URIs. Every action is a read.\n\n' +
      '## Actions\n' +
      '- `read` returns one file whole, or one URI. A long file comes by pages: a page holds at most 50000 characters and ends with the cursor of the next one.\n' +
      '- `lines` returns an exact line range of one file, each line with its number.\n' +
      '- `window` returns a range of lines around a line number or around the first match of a `searchText`. A `searchText` that sits nowhere starts the window at the first line, and the answer says so.\n' +
      '- `folder` lists the entries of one folder, one level. A glob `pattern` lists the files of the whole subtree that match it.\n' +
      '- `grep` scans a regular expression over one file or a folder subtree.\n\n' +
      'A relative path joins the working folder of the chat and an absolute path reads as given. Every read of a path answers from the file with the pending patches of this chat applied, so a write reads back as if it landed, and a file the chat proposes to delete reads as absent. A file that holds no line answers `lines` and `window` with that fact alone. Every read without a known path asks one card, a known path can grant or refuse it, and the workspace config files (the marker, the settings file, the remote certificate folder) refuse until a known path rule opens them.\n\n' +
      'The URIs: harness:///nodewavenui/overview.md starts the app documentation, harness:///nodewavenui/known-paths.md lists the registered path rules, a harness folder URI with its trailing slash lists its documents and subfolders, file:// reads one file under the known paths rules, storage://<storageId>/<key> reads a storage the user shared read-only, and any other scheme goes to the MCP server that lists the resource. See harness:///nodewavenui/read-uris.md.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...PATH_ACTIONS],
          default: 'read',
          description: 'The read to run.',
        },
        path: {
          type: 'string',
          description:
            'The path, absolute or workspace-relative. A file for read, lines, and window, a file or a folder for grep, and a folder for folder.',
        },
        uri: {
          type: 'string',
          description:
            'The URI to read, for example harness:///nodewavenui/overview.md or file:///home/user/note.md. Action read only, in place of a path.',
        },
        cursor: {
          type: 'string',
          description:
            'The cursor of the next page, copied from the answer before it. The same call carries it: the same action, path, pattern, and range.',
        },
        startLine: { type: 'integer', description: 'The first line of the range, 1-based, inclusive. Action lines only.' },
        endLine: {
          type: 'integer',
          description: 'The last line of the range, 1-based, inclusive. A value past the end of the file clamps to the last line. Action lines only.',
        },
        lineNumber: {
          type: 'integer',
          description:
            'The line the window centers on, 1-based. Without it the window centers on the first match of searchText, or on line 1. A line past the last line of the file refuses. Action window only.',
        },
        searchText: {
          type: 'string',
          description: 'The text whose first match centers the window. Action window only.',
        },
        windowSize: {
          type: 'integer',
          default: 20,
          description: 'The span of the window in lines, centered on its line and clamped to the file. Action window only.',
        },
        pattern: {
          type: 'string',
          description:
            'Action folder: a glob that lists the files of the whole subtree. `*` matches inside one name, `**` across folders, `?` one character, and a glob without a slash matches the file name at any depth. Action grep: the regular expression to scan for.',
        },
        maxResults: {
          type: 'integer',
          default: 200,
          description: 'The cap of grep matches. The reply notes a truncated scan.',
        },
      },
      additionalProperties: false,
      // The parameters each action needs, as JSON Schema conditionals. The action is optional and
      // reads as `read` when the call omits it, so each conditional names it.
      allOf: [
        ...PATH_ACTIONS.filter((action) => PATH_REQUIRED[action].length > 0).map((action) => ({
          if: { properties: { action: { const: action } }, required: ['action'] },
          then: { required: [...PATH_REQUIRED[action]] },
        })),
        {
          if: { properties: { action: { const: 'read' } }, required: ['action'] },
          then: { anyOf: [{ required: ['path'] }, { required: ['uri'] }] },
        },
      ],
    },
    run: async (args): Promise<AgentToolOutput> => {
      const action = typeof args.action === 'string' && args.action.length > 0 ? args.action : 'read';
      if (!isPathAction(action)) {
        throw new Error(`Unknown action "${action}" for read. Available: ${PATH_ACTIONS.join(', ')}.`);
      }
      const missing = PATH_REQUIRED[action].filter((name) => !present(args, name));
      if (missing.length > 0) {
        throw new Error(`Action "read.${action}" requires: ${missing.join(', ')}.`);
      }
      // A URI serves the read action in place of a path, the way the tool read before its actions.
      const uri = args.uri;
      if (action === 'read' && typeof uri === 'string' && uri.length > 0) {
        return { text: await readUri(uri, deps) };
      }
      if (!present(args, 'path')) {
        throw new Error('Action "read.read" requires one of: path, uri.');
      }
      const rawPath = args['path'];
      if (typeof rawPath !== 'string' || rawPath.length === 0) {
        throw new Error(`Action "read.${action}" needs a path string.`);
      }
      const path = await resolveWorkspacePath(rawPath, deps.workPath);
      const fileDeps = fileDepsOf(deps);
      if (action === 'lines') {
        return { text: await runFileLines(fileDeps, path, args) };
      }
      if (action === 'window') {
        return { text: await runFileWindow(fileDeps, path, args) };
      }
      if (action === 'folder') {
        return { text: await runFolder(fileDeps, path, args) };
      }
      if (action === 'grep') {
        const pattern = args['pattern'];
        if (typeof pattern !== 'string' || pattern.length === 0) {
          throw new Error('Action "read.grep" needs a pattern string.');
        }
        return { text: await runFileGrep(fileDeps, path, pattern, args) };
      }
      return { text: await runFileRead(fileDeps, path, args) };
    },
  };
}

/** Builds one window or command tool of the chat agent: the shared definition wrapped over the
 * call into the main process. The main process runs it as the agent principal and attributes its
 * permission check to the source. A tool with a default cwd sends it when the call names none. */
function createWindowTool(
  definition: {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
  },
  source: string,
  run: AgentToolDeps['runWindowTool'],
  defaultCwd?: string,
): AgentTool {
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    run: async (args) => {
      const callArgs = defaultCwd && typeof args['cwd'] !== 'string' ? { ...args, cwd: defaultCwd } : args;
      const result = await run(definition.name, callArgs, source);
      if (!result || typeof result !== 'object') {
        throw new Error(`The tool "${definition.name}" returned no result.`);
      }
      if (result.isError) {
        const text = result.content.find((block) => block.type === 'text')?.text ?? 'The tool failed.';
        throw new Error(text);
      }
      return windowToolOutput(result);
    },
  };
}

/** Renders one window tool result as the output the chat agent reads: the text blocks and the image blocks. */
function windowToolOutput(result: McpToolResult): AgentToolOutput {
  const parts: string[] = [];
  const images: ChatImage[] = [];
  for (const block of result.content) {
    if (block.type === 'text') {
      parts.push(block.text);
    } else {
      images.push({ data: block.data, mimeType: block.mimeType });
    }
  }
  return { text: parts.join('\n'), ...(images.length > 0 ? { images } : {}) };
}

/**
 * Builds the tool list of the chat agent: the built-in `read` tool, the window tools of the
 * main process, and the native tools of the connected endpoints. A deny rule on a tool keeps
 * it out of the list, so the provider never sees it.
 *
 * @param deps The permission gate, the MCP client manager, and the workspace storage facts.
 * @returns The tools, in build order, without the disabled ones.
 */
export function buildAgentTools(deps: AgentToolDeps): readonly AgentTool[] {
  return availableAgentTools(deps).filter((tool) => !toolDenied(tool.name, deps.toolRules()));
}

/** The full tool list of the chat agent, disabled tools included, for the settings matrix. */
export function availableAgentTools(deps: AgentToolDeps): readonly AgentTool[] {
  const tools: AgentTool[] = [createReadTool(deps)];
  // The file tools run in the worker core: every action proposes a patch the user reviews, over
  // its fs, and the tasks are the naming surface.
  tools.push(...createFileTools(fileDepsOf(deps)));
  // The task records join the list only when the engine wired the store and the session callbacks.
  if (deps.tasks) {
    tools.push(createTasksTool(deps.tasks));
  }
  // The chat agent carries the same window tools the MCP host serves, and the command tools the
  // host leaves out, acting as the agent principal.
  for (const definition of [...WINDOW_TOOL_DEFINITIONS, ...COMMAND_TOOL_DEFINITIONS]) {
    // A run call that names no cwd starts in the working folder of the chat.
    const defaultCwd = definition.name === 'run' ? deps.workPath : undefined;
    tools.push(createWindowTool(definition, deps.source, deps.runWindowTool, defaultCwd));
  }
  for (const native of deps.mcpClients.nativeTools()) {
    tools.push({
      name: native.name,
      description: native.description,
      inputSchema: native.inputSchema,
      run: async (args) => {
        // The tool rule decides: allow runs direct, anything else asks through the gate.
        if (agentToolRule(native.name, deps.toolRules())?.effect !== 'allow') {
          await deps.gate.check(
            'agent',
            native.name,
            { kind: 'tool', name: native.name },
            `native MCP tool ${native.name}`,
            deps.source,
          );
        }
        const result = await deps.mcpClients.runNativeTool(native.name, args);
        return {
          text: result.isError ? `The tool reported an error: ${result.text}` : result.text,
          ...(result.images.length > 0 ? { images: result.images } : {}),
        };
      },
    });
  }
  return tools;
}

/** Reads one agent tool as the wire definition the provider sends. */
export function agentToolDefinition(tool: AgentTool): ToolDefinition {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}
