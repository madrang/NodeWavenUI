/**
 * The phone page of the remote control. It pairs with the token from the URL fragment or a
 * manual entry, keeps the bearer in the local storage, and answers the permission asks, the patch
 * proposals, and the task records through the API of the worker core. The event stream rides a
 * fetch stream with the authorization header, so no credential lands in a URL. The replies and
 * the patch diffs render through the shared text stack of the app, and the chats render their
 * cards through the shared chat card stack of the app, so the phone shows the reasoning and the
 * tool calls like the workspace chat.
 * The rail (`./rail.ts`) slides in from the left over the page from the section icons of the top
 * bar. A tap on one of its rows opens the tab of the subject: the approval card, the patch review,
 * the task record, the job, or the file. The tabs sit at the left of the strip under the top bar,
 * the chats tab stays pinned at the right, and both bars leave while a tab scrolls down.
 * The page shows the theme the workspace picked: the state names it, the `theme` event of the stream
 * changes it, and each theme joins the page as its own style sheet.
 * A chat that sent nothing carries a setup card: the provider, the model, and the system prompt
 * sources of its first message, one selector per selected source, and the card of the task it waits
 * for. The tab of a draft task opens a chat for it.
 */

import { JsonViewerElement } from '../json-viewer-element.js';
import {
  appendAnswer,
  appendReasoning,
  appendToolCalls,
  buildImageStrip,
  buildTaskAskCard,
  buildToolPair,
  buildToolReplyCard,
  type EntrySlot,
  groupChatEntries,
  type MessageGroup,
  replyBubbleClass,
  type ToolPairChips,
} from '../chat-cards/render.js';
import type { CoreChatEntry } from '../../shared/core-api.js';
import { formatContextWindow, formatUsageLine } from '../../shared/workspace.js';
import type { JobSchedule } from '../../shared/jobs.js';
import {
  chatIdOfAgentSource,
  isChatAgentSource,
  type PrincipalKind,
} from '../../shared/permissions.js';
import {
  defaultSystemPromptIds,
  NONE_SYSTEM_PROMPT_SETUP_ID,
  resolvePromptSelectors,
  withPromptSelectorChange,
} from '../../shared/system-prompts.js';
import { languageOfPath } from '../text/highlight.js';
import { createIcon, mountIcons, type IconName } from '../icons.js';
import { appendCodeRuns, buildDiff, renderMarkdown } from '../text/render.js';
import { describeChange } from '../text/diff.js';
import { PermissionRequestElement, type PermissionResolveDetail } from '../permission-request-element.js';
import type { PickListItem } from '../pick-list/pick-list.js';
import { PhoneRail, type RailFileRoot, type RailSubject, scheduleLabel, taskBlockerNames } from './rail.js';
import { ChatMirror, type MirrorChange, type MirrorChat } from './chat-mirror.js';
import {
  buildStatusChoice,
  buildTaskCreateForm,
  buildTaskEditForm,
  type TaskDraft,
  taskDraftOf,
} from './task-edit.js';

interface PendingAsk {
  readonly id: number;
  readonly principal: PrincipalKind;
  readonly action: string;
  readonly target: string;
  readonly command: string | null;
  readonly detail: string;
  readonly createdAt: number;
  readonly source: string | null;
}

interface PatchItem {
  readonly id: number;
  readonly path: string;
  readonly patch: string;
  /** The change of the patch. A missing value is an edit of the content. */
  readonly change?: string;
  /** The destination of a move, or the source of a copy. */
  readonly target?: string | null;
  readonly state: string;
  readonly comment: string | null;
  readonly createdAt: string;
  readonly resolvedAt?: string | null;
  /** The patch-group task the patch belongs to, or null when the agent named no task. */
  readonly taskId?: number | null;
}

interface TaskItem {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly description: string;
  readonly goal: string;
  readonly result: string | null;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  readonly turns?: number;
  readonly plan?: readonly { text: string; state: string }[];
  readonly goals: readonly { text: string; met: boolean }[];
  readonly question?: string | null;
  /** The note of an ended task: the reason it ended. */
  readonly note?: string | null;
  /** The chat session that ran the task, so a retry can name it. */
  readonly sessionFileId?: string | null;
  readonly createdAt: string;
  readonly dispatchedAt?: string;
  readonly settledAt?: string | null;
  /** `user` or `agent`. An agent task names its parent while it has one. */
  readonly origin?: string;
  readonly parentTaskId?: string | null;
  /** The tasks the record waits for before it may run. */
  readonly blockedBy?: readonly string[];
  /** The caps of the record. A null cap never binds. The ask limit takes the default of the workspace. */
  readonly maxTokens: number | null;
  readonly maxTurns: number | null;
  readonly timeoutMs: number | null;
  readonly maxAsks: number | null;
  /** The place of the record in the queue, from zero to the maximum. */
  readonly priority: number;
  /** The group of the record. An empty string means none. */
  readonly category: string;
  /** The absolute folder the session of the task works in. Null means the workspace directory. */
  readonly workPath: string | null;
}

/** One scheduled job, as the server lists it. The runs are the latest fires, the oldest first. */
interface JobItem {
  readonly id: string;
  readonly title: string;
  readonly enabled: boolean;
  readonly schedule: JobSchedule;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastError: string | null;
  readonly runCount?: number;
  readonly runs: readonly { readonly scheduledAt: string; readonly state: string; readonly taskId: string | null }[];
  readonly createdAt: string;
}

/** One chat session of the phone page: the mirror of the page holds every session, and the `chat`
 * events of the stream keep them current (`./chat-mirror.ts`). */
type ChatSessionDto = MirrorChat;

/** One system prompt source of the menu, as the server lists it. */
interface PromptSourceDto {
  readonly id: string;
  readonly label: string;
}

/** One provider account of the connection menu, as the server lists it. No key rides along. */
interface ConnectionAccountDto {
  readonly id: string;
  readonly label: string;
  readonly models: { readonly id: string; readonly label: string; readonly contextWindow?: number }[];
}

/** The connection menu of the workspace: the accounts a first message picks from, and the defaults. */
interface ConnectionMenuDto {
  readonly accounts: readonly ConnectionAccountDto[];
  readonly defaultProviderId: string | null;
  readonly defaultModel: string | null;
}

/** One state snapshot of the server: the answer of `/api/state` and the first frame of the stream. */
interface StateSnapshot {
  readonly permission?: unknown;
  readonly patches?: unknown;
  readonly tasks?: unknown;
  readonly jobs?: unknown;
  readonly name?: unknown;
  readonly prompts?: unknown;
  /** The theme id of the workspace, resolved by the server against the theme files of the app. */
  readonly theme?: unknown;
}

const STORAGE_KEY = 'nodewavenui-remote-token';

/** The option value of the session drop-down that opens a fresh session. No session id reads so. */
const NEW_SESSION = 'new';

/** The connection menu while the server listed none, or answered another shape. */
const EMPTY_CONNECTION_MENU: ConnectionMenuDto = { accounts: [], defaultProviderId: null, defaultModel: null };

/** The system prompt sources of the menu, in menu order. The state snapshot carries them. */
let promptSources: readonly PromptSourceDto[] = [];

/** The connection menu of the workspace. The chats tab reads it with the session list. */
let connectionMenu: ConnectionMenuDto = EMPTY_CONNECTION_MENU;

/** The system prompt source ids the selectors of one chat hold before its first message, in
 * concatenation order, keyed by session id. */
const heldPromptPicks = new Map<string, readonly string[]>();

/** The provider and the model the setup of one chat holds before its first message, keyed by session id. */
const heldConnectionPicks = new Map<string, { providerId: string; model: string }>();

const workspaceName = document.querySelector<HTMLElement>('#workspace-name');
const remoteSettingsButton = document.querySelector<HTMLButtonElement>('#remote-settings-button');
const loginView = document.querySelector<HTMLElement>('#login');
const remoteView = document.querySelector<HTMLElement>('#remote');
const loginForm = document.querySelector<HTMLFormElement>('#login-form');
const loginToken = document.querySelector<HTMLInputElement>('#login-token');
const loginPassword = document.querySelector<HTMLInputElement>('#login-password');
const loginStatus = document.querySelector<HTMLElement>('#login-status');
const remoteError = document.querySelector<HTMLElement>('#remote-error');

/** The timer that closes the error line of the remote view. The next error starts it over. */
let remoteErrorTimer: ReturnType<typeof setTimeout> | null = null;

/** How long the error line of the remote view stays. */
const REMOTE_ERROR_MS = 6000;

let bearer = '';
let streamAbort: AbortController | null = null;
/** The open chat, a session of the chat mirror. The mirror applies the changes the engine pushes
 * onto the same object, so the open chat reads its changes. */
let activeChat: ChatSessionDto | null = null;
/** The entry indexes of the reasoning disclosures the user opened in the active chat, so they stay
 * open across the re-renders of the chat. */
const openReasoning = new Set<string>();
/** True while the bound prompt of the active chat stands open, so it stays open across its re-renders. */
let promptOpen = false;
/** The id of the chat the open disclosures belong to. Another chat renders with every one closed. */
let disclosedChatId: string | null = null;
const state = {
  permission: { pending: [] as PendingAsk[], rules: [] as unknown[] },
  patches: { patches: [] as PatchItem[], tasks: [] as { id: number; title: string; closedAt: string | null }[] },
  tasks: { records: [] as TaskItem[] },
  jobs: { jobs: [] as JobItem[] },
};

/** Runs one API call with the bearer. Throws with the answer text on a failure. */
async function api(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(path, {
    ...init,
    headers: { authorization: `Bearer ${bearer}`, ...(init?.body ? { 'content-type': 'application/json' } : {}) },
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return response.json();
}

/** Lists the rows the work folder fields of the task forms offer: the known paths among the file
 * roots of the page. A pick writes the name of the rule of a row, or its path without a name, the
 * way the core resolves the folder. A denied path stays out, because no task works there. */
async function listWorkFolders(): Promise<readonly PickListItem[]> {
  const answer = (await api('/api/files/roots')) as { roots?: readonly RailFileRoot[] | null };
  const items: PickListItem[] = [];
  for (const root of answer.roots ?? []) {
    if (!root.id.startsWith('known:') || root.mode === 'deny') {
      continue;
    }
    const value = root.ruleName || root.path;
    items.push({ value, label: root.name, detail: root.path });
  }
  return items;
}

/** The rail drawer of the page. Its rows open the tabs of the page, and its tree lists the workspace
 * folder over the file routes of the server. */
const rail = new PhoneRail({
  asks: () => state.permission.pending,
  patches: () => state.patches.patches,
  patchTasks: () => state.patches.tasks,
  tasks: () => state.tasks.records,
  jobs: () => state.jobs.jobs,
  listRoots: async () => {
    const answer = (await api('/api/files/roots')) as { roots: readonly RailFileRoot[] | null };
    return answer.roots;
  },
  listFolder: async (path, root = 'workspace') => {
    const answer = (await api(`/api/files/list?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`)) as {
      entries: readonly { name: string; directory: boolean }[] | null;
    };
    return answer.entries;
  },
  openTab: (subject) => {
    openTab(subject);
  },
  onOpen: () => {
    setTopHidden(false);
  },
});
// The static icons of the page mount here: every button that names its icon gets its glyph.
mountIcons(document);
rail.start();

/** The chat mirror of the page. Every chat state lives in the worker core: the mirror reads the
 * list at the entry of the page and on the return of the stream, and the `chat` events of the stream
 * apply the changes of the engine after. */
const chatMirror = new ChatMirror(() => api('/api/chat/sessions'), showError);
chatMirror.subscribe(onChatChange);

/** Counts the permission asks that wait, on the events icon of the top bar. A waiting ask stays in
 * view while the rail sits closed, like the badge of a chat tab of the workspace page. */
function updateEventsBadge(): void {
  const button = document.querySelector<HTMLButtonElement>('[data-rail-tab="events"]');
  if (!button) {
    return;
  }
  const count = state.permission.pending.length;
  if (count > 0) {
    button.dataset.badge = String(count);
  } else {
    delete button.dataset.badge;
  }
}

/** The local storage key that keeps the theme the server named last, so the page paints in that theme before the state reads. */
const THEME_STORAGE_KEY = 'nodewavenui-remote-theme';

/** The style sheets of the themes the page asked for, keyed by theme id. A sheet joins the page once:
 * the palette of a theme file scopes to its own `data-theme` value, so the sheets coexist. The static
 * link of the page is the sheet of the default theme (`data-theme-sheet` in `index.html`). */
const themeSheets = new Map<string, HTMLLinkElement>();

/** The themes whose sheet sits in the page. */
const loadedThemes = new Set<string>();

/** The theme the server named last. The root keeps its theme while the sheet of that theme is on its way. */
let themeId = '';

const bootSheet = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][data-theme-sheet]');
if (bootSheet?.dataset.themeSheet) {
  themeSheets.set(bootSheet.dataset.themeSheet, bootSheet);
  loadedThemes.add(bootSheet.dataset.themeSheet);
}

/**
 * Applies the theme the server named. The server resolves the id against the theme files of the app,
 * and the `themes/` route serves the file. The root takes the id once the sheet of the theme sits in
 * the page, so a theme change shows no default palette between two themes. The id goes to the local
 * storage, so the next load of the page paints in that theme before the state reads.
 *
 * @param id The theme id.
 */
function applyTheme(id: string): void {
  themeId = id;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, id);
  } catch {
    // A storage that refuses keeps the theme for the life of the page.
  }
  if (loadedThemes.has(id)) {
    document.documentElement.dataset.theme = id;
    return;
  }
  if (themeSheets.has(id)) {
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = `themes/${encodeURIComponent(id)}.css`;
  link.addEventListener('load', () => {
    loadedThemes.add(id);
    if (themeId === id) {
      document.documentElement.dataset.theme = id;
    }
  });
  // A sheet that failed to load leaves the map, so the next state frame of the stream asks for it again.
  link.addEventListener('error', () => {
    themeSheets.delete(id);
  });
  themeSheets.set(id, link);
  document.head.append(link);
}

/** Reads the theme id out of one state snapshot or one `theme` event of the server. The id is a
 * non-empty string, or the payload names none. */
function readTheme(payload: unknown): string | null {
  const theme = payload && typeof payload === 'object' ? (payload as { theme?: unknown }).theme : null;
  return typeof theme === 'string' && theme ? theme : null;
}

/** Reads the theme the server named last. A missing record, or a storage that refuses, keeps the
 * default theme of the page. */
function readStoredTheme(): string {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Applies one state snapshot to the rail and the open tabs. The first frame of the stream also
 * reads the chat list fresh: the stream returned, so the changes of the meantime ride in the read. */
function applyState(next: StateSnapshot, refreshTheChats: boolean): void {
  const theme = readTheme(next);
  if (theme) {
    applyTheme(theme);
  }
  if (next.permission && typeof next.permission === 'object') {
    state.permission = next.permission as typeof state.permission;
  }
  if (next.patches && typeof next.patches === 'object') {
    state.patches = next.patches as typeof state.patches;
  }
  if (next.tasks && typeof next.tasks === 'object') {
    state.tasks = next.tasks as typeof state.tasks;
  }
  if (next.jobs && typeof next.jobs === 'object') {
    state.jobs = next.jobs as typeof state.jobs;
  }
  // An empty name keeps the app name of the page.
  if (typeof next.name === 'string' && next.name && workspaceName) {
    workspaceName.textContent = next.name;
  }
  if (Array.isArray(next.prompts)) {
    promptSources = next.prompts as readonly PromptSourceDto[];
  }
  rail.refresh('permission');
  rail.refresh('patches');
  rail.refresh('tasks');
  rail.refresh('jobs');
  updateEventsBadge();
  renderPermissionBar();
  renderOpenTabs();
  if (refreshTheChats) {
    void refreshChats().catch(showError);
  }
}

/** The milliseconds one reconnect waits, the retry hint the server sends. */
const RECONNECT_MILLISECONDS = 3000;

/** Opens the event stream over a fetch connection and dispatches every event. A dropped
 * connection reconnects until a new call aborts it, so the page heals on its own. */
function openStream(): void {
  streamAbort?.abort();
  streamAbort = new AbortController();
  const controller = streamAbort;
  void (async () => {
    while (!controller.signal.aborted) {
      let ended: 'ended' | 'refused';
      try {
        ended = await runStreamOnce(controller.signal);
      } catch {
        if (controller.signal.aborted) {
          return;
        }
        ended = 'ended';
      }
      if (controller.signal.aborted) {
        return;
      }
      if (ended === 'refused') {
        setConnection('offline');
        showLogin('The event stream refused the connection.');
        return;
      }
      // A stream that ended opens again: the icon warns while the page waits.
      setConnection('reconnecting');
      await new Promise((resolve) => {
        setTimeout(resolve, RECONNECT_MILLISECONDS);
      });
    }
  })();
}

/** Reads one event stream connection until it ends. Answers how it ended. */
async function runStreamOnce(signal: AbortSignal): Promise<'ended' | 'refused'> {
  const response = await fetch('/api/events', { headers: { authorization: `Bearer ${bearer}` }, signal });
  if (!response.ok || !response.body) {
    return 'refused';
  }
  setConnection('online');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return 'ended';
    }
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      dispatchFrame(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf('\n\n');
    }
  }
}

/** Dispatches one server-sent event frame. */
function dispatchFrame(frame: string): void {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event: ')) {
      event = line.slice('event: '.length).trim();
    } else if (line.startsWith('data: ')) {
      dataLines.push(line.slice('data: '.length));
    }
  }
  if (dataLines.length === 0) {
    return;
  }
  const payload: unknown = JSON.parse(dataLines.join('\n'));
  if (event === 'state') {
    applyState(payload as StateSnapshot, true);
    return;
  }
  if (event === 'chat') {
    // One change of a chat the engine pushed: the mirror applies it, and the views render it.
    chatMirror.readAndReceive(payload);
    return;
  }
  if (event === 'theme') {
    // The workspace changed its theme: the open page follows.
    const theme = readTheme(payload);
    if (theme) {
      applyTheme(theme);
    }
    return;
  }
  if (event === 'permission') {
    if (payload && typeof payload === 'object') {
      state.permission = payload as typeof state.permission;
      rail.refresh('permission');
      updateEventsBadge();
      renderPermissionBar();
      renderOpenTabs('approval');
    }
    return;
  }
  if (event === 'patches') {
    if (payload && typeof payload === 'object') {
      state.patches = payload as typeof state.patches;
      rail.refresh('patches');
      renderOpenTabs('patch');
    }
    return;
  }
  if (event === 'tasks') {
    if (payload && typeof payload === 'object') {
      state.tasks = payload as typeof state.tasks;
      rail.refresh('tasks');
      renderOpenTabs('task', 'job');
      if (activeChat?.waitingTaskId) {
        renderChatScroll(activeChat);
        renderTurnControls(activeChat);
      }
    }
    return;
  }
  if (event === 'jobs') {
    if (payload && typeof payload === 'object') {
      state.jobs = payload as typeof state.jobs;
      rail.refresh('jobs');
      renderOpenTabs('job');
    }
  }
}

/** The connection states the settings icon and the settings panel carry. `reconnecting` covers a
 * dropped stream that the page opens again on its own. `offline` covers a refused stream. */
type ConnectionState = 'online' | 'reconnecting' | 'offline';

/** The message of one connection state, for the settings panel. */
const CONNECTION_MESSAGES: Readonly<Record<ConnectionState, string>> = {
  online: 'The event stream of the workspace is connected.',
  reconnecting: 'The event stream dropped. The page reconnects on its own.',
  offline: 'The event stream refused the connection. Pair with the workspace again.',
};

/** The connection state the settings icon and the settings panel show. */
let connectionState: ConnectionState = 'offline';

/** The message of the settings panel: the message of the state, or the reason of a refusal. */
let connectionMessage = CONNECTION_MESSAGES.offline;

/** Sets the connection state of the settings icon and the settings panel. */
function setConnection(state: ConnectionState, message?: string): void {
  connectionState = state;
  connectionMessage = message ?? CONNECTION_MESSAGES[state];
  if (remoteSettingsButton) {
    remoteSettingsButton.classList.toggle('online', state === 'online');
    remoteSettingsButton.classList.toggle('reconnecting', state === 'reconnecting');
    remoteSettingsButton.classList.toggle('offline', state === 'offline');
    remoteSettingsButton.title = `Settings — ${state}`;
  }
  renderSettingsPanel();
}

/** The client options of the remote page, stored in the local storage of the browser. */
interface RemoteClientOptions {
  /** True to wrap long lines in the file viewer and in the command of a run card. False shows one
   * line as one row with a horizontal scroll. */
  fileWrap: boolean;
}

/** The local storage key of the client options of the remote page. */
const CLIENT_OPTIONS_KEY = 'nodewavenui-remote-options';

/** Reads the stored client options of the remote page. A missing or damaged record reads as the defaults. */
function readClientOptions(): RemoteClientOptions {
  try {
    const stored = JSON.parse(localStorage.getItem(CLIENT_OPTIONS_KEY) ?? '{}') as Record<string, unknown>;
    return { fileWrap: typeof stored['fileWrap'] === 'boolean' ? stored['fileWrap'] : true };
  } catch {
    return { fileWrap: true };
  }
}

/** Stores the client options of the remote page. */
function writeClientOptions(options: RemoteClientOptions): void {
  try {
    localStorage.setItem(CLIENT_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // A storage that refuses keeps the option for the life of the page.
  }
}

/** Applies the client options of the remote page to the document. */
function applyClientOptions(options: RemoteClientOptions): void {
  document.body.classList.toggle('file-no-wrap', !options.fileWrap);
}

/** Draws the settings panel: the connection state with its message, then the client options. */
function renderSettingsPanel(): void {
  const panel = document.querySelector<HTMLElement>('#remote-settings-panel');
  if (!panel) {
    return;
  }
  panel.replaceChildren();
  const status = document.createElement('div');
  status.className = 'remote-settings-status';
  const dot = document.createElement('span');
  dot.className = `remote-settings-dot ${connectionState}`;
  const message = document.createElement('span');
  message.textContent = connectionMessage;
  status.append(dot, message);
  const wrapRow = document.createElement('label');
  wrapRow.className = 'remote-settings-toggle';
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.checked = readClientOptions().fileWrap;
  toggle.addEventListener('change', () => {
    writeClientOptions({ fileWrap: toggle.checked });
    applyClientOptions({ fileWrap: toggle.checked });
  });
  const wrapLabel = document.createElement('span');
  wrapLabel.textContent = 'Wrap long lines';
  wrapRow.append(toggle, wrapLabel);
  panel.replaceChildren(status, wrapRow);
}

/** Toggles the settings panel of the page. */
function toggleSettingsPanel(): void {
  const panel = document.querySelector<HTMLElement>('#remote-settings-panel');
  if (!panel) {
    return;
  }
  panel.hidden = !panel.hidden;
}

/** Shows the login view with one status line. The rail closes with the remote view. */
function showLogin(message?: string): void {
  if (loginView) {
    loginView.hidden = false;
  }
  if (remoteView) {
    remoteView.hidden = true;
  }
  rail.close();
  hideRemoteError();
  if (loginStatus && message) {
    loginStatus.textContent = message;
  }
}

/** Enters the remote view and opens the stream. */
async function enterRemote(): Promise<void> {
  if (loginView) {
    loginView.hidden = true;
  }
  if (remoteView) {
    remoteView.hidden = false;
  }
  try {
    // The chats read once the stream answers: its first frame carries the state and orders the read.
    applyState((await api('/api/state')) as StateSnapshot, false);
  } catch (error) {
    showLogin(error instanceof Error ? error.message : String(error));
    return;
  }
  // The chats tab shows on entry: its section opens, and the stream brings its list.
  showTab(CHATS_TAB);
  openStream();
}

/** The chats tab of the strip. Its section keeps the id it always had. */
const CHATS_TAB = 'chats';

/** One tab a rail row opened: the subject of the row, its tab in the strip, and the section that
 * shows it. */
interface OpenTab {
  readonly id: string;
  readonly kind: RailSubject['kind'];
  /** The key of the subject: the id of the record, or the key of the file (see `fileTabKey`). */
  readonly key: string;
  /** The name of a root that is a file. Its tab shows the name until the file reads. */
  name?: string;
  readonly group: HTMLSpanElement;
  readonly label: HTMLButtonElement;
  readonly section: HTMLElement;
  /** The content a file tab loaded, so a re-render of the strip shows it without another read. */
  content: HTMLElement | null;
}

/** The tabs the rail rows opened, in open order. */
const openTabs: OpenTab[] = [];

/** The ids of the file tabs that hold a draft the file does not hold yet, so the close of the tab
 * asks first. */
const fileDraftTabs = new Set<string>();

/** The number the next tab takes. */
let nextTabNumber = 0;

/** The id of the tab that shows. */
let activeTabId = CHATS_TAB;

/** The key of one file tab: the id of its root and its path under the root, each percent-encoded,
 * so a separator in either never splits the key. */
function fileTabKey(root: string, path: string): string {
  return `${encodeURIComponent(root)}|${encodeURIComponent(path)}`;
}

/** Opens the tab of one rail row subject: the tab that already holds it activates, and a new
 * subject takes a new tab at the left of the strip. */
function openTab(subject: RailSubject): void {
  const key =
    subject.kind === 'file' ?
      fileTabKey(subject.root ?? 'workspace', subject.path) :
      subject.kind === 'new-task' ?
        'new-task' :
        String(subject.id);
  let tab = openTabs.find((candidate) => candidate.kind === subject.kind && candidate.key === key);
  if (!tab) {
    nextTabNumber += 1;
    const id = `tab-${String(nextTabNumber)}`;
    const group = document.createElement('span');
    group.className = 'tab-group';
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'tab';
    label.addEventListener('click', () => {
      showTab(id);
    });
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.textContent = '×';
    close.title = 'Close the tab';
    close.addEventListener('click', () => {
      closeTab(id);
    });
    group.append(label, close);
    const section = document.createElement('section');
    section.id = `view-${id}`;
    section.hidden = true;
    tab = { id, kind: subject.kind, key, group, label, section, content: null };
    // A root that is a file shows the name of its rule until the file reads.
    if (subject.kind === 'file' && !subject.path && subject.name) {
      tab.name = subject.name;
    }
    openTabs.push(tab);
    document.querySelector<HTMLElement>('#open-tabs')?.append(group);
    remoteView?.append(section);
  }
  renderTab(tab);
  showTab(tab.id);
}

/** Closes one tab. A closed tab drops any unsaved edit form input in memory, like Cancel, and a
 * file tab that holds an unsaved draft asks first. The chats tab shows when the closed tab was the
 * one that showed. */
function closeTab(id: string): void {
  const index = openTabs.findIndex((candidate) => candidate.id === id);
  if (index < 0) {
    return;
  }
  if (fileDraftTabs.has(id) && !window.confirm('The file tab holds changes that were not saved. Close it?')) {
    return;
  }
  fileDraftTabs.delete(id);
  const [tab] = openTabs.splice(index, 1);
  if (tab && editingTaskId && tab.section.querySelector('form.task-edit')) {
    taskDrafts.delete(editingTaskId);
    editingTaskId = null;
  }
  tab?.group.remove();
  tab?.section.remove();
  if (activeTabId === id) {
    showTab(CHATS_TAB);
  }
}

/** Re-renders the open tabs of the named kinds, or every open tab, from the state of the page. A tab
 * keeps its scroll position, and a file tab keeps its content. */
function renderOpenTabs(...kinds: readonly RailSubject['kind'][]): void {
  for (const tab of openTabs) {
    if (kinds.length === 0 || kinds.includes(tab.kind)) {
      renderTab(tab);
    }
  }
}

/** Fills one tab from the state of the page and names it. A file tab reads its file once. */
function renderTab(tab: OpenTab): void {
  // Keep an already-mounted edit form in place while the user interacts with it, so a background
  // task event does not drop focus.
  if (
    editingTaskId &&
    (tab.kind === 'task' || tab.kind === 'job') &&
    tab.section.querySelector('form.task-edit') &&
    tab.section.contains(document.activeElement)
  ) {
    return;
  }
  const scrollTop = tab.section.scrollTop;
  let title: string;
  let content = tab.content;
  if (tab.kind === 'approval') {
    const ask = state.permission.pending.find((candidate) => candidate.id === Number(tab.key));
    const current = tab.section.querySelector('permission-request');
    // Keep a pending approval card mounted while its ask still waits, so concurrent permission
    // updates do not clear a denial explanation or scope choice in progress.
    if (ask && current instanceof PermissionRequestElement && current.dataset.requestId === String(ask.id)) {
      return;
    }
    content = approvalCard(ask);
    title = ask ? ask.action : 'Approval';
  } else if (tab.kind === 'patch') {
    const patch = state.patches.patches.find((candidate) => candidate.id === Number(tab.key));
    content = patchCard(patch);
    title = patch ? (patch.path.split('/').at(-1) ?? patch.path) : 'Patch';
  } else if (tab.kind === 'task') {
    const task = state.tasks.records.find((candidate) => candidate.id === tab.key);
    content = taskCard(task);
    title = task?.title ?? 'Task';
  } else if (tab.kind === 'new-task') {
    title = 'New task';
    if (content && tab.section.firstElementChild === content) {
      return;
    }
    if (!content) {
      content = newTaskCard(tab.id);
      tab.content = content;
    }
  } else if (tab.kind === 'job') {
    const job = state.jobs.jobs.find((candidate) => candidate.id === tab.key);
    content = jobCard(job);
    title = job?.title ?? 'Job';
  } else {
    const [encodedRoot = '', encodedPath = ''] = tab.key.split('|');
    const root = decodeURIComponent(encodedRoot);
    const filePath = decodeURIComponent(encodedPath);
    title = filePath ? (filePath.split('/').at(-1) ?? filePath) : (tab.name ?? root);
    tab.section.classList.add('file-tab-section');
    if (content && tab.section.contains(content)) {
      return;
    }
    if (!content) {
      // The file reads once. A refused or missing file shows its reason in the tab.
      content = document.createElement('div');
      content.className = 'card';
      content.textContent = 'Loading…';
      tab.content = content;
      void loadFile(tab, filePath, root);
    }
  }
  tab.section.replaceChildren(...(content ? [content] : []));
  setScrollTop(tab.section, scrollTop);
  tab.label.textContent = title;
  tab.label.title = title;
}

/** Builds one icon button of the remote file toolbar: one icon of the set in the button, the text
 * in its tooltip. */
function fileIconButton(label: string, title: string, icon: IconName): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'file-view-icon';
  button.title = title;
  button.setAttribute('aria-label', label);
  button.append(createIcon(icon));
  return button;
}

/** Reads the fence language of one file path: its extension, or an empty string. */
function fileFenceLanguage(path: string): string {
  const name = path.split('/').at(-1) ?? path;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Reads the offsets of the text selection in the body of a file tab, or null when the selection
 * sits outside the body. The code view keeps the text of the file in its nodes, so a range from
 * the start of the body reads the offsets of the selection. The markdown view renders another
 * text, so the selection finds its first occurrence in the file. */
function fileSelectionOffsets(body: Element, text: string): { start: number; end: number } | null {
  const selection = window.getSelection();
  const anchor = selection?.anchorNode;
  const focus = selection?.focusNode;
  if (!selection || !anchor || !focus || !body.contains(anchor) || !body.contains(focus)) {
    return null;
  }
  if (body instanceof HTMLPreElement && body.classList.contains('file-view')) {
    const range = document.createRange();
    range.setStart(body, 0);
    range.setEnd(anchor, selection.anchorOffset);
    const start = range.toString().length;
    range.setEnd(focus, selection.focusOffset);
    const end = range.toString().length;
    return { start: Math.min(start, end), end: Math.max(start, end) };
  }
  const snippet = selection.toString();
  const index = snippet ? text.indexOf(snippet) : -1;
  return index < 0 ? null : { start: index, end: index + snippet.length };
}

/** Loads one file of a root into its tab: a pinned toolbar over a scrollable file body. */
async function loadFile(tab: OpenTab, path: string, root = 'workspace'): Promise<void> {
  const card = tab.content;
  if (!card) {
    return;
  }
  try {
    const answer = (await api(`/api/files/read?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`)) as {
      path?: string;
      text?: string;
      binary?: boolean;
      digest?: string;
    };
    const displayPath = answer.path || path;
    const baseName = displayPath.split('/').at(-1) ?? displayPath;
    if (!path && displayPath) {
      tab.label.textContent = displayPath;
      tab.label.title = displayPath;
    }
    if (answer.binary) {
      card.className = 'card';
      card.replaceChildren(fileBody(displayPath, answer));
      return;
    }
    // The text of the last save, and the draft of the editor. The draft survives the edit mode, so
    // a user that leaves the mode to read the file keeps the changes. The digest names the bytes of
    // the file as the tab read them: each save carries it, and the server refuses a file that
    // changed since.
    let savedText = answer.text ?? '';
    let draftText = savedText;
    let savedDigest = typeof answer.digest === 'string' ? answer.digest : '';
    let textarea: HTMLTextAreaElement | null = null;

    const status = document.createElement('span');
    status.className = 'file-view-status';

    const scroll = document.createElement('div');
    scroll.className = 'file-tab-scroll';
    card.className = 'file-view-card';
    card.replaceChildren(fileBody(displayPath, { text: draftText }));
    scroll.append(card);

    /** Marks the tab while its draft differs from the file, so the close of the tab asks first. */
    const trackDraft = (): void => {
      if (draftText === savedText) {
        fileDraftTabs.delete(tab.id);
      } else {
        fileDraftTabs.add(tab.id);
      }
    };

    const editButton = fileIconButton('Edit', 'Toggle edit mode to modify the file.', 'edit');
    const saveButton = fileIconButton('Save', 'Save: write the buffer back to the file.', 'save');
    const taskButton = fileIconButton(
      'Task from selection',
      'Task from selection: draft a task record that carries the selected text with its file and lines.',
      'task',
    );

    editButton.addEventListener('click', () => {
      const editing = editButton.classList.toggle('active');
      if (editing) {
        textarea = document.createElement('textarea');
        textarea.className = 'file-view-editor';
        textarea.value = draftText;
        textarea.spellcheck = false;
        textarea.addEventListener('input', () => {
          draftText = textarea?.value ?? draftText;
          trackDraft();
        });
        card.replaceChildren(textarea);
      } else {
        draftText = textarea?.value ?? draftText;
        textarea = null;
        card.replaceChildren(fileBody(displayPath, { text: draftText }));
      }
      trackDraft();
    });

    saveButton.addEventListener('click', () => {
      void (async () => {
        const current = textarea ? textarea.value : draftText;
        if (current === savedText) {
          status.textContent = 'Nothing to save.';
          return;
        }
        // A save replaces the whole file. The question names it, so a mis-tap on a phone stops here.
        if (!window.confirm(`Save "${displayPath}"? The file on disk is replaced.`)) {
          status.textContent = 'The save was cancelled.';
          return;
        }
        try {
          const written = (await api('/api/files/write', {
            method: 'POST',
            body: JSON.stringify({ root, path, text: current, digest: savedDigest }),
          })) as { digest?: unknown };
          // The answer names the bytes the save wrote, so a second save passes its own check.
          savedDigest = typeof written.digest === 'string' ? written.digest : savedDigest;
          savedText = current;
          trackDraft();
          status.textContent = `Saved ${displayPath} ${new Date().toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`;
          tab.label.textContent = displayPath;
          tab.label.title = displayPath;
        } catch (error) {
          status.textContent = `The save of ${displayPath} failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      })();
    });

    taskButton.addEventListener('click', () => {
      void (async () => {
        let snippet = '';
        let lineStart = 1;
        let lineEnd = 1;
        if (textarea) {
          const start = Math.min(textarea.selectionStart, textarea.selectionEnd);
          const end = Math.max(textarea.selectionStart, textarea.selectionEnd);
          snippet = textarea.value.slice(start, end);
          lineStart = textarea.value.slice(0, start).split('\n').length;
          lineEnd = lineStart + snippet.split('\n').length - 1;
        } else {
          const body = card.firstElementChild;
          const offsets = body ? fileSelectionOffsets(body, draftText) : null;
          if (offsets) {
            snippet = draftText.slice(offsets.start, offsets.end);
            lineStart = draftText.slice(0, offsets.start).split('\n').length;
            lineEnd = lineStart + snippet.split('\n').length - 1;
          }
        }
        if (snippet.trim().length === 0) {
          status.textContent = 'Select text in the file first.';
          return;
        }
        const range = lineStart === lineEnd ? `${lineStart}` : `${lineStart}-${lineEnd}`;
        const language = fileFenceLanguage(displayPath);
        try {
          const created = (await api('/api/task/create', {
            method: 'POST',
            body: JSON.stringify({
              input: {
                title: `${baseName}:${range}`,
                description: `File: ${displayPath} lines ${range}\n\n\`\`\`${language}\n${snippet}\n\`\`\``,
                goal: '',
                origin: 'user',
                originChatId: null,
                parentTaskId: null,
                blockedBy: [],
              },
            }),
          })) as { task?: TaskItem };
          if (created.task && typeof created.task.id === 'string') {
            if (!state.tasks.records.some((candidate) => candidate.id === created.task!.id)) {
              state.tasks.records = [...state.tasks.records, created.task];
              rail.refresh('tasks');
            }
            status.textContent = `Task ${created.task.id.slice(0, 8)} drafted.`;
            openTab({ kind: 'task', id: created.task.id });
          }
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : String(error);
        }
      })();
    });

    const bar = document.createElement('div');
    bar.className = 'file-view-bar';
    bar.append(saveButton, taskButton, editButton, status);
    tab.section.replaceChildren(bar, scroll);
  } catch (error) {
    card.className = 'card';
    card.textContent = error instanceof Error ? error.message : String(error);
  }
}

/** Builds the body of one file: a note for a binary file, the markdown of a readme, or the text with
 * the token runs of its grammar. */
function fileBody(path: string, answer: { text?: string; binary?: boolean }): HTMLElement {
  if (answer.binary) {
    const note = document.createElement('p');
    note.className = 'status';
    note.textContent = 'The file is binary.';
    return note;
  }
  const text = answer.text ?? '';
  if (/\.md$/i.test(path)) {
    const body = document.createElement('div');
    body.className = 'md-body file-view md';
    renderMarkdown(body, text);
    return body;
  }
  const pre = document.createElement('pre');
  pre.className = 'file-view';
  appendCodeRuns(pre, text, languageOfPath(path));
  return pre;
}

/** Builds the shared permission card of one ask, the `permission-request` element of the app. Its
 * answer reaches the gate with the scope of the card, and the outcome reaches the feed of the rail
 * before the call, the way the workspace page notes it. */
function permissionCard(ask: PendingAsk): PermissionRequestElement {
  const card = document.createElement('permission-request') as PermissionRequestElement;
  card.request = ask;
  card.addEventListener('permission-resolve', (event: Event) => {
    const detail = (event as CustomEvent<PermissionResolveDetail>).detail;
    rail.noteResolution(detail.id, detail.approve);
    void api('/api/permission/resolve', { method: 'POST', body: JSON.stringify(detail) }).catch(showError);
  });
  return card;
}

/** Builds the tab of one ask: the shared permission card, with its scope select and its parsed
 * command. An ask that left the queue, for example through an answer on the workspace page, reads
 * as resolved. */
function approvalCard(ask: PendingAsk | undefined): HTMLElement {
  const card = document.createElement('div');
  card.className = 'card';
  if (!ask) {
    const line = document.createElement('p');
    line.className = 'muted';
    line.textContent = 'The permission ask is resolved.';
    card.append(line);
    return card;
  }
  card.classList.add('approval-card');
  card.append(permissionCard(ask));
  return card;
}

/** Builds the review card of one patch proposal: the file, the comment, and the diff. A patch that
 * waits carries its two answers. A settled patch reads as read-only under its state. */
function patchCard(patch: PatchItem | undefined): HTMLElement {
  const card = document.createElement('div');
  card.className = 'card';
  if (!patch) {
    const line = document.createElement('p');
    line.className = 'muted';
    line.textContent = 'The patch record is gone.';
    card.append(line);
    return card;
  }
  const title = document.createElement('p');
  // The title names the change, so a deletion or a move reads as what it does before its diff.
  title.textContent = describeChange(patch);
  card.append(title);
  const waiting = patch.state === 'pending' || patch.state === 'conflicted';
  if (patch.comment) {
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = patch.comment;
    card.append(note);
  }
  if (patch.state === 'conflicted') {
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = 'The apply failed: the file changed under the patch.';
    card.append(note);
  } else if (!waiting) {
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = patch.state === 'applied' ? 'Applied.' : patch.state === 'denied' ? 'Denied.' : 'Dismissed.';
    card.append(note);
  }
  card.append(buildDiff(patch.patch, patch.path));
  if (!waiting) {
    return card;
  }
  const row = document.createElement('div');
  row.className = 'row';
  const apply = document.createElement('button');
  apply.className = 'approve';
  apply.textContent = 'Apply';
  apply.addEventListener('click', () => {
    void api('/api/patch/apply', { method: 'POST', body: JSON.stringify({ id: patch.id }) }).catch(showError);
  });
  const deny = document.createElement('button');
  deny.className = 'deny';
  deny.textContent = 'Deny';
  deny.addEventListener('click', () => {
    const comment = window.prompt('Comment for the agent (optional)');
    void api('/api/patch/deny', { method: 'POST', body: JSON.stringify({ id: patch.id, comment }) }).catch(showError);
  });
  row.append(apply, deny);
  card.append(row);
  return card;
}

/** Builds the head of one task card: the status and the title. In the edit state, the status control
 * is the hand status select of the edit form. */
function taskCardHead(task: TaskItem, statusControl: HTMLElement | null = null): HTMLElement {
  const head = document.createElement('div');
  head.className = 'task-card-head';
  const badge = statusControl ?? document.createElement('span');
  if (!statusControl) {
    badge.className = 'task-card-badge';
    badge.textContent = task.status;
  }
  const title = document.createElement('span');
  title.className = 'task-card-title';
  title.textContent = task.title;
  head.append(badge, title);
  return head;
}

/** Builds the body of one task card: the head, the parent and the blockers of the record, the brief,
 * and the goal. A child names its parent, and a record that waits on its blockers names each one. */
function taskCardBody(task: TaskItem, statusControl: HTMLElement | null = null): HTMLElement {
  const body = document.createElement('div');
  body.className = 'task-card-body';
  body.append(taskCardHead(task, statusControl));
  if (task.parentTaskId) {
    const parent = state.tasks.records.find((candidate) => candidate.id === task.parentTaskId);
    const line = document.createElement('p');
    line.className = 'task-card-goal';
    line.textContent = `Parent: ${parent?.title ?? task.parentTaskId.slice(0, 8)}`;
    body.append(line);
  }
  // The blockers read the way the cards of the rail name them.
  const blockers = taskBlockerNames(task, state.tasks.records);
  if (blockers.length > 0) {
    const line = document.createElement('p');
    line.className = 'task-card-goal task-card-blockers';
    line.textContent = `Blocked by: ${blockers.join(', ')}`;
    body.append(line);
  }
  if (task.description) {
    const description = document.createElement('div');
    description.className = 'md-body task-card-description';
    renderMarkdown(description, task.description);
    body.append(description);
  }
  if (task.goal) {
    const goal = document.createElement('p');
    goal.className = 'task-card-goal';
    goal.textContent = `Goal: ${task.goal}`;
    body.append(goal);
  }
  // The plan the session agent wrote shows like the board shows it.
  if (task.plan && task.plan.length > 0) {
    const plan = document.createElement('ol');
    plan.className = 'task-card-plan';
    for (const step of task.plan) {
      const item = document.createElement('li');
      item.dataset.state = step.state;
      item.textContent = step.text;
      plan.append(item);
    }
    body.append(plan);
  }
  // The checklist shows the same way: an open goal and a met one.
  if (task.goals && task.goals.length > 0) {
    const goals = document.createElement('ol');
    goals.className = 'task-card-plan';
    for (const entry of task.goals) {
      const item = document.createElement('li');
      item.dataset.state = entry.met ? 'completed' : 'pending';
      item.textContent = entry.text;
      goals.append(item);
    }
    body.append(goals);
  }
  // A task whose session ran shows its spend, like the board.
  if (task.turns) {
    const spend = document.createElement('p');
    spend.className = 'task-card-goal';
    spend.textContent = `Spend: ${(task.tokensIn ?? 0) + (task.tokensOut ?? 0)} tokens, ${task.turns} rounds`;
    body.append(spend);
  }
  // The note of an ended task names why it ended, like the board shows it.
  if (task.note) {
    const note = document.createElement('p');
    note.className = 'task-card-goal';
    note.textContent = `Note: ${task.note}`;
    body.append(note);
  }
  return body;
}

/** Builds the retry control of one ended task: the session picker and its button. A new session
 * comes first, and the chat of the ended run stays selected while that chat is open. */
function buildRetryControl(task: TaskItem): HTMLElement {
  const row = document.createElement('div');
  row.className = 'row';
  const select = document.createElement('select');
  select.append(new Option('New session', ''));
  for (const session of chatMirror.list()) {
    select.append(new Option(session.title, session.id));
  }
  if (task.sessionFileId && chatMirror.byFileId(task.sessionFileId)) {
    select.value = task.sessionFileId;
  }
  const retry = document.createElement('button');
  retry.className = 'primary';
  retry.textContent = 'Retry';
  retry.addEventListener('click', () => {
    const body = JSON.stringify({ id: task.id, mode: select.value ? 'session' : 'new-session', sessionFileId: select.value || null });
    void api('/api/task/retry', { method: 'POST', body }).catch(showError);
  });
  row.append(select, retry);
  return row;
}

/** The id of the record in its edit form. Null while no task tab edits. */
let editingTaskId: string | null = null;

/** The typed drafts of the task edit forms, keyed by record id, so a re-render of a tab keeps the
 * typed text. */
const taskDrafts = new Map<string, TaskDraft>();

/** Closes the edit form of one record and drops its draft. */
function closeTaskEdit(id: string): void {
  taskDrafts.delete(id);
  editingTaskId = null;
  renderOpenTabs('task', 'job');
}

/** Builds the card of the new-task tab: the create form under a draft header. Saving closes the
 * create tab and opens the new record's tab; Cancel or closing the tab drops the unsaved form input. */
function newTaskCard(tabId: string): HTMLElement {
  const card = document.createElement('div');
  card.className = 'card task-card';
  const head = document.createElement('div');
  head.className = 'task-card-head';
  const badge = document.createElement('span');
  badge.className = 'task-card-badge';
  badge.textContent = 'draft';
  const title = document.createElement('span');
  title.className = 'task-card-title';
  title.textContent = 'New task';
  head.append(badge, title);
  card.append(
    head,
    buildTaskCreateForm({
      workFolders: listWorkFolders,
      create: async (input) => {
        const answer = (await api('/api/task/create', {
          method: 'POST',
          body: JSON.stringify({ input }),
        })) as { task?: TaskItem };
        closeTab(tabId);
        const created = answer.task;
        if (created && typeof created.id === 'string') {
          if (!state.tasks.records.some((candidate) => candidate.id === created.id)) {
            state.tasks.records = [...state.tasks.records, created];
            rail.refresh('tasks');
          }
          openTab({ kind: 'task', id: created.id });
        }
      },
      cancel: () => {
        closeTab(tabId);
      },
    }),
  );
  return card;
}

/** Builds the card of one task record, the way the task board shows its record: the body, then the
 * action of its status and the edit action. A blocked task asks its question, a draft opens a new
 * session for it, a task that failed or ended by a limit retries, and a review accepts or returns.
 * A record in its edit state shows the edit form alone, under the status select of the card head. */
function taskCard(task: TaskItem | undefined): HTMLElement {
  const card = document.createElement('div');
  card.className = 'card task-card';
  if (!task) {
    const line = document.createElement('p');
    line.className = 'muted';
    line.textContent = 'The task record is gone.';
    card.append(line);
    return card;
  }
  if (editingTaskId === task.id) {
    const draft = taskDraftOf(task, taskDrafts);
    // The card in its edit state shows the form alone under its head, like the board.
    card.append(taskCardHead(task, buildStatusChoice(task, draft)));
    card.append(
      buildTaskEditForm(task, draft, {
        workFolders: listWorkFolders,
        save: async (input) => {
          await api('/api/task/update', { method: 'POST', body: JSON.stringify({ id: task.id, input }) });
          closeTaskEdit(task.id);
        },
        cancel: () => {
          closeTaskEdit(task.id);
        },
      }),
    );
    return card;
  }
  card.append(taskCardBody(task));
  const row = document.createElement('div');
  row.className = 'row';
  const edit = document.createElement('button');
  edit.textContent = 'Edit';
  edit.addEventListener('click', () => {
    editingTaskId = task.id;
    renderOpenTabs('task', 'job');
  });
  row.append(edit);
  // A child opens the tab of its parent, the way the tasks panel nests it under that parent.
  if (task.parentTaskId) {
    const parentId = task.parentTaskId;
    const parent = document.createElement('button');
    parent.textContent = 'Open parent';
    parent.addEventListener('click', () => {
      openTab({ kind: 'task', id: parentId });
    });
    row.append(parent);
  }
  if (task.status === 'draft') {
    const start = document.createElement('button');
    start.className = 'primary';
    start.textContent = 'New session';
    start.addEventListener('click', () => {
      openTaskChat(task.id);
    });
    row.append(start);
  }
  card.append(row);
  // A task that failed, or ended by a limit, retries here on the session its picker names, like the task board.
  if (task.status === 'failed' || task.status === 'exhausted' || task.status === 'timeout') {
    card.append(buildRetryControl(task));
  }
  if (task.status === 'review') {
    if (task.result) {
      const pre = document.createElement('pre');
      pre.textContent = task.result;
      card.append(pre);
    }
    const reviewRow = document.createElement('div');
    reviewRow.className = 'row';
    const accept = document.createElement('button');
    accept.className = 'approve';
    accept.textContent = 'Accept';
    accept.addEventListener('click', () => {
      void api('/api/task/accept', { method: 'POST', body: JSON.stringify({ id: task.id }) }).catch(showError);
    });
    const back = document.createElement('button');
    back.textContent = 'Return';
    back.addEventListener('click', () => {
      void api('/api/task/return', { method: 'POST', body: JSON.stringify({ id: task.id }) }).catch(showError);
    });
    reviewRow.append(accept, back);
    card.append(reviewRow);
  }
  // A blocked task asks its question here, like the task board does.
  if (task.status === 'blocked' && task.question) {
    card.append(
      buildTaskAskCard(task.question, (answer) => {
        void api('/api/task/answer', { method: 'POST', body: JSON.stringify({ id: task.id, answer }) }).catch(showError);
      }),
    );
  }
  return card;
}

/** Reads one instant as a clock time with its date, for the fires of a job. */
function clockWithDate(instant: string): string {
  return new Date(instant).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** Builds the card of one scheduled job: its state, its schedule, its fires, and the record of its
 * latest fire under it. The pause, the resume, and the removal live here, because a touch screen
 * holds no right click for the menu of the workspace rail. */
function jobCard(job: JobItem | undefined): HTMLElement {
  const stack = document.createElement('div');
  stack.className = 'tab-stack';
  const card = document.createElement('div');
  card.className = 'card job-card';
  stack.append(card);
  if (!job) {
    const line = document.createElement('p');
    line.className = 'muted';
    line.textContent = 'The job is gone.';
    card.append(line);
    return stack;
  }
  const head = document.createElement('div');
  head.className = 'task-card-head';
  const badge = document.createElement('span');
  badge.className = 'task-card-badge';
  badge.textContent = job.enabled ? 'enabled' : 'paused';
  const title = document.createElement('span');
  title.className = 'task-card-title';
  title.textContent = job.title;
  head.append(badge, title);
  card.append(head);
  const line = (text: string, className = 'task-card-goal'): void => {
    const note = document.createElement('p');
    note.className = className;
    note.textContent = text;
    card.append(note);
  };
  line(`Schedule: ${scheduleLabel(job.schedule)}`);
  if (!job.enabled) {
    line('The job is paused.');
  } else {
    line(job.nextRunAt ? `Next fire: ${clockWithDate(job.nextRunAt)}` : 'No next fire.');
  }
  if (job.lastRunAt) {
    line(`Last fire: ${clockWithDate(job.lastRunAt)}`);
  }
  if (job.lastError) {
    line(`Last fire failed: ${job.lastError}`, 'task-card-goal error');
  }
  line(`${String(job.runCount ?? job.runs.length)} fires`);
  const row = document.createElement('div');
  row.className = 'row';
  const toggle = document.createElement('button');
  toggle.textContent = job.enabled ? 'Pause job' : 'Resume job';
  toggle.addEventListener('click', () => {
    void api('/api/job/enabled', { method: 'POST', body: JSON.stringify({ id: job.id, enabled: !job.enabled }) }).catch(showError);
  });
  const remove = document.createElement('button');
  remove.className = 'deny';
  remove.textContent = 'Remove job';
  remove.addEventListener('click', () => {
    if (window.confirm('Remove the job? The records its fires created stay.')) {
      void api('/api/job/remove', { method: 'POST', body: JSON.stringify({ id: job.id }) }).catch(showError);
    }
  });
  row.append(toggle, remove);
  card.append(row);
  // The record of the latest fire that created one sits under the job.
  const last = [...job.runs].reverse().find((run) => run.taskId);
  const record = last?.taskId ? state.tasks.records.find((candidate) => candidate.id === last.taskId) : undefined;
  if (record) {
    stack.append(taskCard(record));
  }
  return stack;
}

/** The session drop-down of the open chat, so a title change renames its option in place. */
let chatPicker: HTMLSelectElement | null = null;

/** Renders the chats view: the session list while no chat opens, then one drop-down above the
 chat, so the chat keeps the room. The list holds every chat of the engine from the chat mirror, so
 a session that left the engine closes here too. */
function renderChats(): void {
  activeChat = activeChat ? chatMirror.byFileId(activeChat.id) : null;
  const sessions = chatMirror.list();
  const view = document.querySelector<HTMLElement>('#view-chats');
  if (!view) {
    return;
  }
  view.replaceChildren();
  chatPicker = null;
  chatScroll = null;
  chatPermissionBar = null;
  chatInput = null;
  chatStop = null;
  if (!activeChat) {
    const list = document.createElement('div');
    list.className = 'card chat-session-list';
    const fresh = document.createElement('button');
    fresh.className = 'chat-session primary';
    fresh.textContent = 'New Session';
    fresh.addEventListener('click', () => {
      createChat();
    });
    list.append(fresh);
    for (const session of sessions) {
      const button = document.createElement('button');
      button.className = 'chat-session';
      button.textContent = session.title;
      button.addEventListener('click', () => {
        openChat(session.id);
      });
      list.append(button);
    }
    view.append(list);
    return;
  }
  const picker = document.createElement('select');
  picker.className = 'chat-session-select';
  picker.setAttribute('aria-label', 'Chat session');
  const fresh = document.createElement('option');
  fresh.value = NEW_SESSION;
  fresh.textContent = 'New Session';
  picker.append(fresh);
  for (const session of sessions) {
    const option = document.createElement('option');
    option.value = session.id;
    option.textContent = session.title;
    picker.append(option);
  }
  picker.value = activeChat.id;
  picker.addEventListener('change', () => {
    if (picker.value === NEW_SESSION) {
      createChat();
      return;
    }
    openChat(picker.value);
  });
  chatPicker = picker;
  // The drop-down and the button that closes the active session share one row.
  const row = document.createElement('div');
  row.className = 'chat-session-row';
  row.append(picker, buildCloseButton());
  view.append(row);
  renderActiveChat(view, activeChat);
}

/** Builds the button that closes the active session, at the right of the session drop-down. The
 core closes the chat the way the close of a tab does: its session file drops, a task that runs in
 it settles cancelled, and its running turn stops. The page asks first, because a tap here lands
 beside the drop-down, and the messages do not come back. The pushed close redraws the view, so the
 session list shows again after. */
function buildCloseButton(): HTMLButtonElement {
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'chat-session-close';
  close.title = 'Close this session. Its messages are deleted, and a task that runs in it is cancelled.';
  close.textContent = 'Close';
  close.addEventListener('click', () => {
    if (!activeChat || !window.confirm(`Close the session "${activeChat.title}"? Its messages are deleted.`)) {
      return;
    }
    void api('/api/chat/close', { method: 'POST', body: JSON.stringify({ fileId: activeChat.id }) }).catch(showError);
  });
  return close;
}

/** Opens one session of the mirror as the active chat. */
function openChat(id: string): void {
  const session = chatMirror.byFileId(id);
  if (!session) {
    return;
  }
  activeChat = session;
  renderChats();
}

/** Reads the connection menu out of one server answer. Another shape reads as an empty menu. */
function readConnectionMenu(value: unknown): ConnectionMenuDto {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { accounts?: unknown }).accounts)) {
    return EMPTY_CONNECTION_MENU;
  }
  return value as ConnectionMenuDto;
}

/** Reads the chat list and the connection menu fresh, then draws the chats view. The changes the
 engine pushes render on their own, so a read serves the entry of the page, the return of the
 stream, and a gap the mirror met. */
function refreshChats(): Promise<void> {
  return Promise.all([chatMirror.load(), api('/api/chat/connections')]).then(([, connections]) => {
    connectionMenu = readConnectionMenu(connections);
    // The pickers of the task tabs follow the list, so those tabs redraw after a read too.
    renderOpenTabs('task', 'job');
    renderChats();
  });
}

/** Opens one fresh session in the engine as the active chat. The answer holds the whole session, so
 the mirror takes it at once, and the change the engine pushes repeats it. A task id names the draft
 task the chat waits for. */
function createChat(taskId?: string): void {
  api('/api/chat/create', { method: 'POST', body: JSON.stringify(taskId ? { taskId } : {}) })
    .then((session) => {
      const chat = chatMirror.adopt(session);
      if (!chat) {
        throw new Error('The server answered the new chat with an invalid shape.');
      }
      activeChat = chat;
      renderChats();
    })
    .catch(showError);
}

/** Opens a new chat that waits for one draft task, and shows it in the chats tab. The send of that
 chat dispatches the task. */
function openTaskChat(taskId: string): void {
  createChat(taskId);
  showTab(CHATS_TAB);
}

/** The live selects of the setup card of one chat, so a send reads the picks they hold. A select
   stays null while the page offers no choice for it. */
interface SetupControls {
  readonly provider: HTMLSelectElement | null;
  readonly model: HTMLSelectElement | null;
  /** Reads the system prompt source ids the selectors hold, in concatenation order. Null while the
   * page offers no choice. */
  readonly prompt: (() => readonly string[]) | null;
}

/** The selects that are off, for a chat past its setup. */
const NO_SETUP: SetupControls = { provider: null, model: null, prompt: null };

/** The live parts of the open chat. The message area and the permission bar re-render on the changes
 * of the chat. The composer stays mounted, so a typed message and its focus survive a streamed
 * reply, and its submit reads the setup selects of the last render of the message area. */
let chatScroll: HTMLElement | null = null;
let chatPermissionBar: HTMLElement | null = null;
let chatInput: HTMLInputElement | null = null;
let chatStop: HTMLButtonElement | null = null;
let chatSetup: SetupControls = NO_SETUP;

/** The scroll distance under the latest message that still reads as sitting at the bottom. */
const CHAT_PIN_THRESHOLD = 48;

/** The throttle of the streamed renders of one chat, like the app: a long stream does not thrash
 * the message area. */
const STREAM_RENDER_INTERVAL = 80;
const streamRenders = new Map<number, number>();
const streamTimers = new Map<number, number>();

/** Clears the throttle timestamp and any pending trailing render for one chat. */
function clearStreamRender(chatId: number): void {
  streamRenders.delete(chatId);
  const timer = streamTimers.get(chatId);
  if (timer) {
    window.clearTimeout(timer);
    streamTimers.delete(chatId);
  }
}

/** True while the message area sits at its latest message, so a change keeps it there. A scroll up
 * frees the view during a stream. */
function isPinnedToBottom(scroll: HTMLElement): boolean {
  return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= CHAT_PIN_THRESHOLD;
}

/** Tracks the reasoning disclosures the user opens and closes in the message area, so they stay as
 * left across the re-renders of the chat. The toggle event of a disclosure does not bubble, so the
 * capture phase of the area catches it. */
function onDisclosureToggle(event: Event): void {
  const disclosure = event.target;
  if (!(disclosure instanceof HTMLDetailsElement)) {
    return;
  }
  if (disclosure.classList.contains('system-prompt')) {
    promptOpen = disclosure.open;
    return;
  }
  const key = disclosure.closest<HTMLElement>('[data-entry-index]')?.dataset.entryIndex;
  if (!key) {
    return;
  }
  if (disclosure.open) {
    openReasoning.add(key);
  } else {
    openReasoning.delete(key);
  }
}

/** The account the provider select starts on: the held account, the default of the workspace, or
   the first one. */
function preferredAccount(held: string | undefined): ConnectionAccountDto | undefined {
  const accounts = connectionMenu.accounts;
  return (
    accounts.find((account) => account.id === held) ??
    accounts.find((account) => account.id === connectionMenu.defaultProviderId) ??
    accounts[0]
  );
}

/** Fills the model select with the models of one account, and starts it on the held model, the
 * default of the workspace, or the first one. A model whose context window is known names it. */
function fillModels(select: HTMLSelectElement, accountId: string, held: string | undefined): void {
  const models = connectionMenu.accounts.find((account) => account.id === accountId)?.models ?? [];
  select.replaceChildren();
  for (const model of models) {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.contextWindow ? `${model.label} · ${formatContextWindow(model.contextWindow)}` : model.label;
    select.append(option);
  }
  const wanted = [held, connectionMenu.defaultModel ?? undefined, models[0]?.id].find((id) =>
    models.some((model) => model.id === id),
  );
  select.value = wanted ?? '';
}

/** Builds one labeled row of the setup card. The label wraps the control, so a tap on the
 * label reaches the first select of the control. */
function setupRow(labelText: string, control: HTMLElement): HTMLElement {
  const row = document.createElement('label');
  row.className = 'chat-setup-row';
  const label = document.createElement('span');
  label.className = 'chat-setup-label';
  label.textContent = labelText;
  row.append(label, control);
  return row;
}

/** Places the setup card of one chat that sent nothing, first in its message area: the provider,
   the model, and the system prompt sources of its first message. The card keeps only the rows the
   page can offer. Answers the live selects. */
function appendSetupCard(scroll: HTMLElement, session: ChatSessionDto): SetupControls {
  const card = document.createElement('div');
  card.className = 'chat-setup';
  const held = heldConnectionPicks.get(session.id);
  let provider: HTMLSelectElement | null = null;
  let model: HTMLSelectElement | null = null;
  if (connectionMenu.accounts.length === 0) {
    const none = document.createElement('p');
    none.className = 'chat-setup-empty';
    none.textContent = 'No provider is configured.';
    card.append(none);
  } else {
    const providerSelect = document.createElement('select');
    providerSelect.className = 'chat-setup-select';
    providerSelect.title = 'The provider of the first message. The chat stays on it after the send.';
    for (const account of connectionMenu.accounts) {
      const option = document.createElement('option');
      option.value = account.id;
      option.textContent = account.label;
      providerSelect.append(option);
    }
    const modelSelect = document.createElement('select');
    modelSelect.className = 'chat-setup-select';
    modelSelect.title = 'The model of the first message. The chat stays on it after the send.';
    providerSelect.value = preferredAccount(held?.providerId)?.id ?? '';
    fillModels(modelSelect, providerSelect.value, held?.model);
    providerSelect.addEventListener('change', () => {
      // A new provider starts on its own default model, like the app.
      fillModels(modelSelect, providerSelect.value, undefined);
      heldConnectionPicks.set(session.id, { providerId: providerSelect.value, model: modelSelect.value });
    });
    modelSelect.addEventListener('change', () => {
      heldConnectionPicks.set(session.id, { providerId: providerSelect.value, model: modelSelect.value });
    });
    card.append(
      setupRow('Provider', providerSelect),
      setupRow('Model', modelSelect),
    );
    provider = providerSelect;
    model = modelSelect;
  }
  let prompt: (() => readonly string[]) | null = null;
  // The id of the none option is no entry: a registered source of that id lists as none.
  const promptEntries = promptSources.filter((source) => source.id !== NONE_SYSTEM_PROMPT_SETUP_ID);
  if (promptEntries.length > 0) {
    const held = (): readonly string[] => heldPromptPicks.get(session.id) ?? defaultSystemPromptIds(promptSources);
    const selectors = document.createElement('span');
    selectors.className = 'chat-setup-selects';
    // The selectors rebuild on every change: a source picked adds the selector of the next slot, and
    // none ends the selection at its slot.
    const fill = (): void => {
      const { slots } = resolvePromptSelectors(promptEntries, held());
      selectors.replaceChildren(
        ...slots.map(({ slot, selectedId, choices }) => {
          const promptSelect = document.createElement('select');
          promptSelect.className = 'chat-setup-select';
          promptSelect.title = 'The system prompt of the first message. The chat keeps it after the send.';
          for (const source of choices) {
            const option = document.createElement('option');
            option.value = source.id;
            option.textContent = source.label;
            promptSelect.append(option);
          }
          const none = document.createElement('option');
          none.value = NONE_SYSTEM_PROMPT_SETUP_ID;
          none.textContent = 'None';
          promptSelect.append(none);
          promptSelect.value = selectedId ?? NONE_SYSTEM_PROMPT_SETUP_ID;
          promptSelect.addEventListener('change', () => {
            const { selected } = resolvePromptSelectors(promptEntries, held());
            heldPromptPicks.set(
              session.id,
              withPromptSelectorChange(
                selected,
                slot,
                promptSelect.value === NONE_SYSTEM_PROMPT_SETUP_ID ? null : promptSelect.value,
              ),
            );
            fill();
          });
          return promptSelect;
        }),
      );
    };
    fill();
    card.append(setupRow('System prompt', selectors));
    prompt = held;
  }
  scroll.append(card);
  return { provider, model, prompt };
}

/** Places the line of the connection one chat bound on its first message, first in its message
 * area: the provider and the model, as one quiet line like the locked labels of the app, then the
 * usage of the chat in the text of the status bar of the workspace. Nothing renders while the
 * chat bound no provider. */
function appendBoundConnection(scroll: HTMLElement, session: ChatSessionDto): void {
  if (!session.boundProviderId) {
    return;
  }
  const account = connectionMenu.accounts.find((candidate) => candidate.id === session.boundProviderId);
  const model = account?.models.find((candidate) => candidate.id === session.boundModel);
  const usage = formatUsageLine(session.contextTokens, model?.contextWindow ?? null, session.outputTokens);
  const label = `${account?.label ?? 'unknown provider'} · ${model?.label ?? session.boundModel ?? '–'}`;
  const line = document.createElement('div');
  line.className = 'entry notice chat-bound-connection';
  line.textContent = `${label} · ${usage}`;
  scroll.append(line);
}

/** Places the system prompt one chat bound on its first message: a collapsed bubble on the
 * assistant side, open again when the user left it open. A bound prompt without text, the none
 * source, renders nothing. */
function appendBoundPrompt(scroll: HTMLElement, session: ChatSessionDto): void {
  const bound = session.systemPrompt;
  if (!bound || bound.text.length === 0) {
    return;
  }
  const item = document.createElement('div');
  item.className = 'entry assistant system-prompt-item';
  const disclosure = document.createElement('details');
  disclosure.className = 'system-prompt';
  disclosure.open = promptOpen;
  const summary = document.createElement('summary');
  const label = document.createElement('span');
  label.className = 'system-prompt-title';
  label.textContent = bound.title;
  const body = document.createElement('div');
  // The prompt text renders as markdown with highlighted code, like a reply.
  body.className = 'system-prompt-body md-body';
  renderMarkdown(body, bound.text);
  summary.append(label);
  disclosure.append(summary, body);
  item.append(disclosure);
  scroll.append(item);
}

/** Places the setup of one chat first in its message area. A chat that sent nothing and bound
 * nothing gets its setup card. A chat past that point gets the line of the connection it bound,
 * then its collapsed bound prompt. Answers the live selects while the card shows. */
function appendChatSetup(scroll: HTMLElement, session: ChatSessionDto): SetupControls {
  const sent = session.entries.some((entry) => entry.role === 'user' || entry.role === 'assistant');
  if (!sent && !session.systemPrompt && !session.boundProviderId) {
    return appendSetupCard(scroll, session);
  }
  appendBoundConnection(scroll, session);
  appendBoundPrompt(scroll, session);
  return NO_SETUP;
}

/** The draft task one chat waits for, or null: the chat waits for none, or the task left the draft state. */
function waitingTask(session: ChatSessionDto): TaskItem | null {
  if (!session.waitingTaskId) {
    return null;
  }
  const task = state.tasks.records.find((record) => record.id === session.waitingTaskId);
  return task && task.status === 'draft' ? task : null;
}

/** Places the card of the task one chat waits for, under its setup card. The send of the chat
   dispatches the task with the picks of that card. */
function appendTaskCard(scroll: HTMLElement, task: TaskItem): void {
  const card = document.createElement('div');
  card.className = 'chat-task-card';
  card.append(taskCardBody(task));
  const hint = document.createElement('p');
  hint.className = 'task-card-hint';
  hint.textContent = 'Send starts this task with the settings above. A message is optional.';
  card.append(hint);
  scroll.append(card);
}

/** Reads the index of the assistant entry currently streaming, or -1 while no turn runs. */
function streamingEntryIndex(session: ChatSessionDto): number {
  if (!session.running) {
    return -1;
  }
  for (let index = session.entries.length - 1; index >= 0; index -= 1) {
    if (session.entries[index]?.role === 'assistant') {
      return index;
    }
  }
  return -1;
}

/** Places one entry of one chat: the bubble of a request, a reply, or a quiet line, or the card of
 * a tool reply that lost its call. A reply carries its reasoning disclosure and its answer like the
 * app. The active reply of a running turn that holds nothing yet reads as the connecting line. A
 * persisted empty reply renders nothing. A queued request reads dimmed with its marker and its
 * Send now button, like the app. */
function appendEntry(scroll: HTMLElement, session: ChatSessionDto, slot: EntrySlot, isStreaming: boolean): void {
  const { index, entry } = slot;
  if (entry.role === 'tool' || (entry.toolName && entry.role !== 'user')) {
    scroll.append(buildToolReplyCard(entry));
    return;
  }
  if (entry.role === 'assistant') {
    if (!entry.content && !entry.reasoning && !isStreaming) {
      return;
    }
    scroll.append(buildAssistantItem(index, entry));
    return;
  }
  const line = document.createElement('div');
  line.className = `entry ${entry.role}${entry.queued ? ' queued' : ''}`;
  line.textContent = entry.content;
  if (entry.queued) {
    // The message waits for the running turn. Send now hands it to the next step of that turn.
    const marker = document.createElement('span');
    marker.className = 'queued-marker';
    marker.textContent = '(queued)';
    const sendNow = document.createElement('button');
    sendNow.type = 'button';
    sendNow.className = 'queued-send-now';
    sendNow.textContent = 'Send now';
    sendNow.addEventListener('click', () => {
      // The engine delivers the entry and pushes the change: the stream renders it.
      void api('/api/chat/send-now', { method: 'POST', body: JSON.stringify({ fileId: session.id, index }) }).catch(showError);
    });
    marker.append(' ', sendNow);
    line.append(marker);
  }
  if (entry.images && entry.images.length > 0) {
    line.append(buildImageStrip(entry.images));
  }
  scroll.append(line);
}

/** Places one agent turn like the app: the intro bubble of the reply with its reasoning
 * disclosure, then one pair card per tool call and every result that lost its call. */
function appendAgentTurn(scroll: HTMLElement, group: Extract<MessageGroup, { kind: 'agent' }>): void {
  const { index, entry } = group.request;
  if (entry.reasoning || entry.content) {
    const intro = document.createElement('div');
    intro.dataset.entryIndex = String(index);
    intro.className = replyBubbleClass('entry assistant', entry);
    appendReasoning(intro, entry, openReasoning.has(String(index)));
    if (entry.content) {
      appendAnswer(intro, entry);
    }
    scroll.append(intro);
  }
  appendToolCalls(scroll, entry, group.replies.map((slot) => slot.entry), 'div');
}

/** Places the entries of one chat, grouped like the message list of the app: one entry, an MCP
 * request with its reply in one pair card, or one agent turn. The chat shows its last forty
 * entries, so a group that starts before them stays out. */
function appendEntries(scroll: HTMLElement, session: ChatSessionDto): void {
  const first = Math.max(0, session.entries.length - 40);
  const streamingIndex = streamingEntryIndex(session);
  for (const group of groupChatEntries(session.entries)) {
    const index = group.kind === 'single' ? group.slot.index : group.request.index;
    if (index < first) {
      continue;
    }
    if (group.kind === 'single') {
      appendEntry(scroll, session, group.slot, index === streamingIndex);
    } else if (group.kind === 'agent') {
      appendAgentTurn(scroll, group);
    } else {
      const request = group.request.entry;
      const chips: ToolPairChips = { ...(request.mcpSession ? { session: request.mcpSession } : {}) };
      scroll.append(
        buildToolPair('div', request.toolName ?? request.content, request.json, group.reply?.entry ?? null, chips),
      );
    }
  }
}

/** Builds the item of one assistant entry: its reasoning disclosure and its answer, like the app, or
 * the connecting line while the turn runs and the first piece has yet to land. The stream renders
 * rebuild this item in place, so the disclosure keeps the state the user left it in. */
function buildAssistantItem(index: number, entry: CoreChatEntry): HTMLElement {
  const reply = document.createElement('div');
  reply.dataset.entryIndex = String(index);
  if (!entry.content && !entry.reasoning) {
    reply.className = 'entry assistant stream-status';
    reply.textContent = 'Connecting…';
    return reply;
  }
  reply.className = replyBubbleClass('entry assistant', entry);
  appendReasoning(reply, entry, openReasoning.has(String(index)));
  if (entry.content) {
    appendAnswer(reply, entry);
  }
  return reply;
}

/** Rebuilds the options of the session drop-down in place, so a background chat opening or closing
 * leaves the open chat and its composer mounted. */
function syncChatPicker(): void {
  if (!chatPicker || !activeChat) {
    return;
  }
  chatPicker.replaceChildren();
  const fresh = document.createElement('option');
  fresh.value = NEW_SESSION;
  fresh.textContent = 'New Session';
  chatPicker.append(fresh);
  for (const session of chatMirror.list()) {
    const option = document.createElement('option');
    option.value = session.id;
    option.textContent = session.title;
    chatPicker.append(option);
  }
  chatPicker.value = activeChat.id;
}

/** Renders one state change the engine pushed: the chats view on a list change, and the parts of
 * the open chat that the change touches. A streamed piece patches its item in place, so an open
 * disclosure and the composer never fight the stream renders. */
function onChatChange(change: MirrorChange): void {
  if (change.kind === 'reload' || change.kind === 'chat' || change.kind === 'closed') {
    // A chat that opened or closed also changes the sessions the retry pickers of the task tabs offer.
    renderOpenTabs('task', 'job');
    if (change.kind !== 'reload' && activeChat && chatPicker) {
      const current = chatMirror.byFileId(activeChat.id);
      if (current) {
        activeChat = current;
        syncChatPicker();
        if (change.kind === 'chat' && change.chatId === current.chatId) {
          renderChatScroll(current);
          renderTurnControls(current);
        }
        return;
      }
    }
    renderChats();
    return;
  }
  const chat = chatMirror.byChatId(change.chatId);
  if (!chat || chat.id !== activeChat?.id) {
    // A change of another chat moves nothing in an open chat. The session list and the session
    // drop-down name the titles, so they update on a meta change.
    if (chat && change.kind === 'meta') {
      if (activeChat) {
        renderChatTitle(chat);
      } else {
        renderChats();
      }
    }
    return;
  }
  if (change.kind === 'delta') {
    renderStreamed(chat, change.index, change.entry);
    return;
  }
  // A new entry opens the throttle of the streamed renders, so its first piece shows at once.
  clearStreamRender(change.chatId);
  if (change.kind === 'meta') {
    renderChatTitle(chat);
    renderChatScroll(chat);
    renderTurnControls(chat);
    return;
  }
  renderChatScroll(chat);
}

/** Renames the option of the open chat in the session drop-down, so a title change shows in place. */
function renderChatTitle(chat: ChatSessionDto): void {
  const option = chatPicker ? [...chatPicker.options].find((candidate) => candidate.value === chat.id) : undefined;
  if (option) {
    option.textContent = chat.title;
  }
}

/** Re-renders the message area of the open chat: its setup or its bound state, the card of the task
 * it waits for, and its entries. The area stays at its latest message while the user sat there, and
 * keeps its position while they scrolled up. */
function renderChatScroll(session: ChatSessionDto): void {
  const scroll = chatScroll;
  if (!scroll) {
    return;
  }
  const pinned = isPinnedToBottom(scroll);
  const top = scroll.scrollTop;
  scroll.replaceChildren();
  chatSetup = appendChatSetup(scroll, session);
  const task = waitingTask(session);
  if (task) {
    appendTaskCard(scroll, task);
  }
  appendEntries(scroll, session);
  // The permission bar stays the last element of the area, so the rebuild of the messages keeps it.
  if (chatPermissionBar) {
    scroll.append(chatPermissionBar);
  }
  setScrollTop(scroll, pinned ? scroll.scrollHeight : top);
}

/** Updates the composer for the turn state of the open chat: the Stop button shows while a turn
 * runs, and the placeholder names the optional message of a chat that waits for a task. */
function renderTurnControls(session: ChatSessionDto): void {
  if (chatStop) {
    chatStop.hidden = !session.running;
  }
  if (chatInput) {
    chatInput.placeholder = waitingTask(session) ? 'Message (optional)' : 'Message';
  }
}

/** Renders the pending permission asks at the end of the message area of the open chat, above the
 * composer, the way the chat tab of the workspace page does. The open chat shows the asks its own
 * agent turn made, as the shared permission cards. A bare source carries no owner, so it shows in
 * any chat rather than nowhere. The asks of the other chats and of the MCP host stay behind: the
 * bar names them, so a waiting ask is never invisible, and its button opens the events panel of
 * the rail. The area stays at its end while the user sat there, so the buttons of a card that
 * joined show at once. */
function renderPermissionBar(): void {
  const bar = chatPermissionBar;
  if (!bar) {
    return;
  }
  // The pin reads before the bar changes: a card that joins moves the end of the area.
  const scroll = chatScroll;
  const pinned = scroll ? isPinnedToBottom(scroll) : false;
  const chat = activeChat;
  const asks = state.permission.pending;
  // A chat tab holds the requests its own turn made. Non-agent sources (for example the MCP host)
  // stay behind the bar. The bare agent source carries no owner, so it shows in any chat.
  const mine = chat ?
    asks.filter((ask) => {
      if (!isChatAgentSource(ask.source)) {
        return false;
      }
      const owner = chatIdOfAgentSource(ask.source);
      return typeof owner !== 'number' || owner === chat.chatId;
    }) :
    [];
  // Keep already-mounted cards in place so concurrent permission pushes do not drop focus or an
  // explanation the user is typing beside Deny.
  const wantedIds = new Set(mine.map((ask) => ask.id));
  const existing = new Map<number, PermissionRequestElement>();
  for (const child of [...bar.children]) {
    if (child instanceof PermissionRequestElement && child.dataset.requestId) {
      const id = Number(child.dataset.requestId);
      if (wantedIds.has(id)) {
        existing.set(id, child);
        continue;
      }
    }
    child.remove();
  }
  for (const ask of mine) {
    if (!existing.has(ask.id)) {
      bar.append(permissionCard(ask));
    }
  }
  if (mine.length === 0 && asks.length > 0) {
    const notice = document.createElement('p');
    notice.className = 'permission-request-waiting';
    notice.textContent = 'A permission request waits elsewhere.';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'chat-open-events';
    open.textContent = 'Answer';
    open.addEventListener('click', () => {
      rail.open('events');
    });
    const row = document.createElement('div');
    row.className = 'permission-request-waiting-row';
    row.append(notice, open);
    bar.append(row);
  }
  bar.hidden = bar.childElementCount === 0;
  if (scroll && pinned) {
    setScrollTop(scroll, scroll.scrollHeight);
  }
}

/** Renders one streamed piece the engine pushed for the open chat. The renders stay throttled, so
 * a long stream does not thrash the message area, with a trailing render so a mid-stream pause
 * still shows the latest text. A missing item means the entry changed shape, for example a tool
 * call joined the reply: the area renders whole then. */
function renderStreamed(chat: ChatSessionDto, index: number, entry: CoreChatEntry): void {
  const now = Date.now();
  const elapsed = now - (streamRenders.get(chat.chatId) ?? 0);
  if (elapsed < STREAM_RENDER_INTERVAL) {
    if (!streamTimers.has(chat.chatId)) {
      const timer = window.setTimeout(() => {
        streamTimers.delete(chat.chatId);
        const current = chatMirror.byChatId(chat.chatId);
        const latest = current?.entries[index];
        if (current && current.id === activeChat?.id && latest) {
          renderStreamed(current, index, latest);
        }
      }, STREAM_RENDER_INTERVAL - elapsed);
      streamTimers.set(chat.chatId, timer);
    }
    return;
  }
  clearStreamRender(chat.chatId);
  streamRenders.set(chat.chatId, now);
  const scroll = chatScroll;
  if (!scroll) {
    return;
  }
  const pinned = isPinnedToBottom(scroll);
  const item = scroll.querySelector(`:scope > [data-entry-index="${String(index)}"]`);
  if (!(item instanceof HTMLElement)) {
    renderChatScroll(chat);
    return;
  }
  item.replaceWith(buildAssistantItem(index, entry));
  if (pinned) {
    setScrollTop(scroll, scroll.scrollHeight);
  }
}

/** Renders the open chat under the session drop-down: the message area with the permission bar at
 * its end, and the composer. The composer stays mounted from here on: the changes of the chat
 * re-render the message area alone, so a typed message and its focus survive a streamed reply. */
function renderActiveChat(view: HTMLElement, session: ChatSessionDto): void {
  // The open disclosures belong to one chat: another chat renders with every one closed.
  if (session.id !== disclosedChatId) {
    openReasoning.clear();
    promptOpen = false;
    disclosedChatId = session.id;
  }
  const card = document.createElement('div');
  card.className = 'chat-view';
  const scroll = document.createElement('div');
  scroll.className = 'chat-scroll';
  scroll.addEventListener('toggle', onDisclosureToggle, true);
  const bar = document.createElement('div');
  bar.className = 'permission-requests';
  const form = document.createElement('form');
  form.id = 'chat-send';
  const input = document.createElement('input');
  input.type = 'text';
  // Stop ends the running turn of the chat. The streamed part stays, and a notice lands.
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'chat-stop';
  stop.textContent = 'Stop';
  stop.addEventListener('click', () => {
    void api('/api/chat/stop', { method: 'POST', body: JSON.stringify({ fileId: session.id }) }).catch(showError);
  });
  const send = document.createElement('button');
  send.type = 'submit';
  send.textContent = 'Send';
  form.append(input, stop, send);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    // A chat that waits for a task sends without a message: the brief of the task is the message.
    if (text.length === 0 && !waitingTask(session)) {
      return;
    }
    input.value = '';
    // The first message of the chat carries the picks its setup card holds.
    const picks = {
      ...(chatSetup.provider ? { providerId: chatSetup.provider.value } : {}),
      ...(chatSetup.model ? { model: chatSetup.model.value } : {}),
      ...(chatSetup.prompt ? { systemPromptIds: chatSetup.prompt() } : {}),
    };
    // The engine pushes the message and the reply as they land: the stream renders them.
    void api('/api/chat/send', { method: 'POST', body: JSON.stringify({ fileId: session.id, text, ...picks }) }).catch(showError);
  });
  // The permission bar joins the message area at each render of the area (see `renderChatScroll`).
  // A long card fills the area then, and a scroll up reads the messages before it.
  card.append(scroll, form);
  view.append(card);
  chatScroll = scroll;
  chatPermissionBar = bar;
  chatInput = input;
  chatStop = stop;
  // The chat opens at its latest message, like the app.
  renderChatScroll(session);
  setScrollTop(scroll, scroll.scrollHeight);
  renderPermissionBar();
  renderTurnControls(session);
}

/** Shows one error on the line of the view that shows. The remote view holds its own error line,
 * because the status line of the login view stays hidden while the remote view shows. */
function showError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (remoteView && !remoteView.hidden) {
    showRemoteError(message);
    return;
  }
  if (loginStatus) {
    loginStatus.textContent = message;
  }
}

/** Shows one message on the error line of the remote view. The next message replaces the one the
 * line holds, and the line leaves on its own after `REMOTE_ERROR_MS`. */
function showRemoteError(message: string): void {
  if (!remoteError) {
    return;
  }
  if (remoteErrorTimer) {
    clearTimeout(remoteErrorTimer);
  }
  remoteError.textContent = message;
  remoteError.hidden = false;
  remoteErrorTimer = setTimeout(() => {
    remoteError.hidden = true;
    remoteErrorTimer = null;
  }, REMOTE_ERROR_MS);
}

/** Closes the error line of the remote view. */
function hideRemoteError(): void {
  if (remoteErrorTimer) {
    clearTimeout(remoteErrorTimer);
    remoteErrorTimer = null;
  }
  if (remoteError) {
    remoteError.hidden = true;
  }
}

remoteError?.addEventListener('click', hideRemoteError);

/** The scroll distance that flips the top bars, so a small drift keeps them. */
const BAR_SCROLL_DISTANCE = 8;

/** How long the top bars take to slide (the transition of the style sheet), with a margin. */
const BAR_MOTION_MILLISECONDS = 300;

/** The scroll container the last scroll event read, and the top position it read there. */
let lastScroller: HTMLElement | null = null;
let lastScrollTop = 0;

/** The time the top bars end their slide. */
let barMotionEnd = 0;

/** Slides the top bars up out of the view, or back in. */
function setTopHidden(hidden: boolean): void {
  if (document.body.classList.contains('top-hidden') !== hidden) {
    barMotionEnd = performance.now() + BAR_MOTION_MILLISECONDS;
  }
  document.body.classList.toggle('top-hidden', hidden);
}

/** Moves the scroll position of one container without the page reading it as a scroll of the
 * user: the top bars stay as they are, and a user scroll right after still moves them. */
function setScrollTop(element: HTMLElement, top: number): void {
  element.scrollTop = top;
  if (element === lastScroller) {
    lastScrollTop = element.scrollTop;
  }
}

/** Hides the top bars while a tab scrolls down, and shows them again while it scrolls up or
 * reaches its top. The scroll event does not bubble, so the capture phase on the remote view
 * hears every tab and the message area of the chat. Two kinds of event move no bar: the first
 * event of a container only sets the baseline, so a tab switch never counts as a scroll, and the
 * slide of the bars moves the scroll position of a view that sits at the end of its range. */
function onRemoteScroll(event: Event): void {
  const scroller = event.target;
  if (!(scroller instanceof HTMLElement)) {
    return;
  }
  const top = scroller.scrollTop;
  if (scroller !== lastScroller) {
    lastScroller = scroller;
  } else if (performance.now() >= barMotionEnd) {
    if (top <= 0 || top < lastScrollTop - BAR_SCROLL_DISTANCE) {
      setTopHidden(false);
    } else if (top > lastScrollTop + BAR_SCROLL_DISTANCE) {
      setTopHidden(true);
    }
  }
  lastScrollTop = top;
}
remoteView?.addEventListener('scroll', onRemoteScroll, { capture: true, passive: true });

// The heights of the two top bars stay in the variables of the page: the hidden state slides each
// bar up by its own height (see the style sheet).
for (const [selector, variable] of [
  ['header', '--bar-height'],
  ['main#remote nav', '--tabs-height'],
] as const) {
  const bar = document.querySelector<HTMLElement>(selector);
  if (!bar) {
    continue;
  }
  const measure = (): void => {
    document.documentElement.style.setProperty(variable, `${bar.getBoundingClientRect().height}px`);
  };
  new ResizeObserver(measure).observe(bar);
}

/** Shows one tab of the strip: the chats tab, or a tab a rail row opened. The bars return with every
 * tab switch. */
function showTab(id: string): void {
  activeTabId = id;
  for (const button of document.querySelectorAll<HTMLButtonElement>('nav .chat-tab')) {
    button.classList.toggle('active', id === CHATS_TAB);
  }
  for (const tab of openTabs) {
    tab.group.classList.toggle('active', id === tab.id);
    if (id === tab.id) {
      // A tab past the scroll edge of the strip comes into view, like the chat tabs of the app.
      tab.group.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  for (const section of document.querySelectorAll<HTMLElement>('main#remote > section')) {
    section.hidden = section.id !== `view-${id}`;
  }
  setTopHidden(false);
}

// The chats tab of the strip. The tabs a rail row opened wire their own click at their creation.
for (const button of document.querySelectorAll<HTMLButtonElement>('nav .chat-tab')) {
  button.addEventListener('click', () => {
    showTab(CHATS_TAB);
  });
}

// The login form: the token first, the password as the fallback.
loginForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = loginToken?.value.trim() ?? '';
  const password = loginPassword?.value ?? '';
  const body = token.length > 0 ? { token } : { password };
  try {
    const response = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const answer = (await response.json()) as { ok: boolean; session?: string };
    if (!answer.ok || typeof answer.session !== 'string') {
      if (loginStatus) {
        loginStatus.textContent = 'The credential was refused.';
      }
      return;
    }
    bearer = answer.session;
    localStorage.setItem(STORAGE_KEY, bearer);
    await enterRemote();
  } catch (error) {
    showError(error);
  }
});

// The tool cards of the chats and the JSON viewer of their results need their elements, and so do
// the permission cards of the chats and of the approval tabs: the elements register before the first render.
JsonViewerElement.define();
PermissionRequestElement.define();

// The settings of the remote client: the gear opens its panel from the first tap, the panel draws
// the state of the page before the stream connects, and the stored option applies before the first
// file tab opens. The calls stand after the declarations they read, so none of them reads a
// constant before its initialization.
remoteSettingsButton?.addEventListener('click', toggleSettingsPanel);
applyClientOptions(readClientOptions());
renderSettingsPanel();

// The theme the server named last paints the page before the state reads. The state confirms it, or names another theme.
const storedTheme = readStoredTheme();
if (storedTheme) {
  applyTheme(storedTheme);
}

// The boot: the fragment token pairs at once, a stored bearer tries the stream.
void (async () => {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const fragmentToken = fragment.get('token');
  if (fragmentToken) {
    localStorage.setItem(STORAGE_KEY, fragmentToken);
    window.history.replaceState(null, '', window.location.pathname);
    bearer = fragmentToken;
    await enterRemote();
    return;
  }
  const stored = localStorage.getItem(STORAGE_KEY);
  if (stored) {
    bearer = stored;
    await enterRemote();
    return;
  }
  showLogin();
})();
