/**
 * The background of the center workspace, shown while no view stays open: the `Workarea` flips the
 * container the workspace shell holds (`#workarea-empty`). The markup lives in the view folder as
 * `template.html` with `${token}` placeholders, and the styles live beside it as `styles.css`;
 * this module mounts both at boot, then `startWorkareaEmptyView` fills the status and wires the
 * drop zone once the settings loaded. The whole background takes a drop: each dropped file opens
 * in the editor view. One file takes the shared editor tab, the way a click of the files tree
 * opens it, and several files take a tab each. The status lists the provider accounts with the
 * pills of the settings cards, which the settings view builds, and the MCP endpoints with their
 * live connection state.
 */

import type { CoreProviderState } from '../../../shared/core-api.js';
import type { McpEndpoint, McpServerState } from '../../../shared/mcp-endpoints.js';
import type { ProviderAccount } from '../../../shared/workspace.js';
import { readBridge } from '../../../shared/bridge.js';
import { requireElement } from '../../dom.js';
import { localizeHTML, translateMessage } from '../../locale/index.js';
import { mountIcons } from '../../icons.js';
import type { McpClientSurface } from '../../mcp-client-adapter.js';
import { ProviderStates } from '../../provider-states.js';
import { log } from '../../logger.js';
import { adoptStyles, loadTemplate } from '../../ui/template.js';

/** The most files one drop opens. Each file loads the editor page in a tab of its own. */
const MAX_DROP_FILES = 8;

/** The tone of one status row. It colors the state dot: `ok` reads a row that works, `warning` a
 * row that waits, `error` a failed row, and `quiet` a row that holds no state. */
export type StatusTone = 'ok' | 'warning' | 'error' | 'quiet';

/** The state text of one MCP endpoint, with its tone and its tooltip. */
export interface ToolStatus {
  readonly tone: StatusTone;
  readonly text: string;
  readonly title: string;
}

/** The services the background reads and drives. */
export interface WorkareaEmptyDeps {
  /** The provider accounts of the registry, in the order of the settings cards. */
  readonly accounts: () => readonly ProviderAccount[];
  /** The pills of one provider account: the state of its breaker, then one per usage window. The
   * settings view builds them, so the cards and the background read the same. */
  readonly providerPills: (account: ProviderAccount) => readonly HTMLElement[];
  /** The configured MCP endpoints, disabled ones included. */
  readonly mcpEndpoints: () => readonly McpEndpoint[];
  /** The MCP client surface: the live server states and their change subscription. */
  readonly mcpClients: McpClientSurface;
  /** Opens one file in the editor view. Answers false when the file did not open. */
  readonly openFile: (path: string, separateTab: boolean) => Promise<boolean>;
}

/** The handle of the started background. */
export interface WorkareaEmpty {
  /** Reads the accounts, the endpoints, and their states again, and refills the two lists. */
  render(): void;
}

/** The tone of one provider account: the dot reads why the task queue waits on the account when
 * it waits. An account the core reported nothing about reads quiet. */
export function providerTone(state: CoreProviderState | null): StatusTone {
  if (!state) {
    return 'quiet';
  }
  if (state.hold === 'tripped') {
    return 'error';
  }
  return state.hold === 'allowance' ? 'warning' : 'ok';
}

/** The status of one MCP endpoint: its live connection state, or its mode while no connection
 * reports one. A connected endpoint counts its tools, and a failed one carries its message. */
export function toolStatus(endpoint: McpEndpoint, state: McpServerState | null): ToolStatus {
  const word = (key: string): string => translateMessage('workarea', key);
  if (!state) {
    const text = word(endpoint.mode === 'disabled' ? 'toolDisabled' : 'toolDormant');
    return { tone: 'quiet', text, title: text };
  }
  if (state.state === 'connected') {
    const count = state.toolNames.length;
    const text = count > 0 ? `${word('toolConnected')} · ${translateMessage('workarea', 'toolTools', { count: String(count) })}` : word('toolConnected');
    return { tone: 'ok', text, title: state.toolNames.join(', ') };
  }
  if (state.state === 'connecting') {
    const text = word('toolConnecting');
    return { tone: 'warning', text, title: text };
  }
  if (state.state === 'error') {
    const message = state.error ?? '';
    return { tone: 'error', text: translateMessage('workarea', 'toolError', { message }), title: message };
  }
  const text = word('toolDormant');
  return { tone: 'quiet', text, title: text };
}

/** Reads the last path segment of one file path. */
function baseName(path: string): string {
  return path.split(/[\\/]/).filter((part) => part.length > 0).at(-1) ?? path;
}

/** Reads the transport of one endpoint for the tooltip of its row. */
function transportText(endpoint: McpEndpoint): string {
  return endpoint.transport.kind === 'http' ? endpoint.transport.url : `stdio: ${endpoint.transport.command}`;
}

/** Builds one status row: the state dot, the name, and an empty holder for the pills or the state text. */
function statusRow(tone: StatusTone, name: string, title: string): {
  readonly row: HTMLLIElement;
  readonly detail: HTMLElement;
} {
  const row = document.createElement('li');
  row.className = 'workarea-status-row';
  row.dataset.tone = tone;
  const dot = document.createElement('span');
  dot.className = 'workarea-status-dot';
  const label = document.createElement('span');
  label.className = 'workarea-status-name';
  label.textContent = name;
  label.title = title;
  const detail = document.createElement('span');
  detail.className = 'workarea-status-detail';
  row.append(dot, label, detail);
  return { row, detail };
}

/** Reads the absolute paths of the files one drop carries. A drag of text or of a link carries none. */
function droppedPaths(transfer: DataTransfer | null): readonly string[] {
  const files = transfer?.files;
  if (!files) {
    return [];
  }
  const bridge = readBridge();
  return Array.from(files)
    .map((file) => bridge?.app.pathForFile(file) ?? '')
    .filter((path) => path.length > 0);
}

/**
 * Mounts the background into the empty container of the workspace shell.
 *
 * @throws Error when an asset fails to load.
 */
export async function mountWorkareaEmptyView(): Promise<void> {
  const container = requireElement<HTMLElement>('#workarea-empty');
  const [template] = await Promise.all([
    loadTemplate('views/workarea-empty/template.html'),
    adoptStyles('views/workarea-empty/styles.css'),
  ]);
  localizeHTML(template.content);
  mountIcons(template.content);
  container.append(template.content);
}

/**
 * Fills the status of the mounted background and wires its drop zone. The provider rows follow
 * every change of the provider health, and the tool rows follow every change of the connections.
 *
 * @param deps The services the background reads and drives.
 * @returns The handle that refills the lists after a change of the registry or of the endpoints.
 * @throws Error when the background did not mount.
 */
export function startWorkareaEmptyView(deps: WorkareaEmptyDeps): WorkareaEmpty {
  const container = requireElement<HTMLElement>('#workarea-empty');
  const root = requireElement<HTMLElement>('#workarea-empty .workarea-empty');
  const providerList = root.querySelector<HTMLElement>('[data-status-list="providers"]');
  const toolList = root.querySelector<HTMLElement>('[data-status-list="tools"]');
  const note = root.querySelector<HTMLElement>('.workarea-drop-note');
  if (!providerList || !toolList || !note) {
    throw new Error('The workarea-empty template holds an incomplete status block.');
  }
  const providerStates = new ProviderStates();
  /** Refills one list, or states in one line that it holds no row. */
  const fill = (list: HTMLElement, rows: readonly HTMLElement[], noneKey: string): void => {
    if (rows.length === 0) {
      const none = document.createElement('li');
      none.className = 'workarea-status-none';
      none.textContent = translateMessage('workarea', noneKey);
      list.replaceChildren(none);
      return;
    }
    list.replaceChildren(...rows);
  };
  const render = (): void => {
    const states = new Map(deps.mcpClients.listServers().map((state) => [state.id, state]));
    fill(
      providerList,
      deps.accounts().map((account) => {
        const row = statusRow(providerTone(providerStates.get(account.id)), account.label, account.baseUrl);
        row.detail.append(...deps.providerPills(account));
        return row.row;
      }),
      'noProviders',
    );
    fill(
      toolList,
      deps.mcpEndpoints().map((endpoint) => {
        const status = toolStatus(endpoint, states.get(endpoint.id) ?? null);
        const row = statusRow(status.tone, endpoint.label, transportText(endpoint));
        row.detail.textContent = status.text;
        row.detail.title = status.title;
        return row.row;
      }),
      'noTools',
    );
  };
  providerStates.subscribe(render);
  deps.mcpClients.subscribe(render);
  void providerStates
    .load()
    .then(render)
    .catch((error: unknown) => {
      log.workareaEmpty.warning(`the provider state could not be read: ${error instanceof Error ? error.message : String(error)}`);
    });
  render();

  // The whole background takes the drop. The dragenter and the dragleave of a child of the
  // container fire too, so the leave counts the drag as out when it heads for an element outside.
  container.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    root.classList.add('dragging');
  });
  container.addEventListener('dragleave', (event) => {
    if (!container.contains(event.relatedTarget as Node | null)) {
      root.classList.remove('dragging');
    }
  });
  container.addEventListener('drop', (event) => {
    // The default of a dropped file loads it into the window, so the drop never reaches it.
    event.preventDefault();
    root.classList.remove('dragging');
    void openDropped(deps, note, droppedPaths(event.dataTransfer), event.ctrlKey);
  });
  return { render };
}

/** Opens the files of one drop in the editor view, and notes the files that did not open. The note
 * shows while the background stays in view, so it shows when no file opened. */
async function openDropped(
  deps: WorkareaEmptyDeps,
  note: HTMLElement,
  paths: readonly string[],
  ctrlKey: boolean,
): Promise<void> {
  note.hidden = true;
  if (paths.length === 0) {
    return;
  }
  const taken = paths.slice(0, MAX_DROP_FILES);
  const separateTab = ctrlKey || taken.length > 1;
  const missed: string[] = [];
  for (const path of taken) {
    try {
      if (!(await deps.openFile(path, separateTab))) {
        missed.push(path);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.workareaEmpty.warning('the dropped file "%s" could not be opened: %s', path, message);
      missed.push(path);
    }
  }
  const left = missed.length + (paths.length - taken.length);
  if (left === 0) {
    return;
  }
  if (missed.length === 1 && left === 1) {
    note.textContent = translateMessage('workarea', 'dropNotOpenedOne', { name: baseName(missed[0] ?? '') });
  } else {
    note.textContent = translateMessage('workarea', 'dropNotOpenedMany', { count: String(left) });
  }
  if (paths.length > MAX_DROP_FILES) {
    note.textContent += ` ${translateMessage('workarea', 'dropCap', { max: String(MAX_DROP_FILES) })}`;
  }
  note.hidden = false;
}
