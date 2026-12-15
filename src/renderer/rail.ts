/**
 * The left rail of the workspace window: a strip of section icons beside the open panel. Every
 * panel lists its rows as cards (`src/renderer/rail-cards/`): a status pill, the time, the title,
 * and the facts of the row. The events panel lists three sources in one feed: the permission
 * requests of the gate, the patch proposals of the write tool, and the task records. A request
 * waits as a pending card until the approval card of its tab resolves it, and a patch waits until
 * the user reviews it. A pending approval card click activates the tab that holds the card, and a
 * patch card click opens its review in the center workspace. The files panel lists the workspace
 * directory as a read-only tree with lazy folder expansion. The tasks panel lists the task records
 * in three groups: the records that wait for the user, the live records, and the settles. A card
 * click opens the task board on its record. The right click of a draft cancels it or dispatches it
 * onto a picked session, and the footer link opens the board plain. The schedule panel lists the
 * scheduled jobs: a job whose latest record waits for the user pins to the top, a card click opens
 * the task board on that record, and the right click offers the pause, the resume, and the
 * removal. An icon click on the open section minimizes the rail to the strip, and any icon click
 * opens its section again.
 */

import type { PermissionGate, PermissionRequestInfo } from './permission-gate.js';
import { showContextMenu, type ContextMenuItem } from './context-menu.js';
import { requireElement } from './dom.js';
import { joinPath, listDirectoryNames, realPath, statPath } from './file-system.js';
import { patchCounts, patchWaitsForReview, type PatchRecord, type PatchStore } from './patch-store.js';
import { TASK_PRIORITY_DEFAULT, taskIsLive, type TaskRecord } from '../shared/tasks.js';
import type { JobRecord } from '../shared/jobs.js';
import { chatIdOfAgentSource, pathAccessMode, type PathRule, type PathRuleMode } from '../shared/permissions.js';
import { isAbsolutePath, workspacePathSegments } from '../shared/workspace.js';
import { createAccessIndicator, createIcon, fileIconKind, type IconName } from './icons.js';
import { translateMessage } from './locale/index.js';
import type { JobStore } from './job-store.js';
import { jobLatestRecord, jobScheduleLabel, taskBlockerLabels, type TaskBoardDeps } from './task-board.js';
import type { TaskStore } from './task-store.js';
import {
  approvalTone,
  buildRailCard,
  buildRailGroup,
  nestTaskTree,
  patchTone,
  railTime,
  railTimeTitle,
  taskState,
  taskTone,
  type RailCard,
  type RailChip,
  type RailFacts,
  type RailKind,
  type RailState,
  type RailTone,
} from './rail-cards/card.js';

/** The dependencies the rail works with. The three session callbacks are the ones of the task
 * board, so the right click of a draft dispatches the way the board does. */
export interface RailDeps extends Pick<TaskBoardDeps, 'dispatch' | 'openTaskChat' | 'sessions'> {
  /** The permission gate whose pending requests feed the events tab. Null before one exists. */
  readonly gate: PermissionGate | null;
  /** The absolute path of the workspace directory, the root of the files tree. */
  readonly workspacePath: string;
  /** Activates the tab that owns one pending request source. */
  readonly openTab: (source: string | null) => void;
  /** The patch store whose records feed the events tab as the second source. Null before it loads. */
  readonly patchStore: PatchStore | null;
  /** Opens the review of one patch in the center workspace. The flag opens it in its own tab. */
  readonly openPatch: (id: number, separateTab: boolean) => void;
  /** The task store whose records feed the events tab and the tasks panel. Null before it loads. */
  readonly taskStore: TaskStore | null;
  /** The job store whose jobs feed the schedule panel. Null before it loads. */
  readonly jobStore: JobStore | null;
  /** Opens the task board in the center workspace. The id focuses one record in its edit form. */
  readonly openTaskBoard: (id: string | null) => void;
  /** Opens one file of the tree in the editor view. The flag opens it in its own tab. */
  readonly openFile: (path: string, separateTab: boolean) => void;
  /** Reads the configured known paths from settings, listed after the Workspace root in the files tree.
   * When set, the tree waits for the first `refreshFiles()`, so that call runs after the rules load. */
  readonly knownPaths?: () => readonly PathRule[];
}

/** One row of the events feed: one approval request, one patch proposal, or a task record. The
 * schedule panel builds its job rows through the same shape. */
interface RailEvent {
  readonly id: number | string;
  readonly kind: RailKind;
  /** What the card of the row shows beside its pill. */
  facts: RailFacts;
  /** The epoch time the row last changed, so every source sorts together. */
  readonly sortTime: number;
  state: RailState;
  /** The tone and the label of the pill, which name the state of the row. */
  tone: RailTone;
  status: string;
}

/** The outcome of one approval row. Null while the request waits. */
type ApprovalOutcome = 'approved' | 'denied' | 'resolved' | null;

/** One lazy folder of the files tree. */
interface TreeFolder {
  readonly children: HTMLElement;
  loaded: boolean;
  open: boolean;
}

/** Reads the tip of one card: the whole title over the action of the card, because the card cuts
 * a long title. */
function tipOf(title: string, action: string): string {
  return `${title}\n${action}`;
}

/** Reads the card of one feed row: its pill and the facts of its card. */
function cardOf(event: RailEvent): RailCard {
  return { kind: event.kind, state: event.state, tone: event.tone, status: event.status, ...event.facts };
}

/** Reads the pill of one approval from its outcome: a request that waits is an approval, and an
 * answered request reads its outcome. */
function approvalPill(outcome: ApprovalOutcome): { readonly tone: RailTone; readonly status: string } {
  const key = outcome === 'approved' ? 'approved' : outcome === 'denied' ? 'approvalDenied' : outcome ? 'resolved' : 'approval';
  return { tone: approvalTone(outcome), status: translateMessage('rail', key) };
}

/** Reads one pending request as a feed row: the action over the target, the principal as the
 * origin, and the source that asked as a chip. A chat agent source names its chat. */
function approvalEvent(request: PermissionRequestInfo): RailEvent {
  const arrived = Date.now();
  const chat = chatIdOfAgentSource(request.source);
  const chips: RailChip[] = [];
  if (request.source) {
    chips.push({
      text: chat ? translateMessage('rail', 'sourceChat', { id: String(chat) }) : request.source,
      title: translateMessage('rail', 'sourceTitle'),
    });
  }
  const title = `${request.action} — ${request.target}`;
  return {
    id: request.id,
    kind: 'approval',
    facts: {
      title,
      tip: tipOf(title, translateMessage('rail', 'approvalRowTitle')),
      time: railTime(arrived),
      timeTitle: railTimeTitle(arrived),
      origin: request.principal,
      chips,
    },
    sortTime: arrived,
    state: 'pending',
    ...approvalPill(null),
  };
}

/** Settles one approval row of the feed with its outcome: the pill of the row names the outcome,
 * and the tip drops the open hint because a settled approval opens nothing here. */
function settleApproval(event: RailEvent, outcome: Exclude<ApprovalOutcome, null>): void {
  event.state = 'completed';
  event.tone = approvalTone(outcome);
  event.status = approvalPill(outcome).status;
  event.facts = { ...event.facts, tip: event.facts.title };
}

/** The dictionary entry of the pill of one patch, under `rail`, by patch state. A pending patch
 * asks for the review, a conflict names itself, and a settled patch reads its outcome. */
const PATCH_PILL_KEYS: Readonly<Record<string, string>> = {
  pending: 'patch',
  conflicted: 'conflict',
  applied: 'applied',
  dismissed: 'dismissed',
  denied: 'patchDenied',
};

/** Reads the pill of one patch from its state. */
function patchPill(state: string): { readonly tone: RailTone; readonly status: string } {
  return { tone: patchTone(state), status: translateMessage('rail', PATCH_PILL_KEYS[state] ?? 'patchDenied') };
}

/** The dictionary entry of the chip of one patch change, under `rail`. An edit carries no chip:
 * its line counts say it. */
const CHANGE_CHIP_KEYS: Readonly<Record<string, string>> = {
  create: 'changeCreate',
  copy: 'changeCopy',
  delete: 'changeDelete',
  move: 'changeMove',
};

/** Reads one patch record as a feed row: the file as the title, the task the patch groups under
 * as the origin, the change as its first chip, and the lines it adds and removes as chips. A move
 * titles with both of its names. */
function patchEvent(record: PatchRecord, task: { readonly title: string } | undefined): RailEvent {
  const counts = patchCounts(record.patch);
  const waiting = patchWaitsForReview(record.state);
  const stamp = record.resolvedAt ?? record.createdAt;
  const file = record.path.split('/').at(-1) ?? record.path;
  const movedTo = record.change === 'move' && record.target ? record.target : null;
  const subject = movedTo ? `${record.path} → ${movedTo}` : record.path;
  const chips: RailChip[] = [];
  const changeKey = CHANGE_CHIP_KEYS[record.change];
  if (changeKey) {
    chips.push({
      text: translateMessage('rail', changeKey),
      title: translateMessage('rail', `${changeKey}Title`, { target: movedTo ?? '', source: record.target ?? '' }),
    });
  }
  if (counts.added > 0) {
    chips.push({
      text: `+${counts.added}`,
      tone: 'done',
      title: translateMessage('rail', 'linesAdded', { count: String(counts.added) }),
    });
  }
  if (counts.removed > 0) {
    chips.push({
      text: `-${counts.removed}`,
      tone: 'failed',
      title: translateMessage('rail', 'linesRemoved', { count: String(counts.removed) }),
    });
  }
  const hint = translateMessage(
    'rail',
    !waiting ? 'patchRowTitleResolved' : record.state === 'conflicted' ? 'patchRowTitleConflict' : 'patchRowTitle',
  );
  return {
    id: record.id,
    kind: 'patch',
    facts: {
      title: movedTo ? `${file} → ${movedTo.split('/').at(-1) ?? movedTo}` : file,
      tip: tipOf(subject, hint),
      time: railTime(stamp),
      timeTitle: railTimeTitle(stamp),
      origin: task?.title ?? translateMessage('rail', 'noTask'),
      chips,
    },
    sortTime: Date.parse(stamp) || Date.parse(record.createdAt) || 0,
    state: waiting ? 'pending' : 'completed',
    ...patchPill(record.state),
  };
}

/** Reads the pill of one job: the record of its latest fire waits for the user, the job waits its
 * next fire, or the job paused or ended. */
function jobPill(job: JobRecord, waits: boolean): { readonly tone: RailTone; readonly status: string } {
  const live = job.enabled && job.nextRunAt;
  const key = waits ? 'jobStateReview' : !job.enabled ? 'jobStatePaused' : live ? 'jobStateScheduled' : 'jobStateEnded';
  return { tone: waits ? 'waiting' : live ? 'active' : 'quiet', status: translateMessage('tasks', key) };
}

/** Reads the sort rank of one feed row: a waiting row pins to the top, a live row follows, and a
 * settle ends the feed. */
function rankOf(event: RailEvent): number {
  return event.state === 'pending' ? 0 : event.state === 'live' ? 1 : 2;
}

/** Sorts the feed rows: the waiting rows first, oldest first, so nothing that needs an answer
 * sinks under the history, then the live rows, then the settles, newest first. */
function sortFeed(left: RailEvent, right: RailEvent): number {
  const order = rankOf(left) - rankOf(right);
  if (order !== 0) {
    return order;
  }
  return rankOf(left) === 2 ? right.sortTime - left.sortTime : left.sortTime - right.sortTime;
}

/** The groups of the tasks panel, in display order. Each one takes the rows of one feed state, so
 * a record that waits for the user never sinks under the live work. */
const TASK_GROUPS: readonly {
  readonly state: RailState;
  readonly labelKey: 'groupAction' | 'groupLive' | 'groupSettled';
}[] = [
  { state: 'pending', labelKey: 'groupAction' },
  { state: 'live', labelKey: 'groupLive' },
  { state: 'completed', labelKey: 'groupSettled' },
];

/** Reads the origin line of one task card: the user, the agent of a top record, or the child of
 * another record, named by the title of its parent. A child record always comes from an agent, so
 * the line names its parent alone. A parent that left the store reads by the short id. */
function taskOrigin(task: TaskRecord, records: readonly TaskRecord[]): string {
  if (task.origin === 'user') {
    return translateMessage('tasks', 'originUser');
  }
  if (task.parentTaskId) {
    const parent = records.find((record) => record.id === task.parentTaskId)?.title ?? task.parentTaskId.slice(0, 8);
    return translateMessage('tasks', 'originChild', { parent });
  }
  return translateMessage('tasks', 'originAgent');
}

/** Reads the chips of one task card: the category of the record, its place in the queue off the
 * default, and the share of its checklist a proof met. */
function taskChips(task: TaskRecord): RailChip[] {
  const chips: RailChip[] = [];
  if (task.category) {
    chips.push({ text: task.category, title: translateMessage('tasks', 'fieldLabelCategory') });
  }
  if (task.priority !== TASK_PRIORITY_DEFAULT) {
    chips.push({
      text: translateMessage('tasks', 'priorityChip', { priority: String(task.priority) }),
      title: translateMessage('tasks', 'createPriorityTitle'),
    });
  }
  if (task.goals.length > 0) {
    const met = String(task.goals.filter((goal) => goal.met).length);
    const total = String(task.goals.length);
    chips.push({
      text: translateMessage('tasks', 'goalsChip', { met, total }),
      title: translateMessage('tasks', 'goalsChipTitle', { met, total }),
    });
  }
  return chips;
}

/** Reads one task record as a row, for the events tab and the tasks panel. The time reads the
 * settle, else the dispatch, else the create. A record that waits on its blockers names each one. */
function taskEvent(task: TaskRecord, records: readonly TaskRecord[]): RailEvent {
  const stamp = task.settledAt ?? task.dispatchedAt ?? task.createdAt;
  const blockers = taskBlockerLabels(task, records);
  return {
    id: task.id,
    kind: 'task',
    facts: {
      title: task.title,
      tip: tipOf(task.title, translateMessage('tasks', 'railRowTitle')),
      time: railTime(stamp),
      timeTitle: railTimeTitle(stamp),
      origin: taskOrigin(task, records),
      chips: taskChips(task),
      ...(blockers.length > 0 ?
        { blockers: { label: translateMessage('tasks', 'blockersLabel'), names: blockers } } :
        {}),
    },
    sortTime: Date.parse(stamp) || 0,
    state: taskState(task.status),
    tone: taskTone(task.status),
    status: translateMessage('tasks', 'status', task.status),
  };
}

/** Drives the left rail. */
export class AppRail {
  private readonly deps: RailDeps;
  private readonly tabButtons = new Map<string, HTMLButtonElement>();
  private readonly panels = new Map<string, HTMLElement>();
  private readonly column: HTMLElement;
  private readonly eventList: HTMLElement;
  private readonly eventCount: HTMLElement;
  private readonly fileTree: HTMLElement;
  private readonly taskList: HTMLElement;
  private readonly taskCount: HTMLElement;
  private readonly scheduleList: HTMLElement;
  private readonly scheduleCount: HTMLElement;
  private activeTab: string | null = null;
  private minimized = false;
  private openWidth = '';
  private filter: 'all' | 'pending' | 'completed' = 'all';
  private readonly events: RailEvent[] = [];
  /** The paths of the folders the user opened, as the tree spells them. A rebuild of the tree opens them again. */
  private readonly openFolders = new Set<string>();
  private fileTreeGeneration = 0;

  /**
   * @param deps The gate, the workspace path, and the tab activation callback.
   */
  constructor(deps: RailDeps) {
    this.deps = deps;
    for (const button of document.querySelectorAll<HTMLButtonElement>('.rail-tab')) {
      const tab = button.dataset.railTab;
      if (tab) {
        this.tabButtons.set(tab, button);
      }
    }
    for (const panel of document.querySelectorAll<HTMLElement>('.rail-panel')) {
      const name = panel.dataset.railPanel;
      if (name) {
        this.panels.set(name, panel);
      }
    }
    for (const [name, button] of this.tabButtons) {
      if (button.classList.contains('active')) {
        this.activeTab = name;
      }
    }
    this.column = requireElement<HTMLElement>('#rail-left');
    this.eventList = requireElement<HTMLElement>('#rail-event-list');
    this.eventCount = requireElement<HTMLElement>('#rail-event-count');
    this.fileTree = requireElement<HTMLElement>('#rail-file-tree');
    this.taskList = requireElement<HTMLElement>('#rail-task-list');
    this.taskCount = requireElement<HTMLElement>('#rail-task-count');
    this.scheduleList = requireElement<HTMLElement>('#rail-schedule-list');
    this.scheduleCount = requireElement<HTMLElement>('#rail-schedule-count');
  }

  /**
   * Wires the tab switches, the filters, the gate subscription, and the tree root.
   * Call after the gate finished its lazy rule load, so the first snapshot reads the truth.
   */
  start(): void {
    for (const [name, button] of this.tabButtons) {
      button.addEventListener('click', () => {
        this.activate(name);
      });
    }
    for (const chip of document.querySelectorAll<HTMLButtonElement>('.rail-chip')) {
      const value = chip.dataset.railFilter;
      if (value !== 'all' && value !== 'pending' && value !== 'completed') {
        continue;
      }
      chip.addEventListener('click', () => {
        this.filter = value;
        this.renderFilters();
        this.renderEvents();
      });
    }
    requireElement<HTMLButtonElement>('#rail-task-open').addEventListener('click', () => {
      this.deps.openTaskBoard(null);
    });
    // The jobs are created in the create form of the task board, so the footer link opens that board.
    requireElement<HTMLButtonElement>('#rail-schedule-open').addEventListener('click', () => {
      this.deps.openTaskBoard(null);
    });
    requireElement<HTMLButtonElement>('#rail-event-clear').addEventListener('click', () => {
      for (let index = this.events.length - 1; index >= 0; index -= 1) {
        const event = this.events[index];
        if (event?.state === 'completed') {
          this.events.splice(index, 1);
        }
      }
      // One clear serves both sources: the completed approvals drop from the feed, and the
      // resolved patch records delete from the workspace folder.
      void this.deps.patchStore?.clearResolved();
      this.renderEvents();
    });
    this.deps.gate?.subscribe(() => {
      this.syncPending();
    });
    this.deps.patchStore?.subscribe(() => {
      this.renderEvents();
    });
    this.deps.taskStore?.subscribe(() => {
      this.renderEvents();
      this.renderTasks();
      // The rows of the schedule panel read the records of the latest fires.
      this.renderSchedule();
    });
    this.deps.jobStore?.subscribe(() => {
      this.renderSchedule();
    });
    this.syncPending();
    this.renderTasks();
    this.renderSchedule();
    // The tree waits for the first `refreshFiles()` when the deps list the known paths, so the rules
    // are loaded before it builds. Without them it builds here.
    if (!this.deps.knownPaths) {
      void this.mountRoots();
    }
  }

  /** Rebuilds the files tree from the Workspace root and the configured known paths. */
  refreshFiles(): void {
    void this.mountRoots();
  }

  /** Records the outcome of one request the approval card of a tab resolved. */
  noteResolution(id: number, approve: boolean): void {
    const event = this.events.find((candidate) => candidate.id === id);
    if (!event || event.state === 'completed') {
      return;
    }
    settleApproval(event, approve ? 'approved' : 'denied');
    this.renderEvents();
  }

  /** Reads the pending requests of the gate into the feed: new ids join as pending, missing ids complete. */
  private syncPending(): void {
    const pending = this.deps.gate?.pendingRequests() ?? [];
    const live = new Set(pending.map((request) => request.id));
    for (const event of this.events) {
      if (event.state === 'pending' && typeof event.id === 'number' && !live.has(event.id)) {
        // The request left the queue outside the rail, for example through a rule change.
        settleApproval(event, 'resolved');
      }
    }
    for (const request of pending) {
      if (this.events.some((event) => event.id === request.id && event.kind === 'approval')) {
        continue;
      }
      this.events.unshift(approvalEvent(request));
    }
    this.renderEvents();
  }

  /** Reads the patch records of the store as feed rows, the second source of the events tab. */
  private patchRows(): RailEvent[] {
    const store = this.deps.patchStore;
    if (!store) {
      return [];
    }
    const tasks = new Map(store.listTasks().map((task) => [task.id, task]));
    return store.listPatches().map((record) =>
      patchEvent(record, record.taskId ? tasks.get(record.taskId) : undefined),
    );
  }

  /** Reads the task records of the store as rows, for the events tab and the tasks panel. */
  private taskRows(): { readonly event: RailEvent; readonly task: TaskRecord }[] {
    const store = this.deps.taskStore;
    if (!store) {
      return [];
    }
    const records = store.list();
    return records.map((task) => ({ task, event: taskEvent(task, records) }));
  }

  /** Handles one icon click: switches the section, or minimizes the rail when the section is open. */
  private activate(name: string): void {
    if (!this.minimized && this.activeTab === name) {
      this.minimize();
      return;
    }
    this.showTab(name);
  }

  /** Shrinks the rail to the icon strip and hides the panels. No icon reads active while none shows. */
  private minimize(): void {
    this.minimized = true;
    this.openWidth = this.column.style.width;
    this.column.style.width = '';
    this.column.classList.add('minimized');
    for (const button of this.tabButtons.values()) {
      button.classList.remove('active');
    }
  }

  /** Shows one rail section, and restores the rail width after a minimize. */
  private showTab(name: string): void {
    this.activeTab = name;
    if (this.minimized) {
      this.minimized = false;
      this.column.classList.remove('minimized');
      this.column.style.width = this.openWidth;
    }
    for (const [tab, button] of this.tabButtons) {
      button.classList.toggle('active', tab === name);
    }
    for (const [panel, element] of this.panels) {
      element.hidden = panel !== name;
    }
  }

  /** Re-renders the filter chips from the active filter. */
  private renderFilters(): void {
    for (const chip of document.querySelectorAll<HTMLButtonElement>('.rail-chip')) {
      chip.classList.toggle('active', chip.dataset.railFilter === this.filter);
    }
  }

  /** Reads the action of one feed card. A pending approval opens the tab that holds its card, a
   * task opens the board, and a patch opens its review: the CTRL key opens that review in its own
   * tab. A settled approval opens nothing. */
  private feedAction(event: RailEvent): ((click: MouseEvent) => void) | undefined {
    if (event.kind === 'approval') {
      if (event.state !== 'pending') {
        return undefined;
      }
      return () => {
        const request = this.deps.gate?.pendingRequests().find((candidate) => candidate.id === event.id);
        if (request) {
          this.deps.openTab(request.source);
        }
      };
    }
    // Every task card opens the board, which carries the dispatch and the review actions.
    if (event.kind === 'task') {
      return () => {
        this.deps.openTaskBoard(String(event.id));
      };
    }
    if (event.kind !== 'patch' || typeof event.id !== 'number') {
      return undefined;
    }
    const id = event.id;
    return (click) => {
      this.deps.openPatch(id, click.ctrlKey);
    };
  }

  /** Wires the right click of one feed card: a patch record deletes, and a settled approval card
   * leaves the feed. A waiting approval card answers no deletion, so it opens no menu. */
  private wireFeedMenu(row: HTMLElement, event: RailEvent): void {
    if (event.kind === 'patch') {
      row.addEventListener('contextmenu', (menu) => {
        menu.preventDefault();
        showContextMenu(menu.clientX, menu.clientY, [
          {
            label: translateMessage('rail', 'deletePatch'),
            danger: true,
            title: translateMessage('rail', 'deletePatchTitle'),
            run: () => {
              if (typeof event.id === 'number') {
                void this.deps.patchStore?.deletePatch(event.id);
              }
            },
          },
        ]);
      });
      return;
    }
    if (event.kind !== 'approval' || event.state !== 'completed') {
      return;
    }
    row.addEventListener('contextmenu', (menu) => {
      menu.preventDefault();
      showContextMenu(menu.clientX, menu.clientY, [
        {
          label: translateMessage('rail', 'deleteEvent'),
          danger: true,
          run: () => {
            const index = this.events.findIndex((candidate) => candidate.id === event.id && candidate.kind === 'approval');
            if (index >= 0) {
              this.events.splice(index, 1);
              this.renderEvents();
            }
          },
        },
      ]);
    });
  }

  /** Re-renders the events feed and the pending count. The waiting cards pin to the top, oldest
   * first, so nothing that needs an answer sinks under the history. The live task cards follow,
   * then the settled cards, newest first. */
  private renderEvents(): void {
    this.eventList.replaceChildren();
    const merged = [...this.events, ...this.patchRows(), ...this.taskRows().map((row) => row.event)].sort(sortFeed);
    const visible = merged.filter((event) =>
      this.filter === 'all' ? true : this.filter === 'pending' ? event.state === 'pending' : event.state === 'completed',
    );
    for (const event of visible) {
      const row = buildRailCard(cardOf(event), this.feedAction(event));
      this.wireFeedMenu(row, event);
      this.eventList.append(row);
    }
    if (visible.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'rail-empty';
      empty.textContent = translateMessage(
        'rail',
        this.filter === 'pending' ? 'emptyPending' : this.filter === 'completed' ? 'emptyCompleted' : 'emptyAll',
      );
      this.eventList.append(empty);
    }
    const pendingCount = merged.filter((event) => event.state === 'pending').length;
    this.eventCount.textContent = translateMessage('rail', 'pendingCount', { count: String(pendingCount) });
  }

  /** Renders the tasks panel in three groups: the records that wait for the user, then the live
   * records, then the settles. A family of records lists as one tree, so each child sits under its
   * parent, and the family takes the group of its most urgent member. The heading counts the
   * families of its group. Every card opens the task board on its record. The right click of a
   * draft cancels it or dispatches it, and the right click of a settle offers its removal. */
  private renderTasks(): void {
    this.taskList.replaceChildren();
    const nodes = nestTaskTree(
      this.taskRows().map(({ task, event }) => ({
        id: task.id,
        parentTaskId: task.parentTaskId,
        sortTime: event.sortTime,
        state: event.state,
        task,
        event,
      })),
      (left, right) => sortFeed(left.event, right.event),
    );
    for (const group of TASK_GROUPS) {
      const members = nodes.filter((node) => node.familyState === group.state);
      if (members.length === 0) {
        continue;
      }
      const families = members.filter((node) => node.depth === 0).length;
      const section = buildRailGroup(
        translateMessage('tasks', 'groupHeading', {
          label: translateMessage('tasks', group.labelKey),
          count: String(families),
        }),
      );
      for (const { row, depth } of members) {
        section.append(this.buildTaskCard(row.event, row.task, depth));
      }
      this.taskList.append(section);
    }
    if (nodes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'rail-empty';
      empty.textContent = translateMessage('tasks', 'railEmpty');
      this.taskList.append(empty);
    }
    // The count names the reviews and the open questions, because both wait for the user.
    const records = this.deps.taskStore?.list() ?? [];
    const reviews = records.filter((task) => task.status === 'review').length;
    const questions = records.filter((task) => task.status === 'blocked').length;
    this.taskCount.textContent =
      [
        reviews > 0 ? (reviews === 1 ? '1 in review' : `${reviews} in review`) : '',
        questions > 0 ? (questions === 1 ? '1 to answer' : `${questions} to answer`) : '',
      ].filter(Boolean).join(', ') || '0 in review';
  }

  /** Builds one card of the tasks panel. A child card indents by its depth under its parent, and it
   * names no parent again: the indent says it. A draft cancels or dispatches through its right
   * click, and a settle deletes through its own. */
  private buildTaskCard(event: RailEvent, task: TaskRecord, depth: number): HTMLElement {
    const row = buildRailCard(
      // An empty origin builds no origin text.
      depth > 0 ? { ...cardOf(event), origin: '' } : cardOf(event),
      () => {
        this.deps.openTaskBoard(task.id);
      },
      depth,
    );
    if (task.status === 'draft' || !taskIsLive(task.status)) {
      row.addEventListener('contextmenu', (menu) => {
        menu.preventDefault();
        showContextMenu(menu.clientX, menu.clientY, this.taskMenuItems(task));
      });
    }
    return row;
  }

  /** Reads the entries of the right click of one task row, at the moment of the click. A draft
   * dispatches onto a new chat that waits for it, or onto a picked session, and it cancels. A
   * settle offers its removal. Any other record opens no menu. */
  private taskMenuItems(task: TaskRecord): ContextMenuItem[] {
    if (task.status === 'draft') {
      return [
        {
          label: translateMessage('tasks', 'dispatch'),
          title: translateMessage('tasks', 'dispatchTitle'),
          children: [
            {
              label: translateMessage('tasks', 'sessionNew'),
              title: translateMessage('tasks', 'sessionNewTitle'),
              run: () => {
                this.deps.openTaskChat(task.id);
              },
            },
            ...this.deps.sessions().map((session) => ({
              label: session.title,
              title: translateMessage('tasks', 'dispatchSessionTitle'),
              run: () => {
                this.deps.dispatch(task.id, 'session', session.fileId);
              },
            })),
          ],
        },
        {
          label: translateMessage('tasks', 'cancel'),
          title: translateMessage('tasks', 'cancelDraftTitle'),
          danger: true,
          run: () => {
            void this.deps.taskStore?.cancel(task.id, null);
          },
        },
      ];
    }
    if (taskIsLive(task.status)) {
      return [];
    }
    return [
      {
        label: translateMessage('tasks', 'recordRemove'),
        danger: true,
        title: translateMessage('tasks', 'recordRemoveTitle'),
        run: () => {
          void this.deps.taskStore?.remove(task.id);
        },
      },
    ];
  }

  /** Renders the schedule panel and the waiting count. A job whose latest record waits for the user
   * pins to the top, then the jobs with a next fire, then the paused jobs and the jobs that ended.
   * A row click opens the task board on the record of the latest fire, and the right click offers
   * the pause, the resume, and the removal. */
  private renderSchedule(): void {
    this.scheduleList.replaceChildren();
    const jobs = this.deps.jobStore?.list() ?? [];
    const rows: { readonly event: RailEvent; readonly job: JobRecord }[] = [];
    for (const job of jobs) {
      const record = this.deps.taskStore ? jobLatestRecord(job, this.deps.taskStore) : null;
      // A review and a question of a session both wait for the user.
      const waits = record?.status === 'review' || record?.status === 'blocked';
      const live = job.enabled && job.nextRunAt;
      const chips: RailChip[] = [];
      if (job.lastError) {
        chips.push({
          text: translateMessage('tasks', 'jobFailedChip'),
          tone: 'failed',
          title: translateMessage('tasks', 'jobFailed'),
        });
      }
      // The time reads the next fire, or the last one of a job that holds no next fire.
      const instant = job.nextRunAt ?? job.lastRunAt;
      rows.push({
        job,
        event: {
          id: job.id,
          kind: 'job',
          facts: {
            title: job.title,
            tip: tipOf(job.title, translateMessage('tasks', 'jobRowTitle')),
            ...(instant ? { time: railTime(instant), timeTitle: railTimeTitle(instant) } : { time: '' }),
            origin: jobScheduleLabel(job.schedule),
            chips,
          },
          sortTime: Date.parse(instant ?? job.createdAt) || 0,
          state: waits ? 'pending' : live ? 'live' : 'completed',
          ...jobPill(job, waits),
        },
      });
    }
    rows.sort((left, right) => sortFeed(left.event, right.event));
    for (const { event, job } of rows) {
      const row = buildRailCard(cardOf(event), () => {
        const record = this.deps.taskStore ? jobLatestRecord(job, this.deps.taskStore) : null;
        this.deps.openTaskBoard(record?.id ?? null);
      });
      row.addEventListener('contextmenu', (menu) => {
        menu.preventDefault();
        showContextMenu(menu.clientX, menu.clientY, [
          {
            label: translateMessage('tasks', job.enabled ? 'jobPause' : 'jobResume'),
            run: () => {
              void this.deps.jobStore?.setEnabled(job.id, !job.enabled);
            },
          },
          {
            label: translateMessage('tasks', 'jobRemove'),
            danger: true,
            title: translateMessage('tasks', 'jobRemoveTitle'),
            run: () => {
              void this.deps.jobStore?.remove(job.id);
            },
          },
        ]);
      });
      this.scheduleList.append(row);
    }
    if (rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'rail-empty';
      empty.textContent = translateMessage('tasks', 'jobEmpty');
      this.scheduleList.append(empty);
    }
    // The count names the jobs whose latest record waits for the user.
    const waiting = rows.filter((row) => row.event.state === 'pending').length;
    this.scheduleCount.textContent = translateMessage(
      'tasks',
      waiting === 0 ? 'jobNoneWaiting' : waiting === 1 ? 'jobWaitingOne' : 'jobWaitingCount',
      { count: String(waiting) },
    );
  }

  /** Mounts the top-level roots of the files tree: the Workspace folder first, expanded, followed by
   * each configured known path from settings. Every root row carries the access level of the agent
   * on it. The roots compare by their real paths, the way the file routes of the remote server list
   * them, and the modes read the real paths, the way the agent tools match them. Every known path
   * resolves before the tree changes, and the rows land in one pass, so two runs that overlap never
   * both append to the same tree. The folders the user opened open again. */
  private async mountRoots(): Promise<void> {
    const generation = (this.fileTreeGeneration += 1);
    const rules = this.deps.knownPaths?.() ?? [];
    const roots: { label: string; target: string; directory: boolean; mode: PathRuleMode }[] = [];
    const workspace = await realPath(this.deps.workspacePath);
    const seen = new Set<string>([workspacePathSegments(workspace).join('/')]);
    for (const rule of rules) {
      const target = isAbsolutePath(rule.path) ? rule.path : joinPath(this.deps.workspacePath, rule.path);
      const real = await realPath(target);
      const key = workspacePathSegments(real).join('/');
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const stat = await statPath(target);
      if (generation !== this.fileTreeGeneration) {
        return;
      }
      roots.push({
        label: rule.name.trim() || rule.path.split(/[\\/]/).filter(Boolean).at(-1) || rule.path,
        target,
        directory: stat ? stat.directory : true,
        mode: pathAccessMode(rules, real, workspace),
      });
    }
    const spelled = this.deps.workspacePath;
    if (generation !== this.fileTreeGeneration) {
      return;
    }
    this.fileTree.replaceChildren();
    // The Workspace root takes the grid icon of the set, and the mode of the root rule that covers it.
    this.fileTree.append(
      this.buildRootRow('Workspace', spelled, true, true, 'workspace', pathAccessMode(rules, workspace, workspace)),
    );
    for (const root of roots) {
      // A file root reads its format from its own name: the label of the row is the name of the rule.
      const file = root.target.split(/[\\/]/).filter(Boolean).at(-1) ?? root.target;
      const icon = root.directory ? 'folder' : fileIconKind(file, false);
      this.fileTree.append(
        this.buildRootRow(root.label, root.target, root.directory, this.openFolders.has(root.target), icon, root.mode),
      );
    }
  }

  /** Builds one top-level root row for the files tree: a lazy folder or a file, its icon, and the
   * access indicator of the agent at the right end. */
  private buildRootRow(
    name: string,
    target: string,
    directory: boolean,
    openByDefault: boolean,
    icon: IconName,
    mode: PathRuleMode,
  ): HTMLElement {
    const row = document.createElement('div');
    row.className = `rail-tree-row${directory ? ' folder' : ' file'}`;
    row.style.setProperty('--d', '0');
    row.title = target;
    const twisty = document.createElement('span');
    twisty.className = 'rail-twisty';
    twisty.textContent = directory ? (openByDefault ? '▾' : '▸') : '';
    const label = document.createElement('span');
    label.className = 'rail-tree-label';
    label.textContent = name;
    row.append(twisty, createIcon(icon), label, createAccessIndicator(mode));
    if (!directory) {
      row.addEventListener('click', (click) => {
        this.deps.openFile(target, click.ctrlKey);
      });
      return row;
    }
    const children = document.createElement('div');
    children.className = 'rail-tree-children';
    children.hidden = !openByDefault;
    const folder: TreeFolder = { children, loaded: openByDefault, open: openByDefault };
    if (openByDefault) {
      void this.mountFolder(children, target, 1);
    }
    row.addEventListener('click', () => {
      folder.open = !folder.open;
      children.hidden = !folder.open;
      twisty.textContent = folder.open ? '▾' : '▸';
      if (folder.open) {
        this.openFolders.add(target);
      } else {
        this.openFolders.delete(target);
      }
      if (folder.open && !folder.loaded) {
        folder.loaded = true;
        void this.mountFolder(children, target, 1);
      }
    });
    const wrap = document.createElement('div');
    wrap.append(row, children);
    return wrap;
  }

  /**
   * Loads the entries of one folder into its container and wires the folder rows.
   *
   * @param container The element that holds the rows of one directory level.
   * @param directory The absolute path of the directory.
   * @param depth The tree depth of the rows, for the indent.
   */
  private async mountFolder(container: HTMLElement, directory: string, depth: number): Promise<void> {
    const names = await listDirectoryNames(directory);
    if (!names) {
      const note = document.createElement('p');
      note.className = 'rail-empty';
      note.textContent = 'The folder cannot be read.';
      container.append(note);
      return;
    }
    const entries: { name: string; directory: boolean }[] = [];
    for (const name of names) {
      const stat = await statPath(joinPath(directory, name));
      entries.push({ name, directory: stat?.directory ?? false });
    }
    entries.sort((left, right) =>
      left.directory === right.directory ? left.name.localeCompare(right.name) : left.directory ? -1 : 1,
    );
    for (const entry of entries) {
      container.append(this.buildTreeRow(directory, entry, depth));
    }
  }

  /** Builds one tree row: a lazy folder with its twisty, or a plain file line that opens the editor. */
  private buildTreeRow(directory: string, entry: { name: string; directory: boolean }, depth: number): HTMLElement {
    const row = document.createElement('div');
    row.className = `rail-tree-row${entry.directory ? ' folder' : ' file'}`;
    row.style.setProperty('--d', String(depth));
    const path = joinPath(directory, entry.name);
    // A folder the user opened before a rebuild of the tree opens again.
    const open = entry.directory && this.openFolders.has(path);
    const twisty = document.createElement('span');
    twisty.className = 'rail-twisty';
    twisty.textContent = entry.directory ? (open ? '▾' : '▸') : '';
    const label = document.createElement('span');
    label.textContent = entry.name;
    row.append(twisty, createIcon(fileIconKind(entry.name, entry.directory)), label);
    if (!entry.directory) {
      row.title = 'Open the file in the editor. Hold CTRL to open it in its own tab.';
      row.addEventListener('click', (click) => {
        this.deps.openFile(path, click.ctrlKey);
      });
      return row;
    }
    const children = document.createElement('div');
    children.className = 'rail-tree-children';
    children.hidden = !open;
    const folder: TreeFolder = { children, loaded: open, open };
    if (open) {
      void this.mountFolder(children, path, depth + 1);
    }
    row.addEventListener('click', () => {
      folder.open = !folder.open;
      children.hidden = !folder.open;
      twisty.textContent = folder.open ? '▾' : '▸';
      if (folder.open) {
        this.openFolders.add(path);
      } else {
        this.openFolders.delete(path);
      }
      if (folder.open && !folder.loaded) {
        folder.loaded = true;
        void this.mountFolder(children, path, depth + 1);
      }
    });
    const wrap = document.createElement('div');
    wrap.append(row, children);
    return wrap;
  }
}
