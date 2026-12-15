/**
 * The rail of the phone page: the four panels of the left rail of the workspace window (`AppRail`
 * in `src/renderer/rail.ts`), in one drawer that slides in from the left over the page. The section
 * icons sit in the top bar. A tap on one opens its panel, and a tap on the icon of the open section
 * closes the drawer, the way the workspace rail minimizes. Every panel lists its rows as the cards
 * of the rails (`src/renderer/rail-cards/`): a status pill, the time, the title, and the facts of
 * the row, in the English wording of the page. The events panel lists the same three sources in
 * one feed: the permission asks of the gate, the patch proposals of the write tool, and the task
 * records. The asks join as pending cards in the memory of the page, and an ask that left the
 * queue completes. A card tap opens the tab of its subject in the page and closes the drawer.
 * The files panel lists the workspace folder as a read-only tree with lazy folder expansion, over
 * the file routes of the remote server. The tasks panel lists the task records in three groups,
 * and the schedule panel the scheduled jobs. The right click menus of the workspace rail have no
 * place on a touch screen: the job actions sit in the tab of the job, and the deletions stay on
 * the workspace page.
 */

import type { JobSchedule } from '../../shared/jobs.js';
import { TASK_PRIORITY_DEFAULT } from '../../shared/tasks.js';
import { chatIdOfAgentSource, type PathRuleMode } from '../../shared/permissions.js';
import { createAccessIndicator, createIcon, fileIconKind } from '../icons.js';
import {
  approvalTone,
  buildRailCard,
  buildRailGroup,
  nestTaskTree,
  patchTone,
  railTime,
  railTimeTitle,
  taskBlockers,
  taskState,
  taskTone,
  type RailCard,
  type RailChip,
  type RailFacts,
  type RailKind,
  type RailState,
  type RailTone,
} from '../rail-cards/card.js';
import { describeChange } from '../text/diff.js';

/** The slice of one pending ask the feed reads. */
export interface RailAsk {
  readonly id: number;
  readonly principal: string;
  readonly action: string;
  readonly target: string;
  readonly createdAt: number;
  readonly source: string | null;
}

/** The slice of one patch proposal the feed reads. */
export interface RailPatch {
  readonly id: number;
  readonly path: string;
  readonly patch: string;
  /** The change of the patch. A missing value is an edit of the content. */
  readonly change?: string;
  /** The destination of a move, or the source of a copy. */
  readonly target?: string | null;
  readonly state: string;
  readonly createdAt: string;
  readonly resolvedAt?: string | null;
  readonly taskId?: number | null;
}

/** The slice of one task record the feed and the tasks panel read. */
export interface RailTask {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly createdAt: string;
  readonly dispatchedAt?: string;
  readonly settledAt?: string | null;
  readonly origin?: string;
  readonly parentTaskId?: string | null;
  readonly category?: string;
  readonly priority?: number;
  readonly goals?: readonly { text: string; met: boolean }[];
  /** The tasks the record waits for before it may run. */
  readonly blockedBy?: readonly string[];
}

/** The slice of one scheduled job the schedule panel reads. */
export interface RailJob {
  readonly id: string;
  readonly title: string;
  readonly enabled: boolean;
  readonly schedule: JobSchedule;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastError: string | null;
  /** The fires of the job, the oldest first. A fire that created a record names it. */
  readonly runs: readonly { readonly taskId: string | null }[];
  readonly createdAt: string;
}

/** What one rail row or action opens in the tab strip of the page. A file names its root (`workspace`,
 * or `known:` with the path of its rule) and its path under the root. A root that is a file carries
 * the name of its rule, so its tab shows that name until the file reads. */
export type RailSubject =
  | { readonly kind: 'approval'; readonly id: number } |
  { readonly kind: 'patch'; readonly id: number } |
  { readonly kind: 'task'; readonly id: string } |
  { readonly kind: 'new-task' } |
  { readonly kind: 'job'; readonly id: string } |
  { readonly kind: 'file'; readonly path: string; readonly root?: string; readonly name?: string };

/** One top-level root of the files tree: the workspace or a configured known path. The id is
 * `workspace`, or `known:` with the path of the rule, so it keeps its meaning while the rule lives.
 * The access mode is the level of the agent on the root, for the indicator of its row. The path
 * and the name of the rule come as the server stores them, for the work folder field of a task. */
export interface RailFileRoot {
  readonly id: string;
  readonly name: string;
  readonly directory: boolean;
  readonly mode: PathRuleMode;
  /** The path of the rule as it is stored, or the real path of the workspace. */
  readonly path: string;
  /** The name of the rule as it is stored. Empty for the workspace and for a rule without a name. */
  readonly ruleName: string;
}

/** One entry of one folder of the files tree, as the file route lists it. */
export interface RailFileEntry {
  readonly name: string;
  readonly directory: boolean;
}

/** The dependencies the rail works with. */
export interface PhoneRailDeps {
  readonly asks: () => readonly RailAsk[];
  readonly patches: () => readonly RailPatch[];
  /** The patch-group records of the write tool, for the task name of one patch row. */
  readonly patchTasks: () => readonly { readonly id: number; readonly title: string }[];
  readonly tasks: () => readonly RailTask[];
  readonly jobs: () => readonly RailJob[];
  /** Lists the top-level roots of the files tree: Workspace first, followed by configured known paths. */
  readonly listRoots: () => Promise<readonly RailFileRoot[] | null>;
  /** Lists one folder under a root by its relative path. Null when the folder cannot be read.
   * The root is `workspace`, or `known:` with the path of the rule. */
  readonly listFolder: (path: string, root?: string) => Promise<readonly RailFileEntry[] | null>;
  /** Opens the tab of one rail row. The drawer closes with the tap. */
  readonly openTab: (subject: RailSubject) => void;
  /** Runs when the drawer opens, so the page returns any hidden top bar above it. */
  readonly onOpen?: () => void;
}

/** One row of the events feed: one approval request, one patch proposal, or a task record. The
 * schedule panel builds its job rows through the same shape. */
interface RailEvent {
  readonly id: number | string;
  readonly kind: RailKind;
  /** What the card of the row shows beside its pill. */
  readonly facts: RailFacts;
  /** The epoch time the row last changed, so every source sorts together. */
  readonly sortTime: number;
  state: RailState;
  /** The tone and the label of the pill, which name the state of the row. */
  tone: RailTone;
  status: string;
}

/** The outcome of one approval card. Null while the ask waits. */
type ApprovalOutcome = 'approved' | 'denied' | 'resolved' | null;

/** The label of the pill of one approval by its outcome. An ask that waits is an approval. */
const APPROVAL_LABELS: Readonly<Record<Exclude<ApprovalOutcome, null>, string>> = {
  approved: 'Approved',
  denied: 'Denied',
  resolved: 'Resolved',
};

/** The label of the pill of one patch by its state. */
const PATCH_LABELS: Readonly<Record<string, string>> = {
  pending: 'Patch',
  conflicted: 'Conflict',
  applied: 'Applied',
  dismissed: 'Dismissed',
  denied: 'Denied',
};

/** The label of the pill of one task by its status. */
const TASK_LABELS: Readonly<Record<string, string>> = {
  draft: 'Draft',
  queued: 'Queued',
  running: 'Running',
  blocked: 'Blocked',
  review: 'In review',
  done: 'Done',
  failed: 'Failed',
  exhausted: 'Exhausted',
  timeout: 'Timed out',
  cancelled: 'Cancelled',
};

/** The groups of the tasks panel, in display order. Each one takes the rows of one feed state, so
 * a record that waits for the user never sinks under the live work. */
const TASK_GROUPS: readonly { readonly state: RailState; readonly label: string }[] = [
  { state: 'pending', label: 'Action needed' },
  { state: 'live', label: 'Live' },
  { state: 'completed', label: 'Settled' },
];

/** One lazy folder of the files tree. */
interface TreeFolder {
  readonly children: HTMLElement;
  loaded: boolean;
  open: boolean;
}

/** True on a patch state that still waits for the user, the `patchWaitsForReview` of the core contract. */
function patchWaitsForReview(state: string): boolean {
  return state === 'pending' || state === 'conflicted';
}

/** Counts the line additions and removals of one patch text, the `patchCounts` of the core contract. */
function patchCounts(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      added += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      removed += 1;
    }
  }
  return { added, removed };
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

/** Reads the pill of one approval from its outcome: an ask that waits is an approval, and an
 * answered ask reads its outcome. */
function approvalPill(outcome: ApprovalOutcome): { readonly tone: RailTone; readonly status: string } {
  return { tone: approvalTone(outcome), status: outcome ? APPROVAL_LABELS[outcome] : 'Approval' };
}

/** Reads one pending ask as a feed row: the action over the target, the principal as the origin,
 * and the source that asked as a chip. A chat agent source names its chat. */
function approvalEvent(ask: RailAsk): RailEvent {
  const arrived = Date.now();
  const chat = chatIdOfAgentSource(ask.source);
  const chips: RailChip[] = [];
  if (ask.source) {
    chips.push({ text: chat ? `chat ${chat}` : ask.source, title: 'The source that asked.' });
  }
  const title = `${ask.action} — ${ask.target}`;
  return {
    id: ask.id,
    kind: 'approval',
    facts: {
      title,
      tip: tipOf(title, 'Open the approval card.'),
      time: railTime(arrived),
      timeTitle: railTimeTitle(arrived),
      origin: ask.principal,
      chips,
    },
    sortTime: arrived,
    state: 'pending',
    ...approvalPill(null),
  };
}

/** Settles one approval card of the feed with its outcome: the pill of the card names the outcome. */
function settleApproval(event: RailEvent, outcome: Exclude<ApprovalOutcome, null>): void {
  event.state = 'completed';
  event.tone = approvalTone(outcome);
  event.status = approvalPill(outcome).status;
}

/** Reads the pill of one patch from its state. */
function patchPill(state: string): { readonly tone: RailTone; readonly status: string } {
  return { tone: patchTone(state), status: PATCH_LABELS[state] ?? 'Denied' };
}

/** The label of the chip of one patch change. An edit carries no chip: its line counts say it. */
const CHANGE_LABELS: Readonly<Record<string, string>> = {
  create: 'create',
  copy: 'copy',
  delete: 'delete',
  move: 'move',
};

/** Reads one patch record as a feed row: the file as the title, the task the patch groups under
 * as the origin, the change as its first chip, and the lines it adds and removes as chips. A move
 * titles with both of its names. */
function patchEvent(record: RailPatch, task: { readonly title: string } | undefined): RailEvent {
  const counts = patchCounts(record.patch);
  const waiting = patchWaitsForReview(record.state);
  const stamp = record.resolvedAt ?? record.createdAt;
  const file = record.path.split('/').at(-1) ?? record.path;
  const movedTo = record.change === 'move' && record.target ? record.target : null;
  const subject = movedTo ? `${record.path} → ${movedTo}` : record.path;
  const chips: RailChip[] = [];
  const change = record.change ? CHANGE_LABELS[record.change] : undefined;
  if (change) {
    chips.push({ text: change, title: describeChange(record) });
  }
  if (counts.added > 0) {
    chips.push({ text: `+${counts.added}`, tone: 'done', title: `${counts.added} lines added` });
  }
  if (counts.removed > 0) {
    chips.push({ text: `-${counts.removed}`, tone: 'failed', title: `${counts.removed} lines removed` });
  }
  return {
    id: record.id,
    kind: 'patch',
    facts: {
      title: movedTo ? `${file} → ${movedTo.split('/').at(-1) ?? movedTo}` : file,
      tip: tipOf(subject, waiting ? 'Open the review of the patch.' : 'Open the read-only review of the resolved patch.'),
      time: railTime(stamp),
      timeTitle: railTimeTitle(stamp),
      origin: task?.title ?? 'no task',
      chips,
    },
    sortTime: Date.parse(stamp) || Date.parse(record.createdAt) || 0,
    state: waiting ? 'pending' : 'completed',
    ...patchPill(record.state),
  };
}

/** Reads the blockers that still hold one task record, in the English wording of the page: the
 * title of each record it waits for, with the label of its status. A blocker whose record left the
 * list reads by its id. The tab of a record reads the same names. */
export function taskBlockerNames(
  task: { readonly blockedBy?: readonly string[]; readonly status?: string },
  records: readonly { readonly id: string; readonly title: string; readonly status?: string }[],
): string[] {
  return taskBlockers(task, records, {
    status: (status) => TASK_LABELS[status] ?? status,
    missing: (id) => `${id} (no record)`,
  });
}

/** Reads the origin line of one task card: the user, the agent of a top record, or the child of
 * another record, named by the title of its parent. A child record always comes from an agent, so
 * the line names its parent alone. A parent that left the list reads by the short id. */
function taskOrigin(task: RailTask, records: readonly RailTask[]): string {
  if (task.origin === 'user') {
    return 'user';
  }
  if (task.parentTaskId) {
    const parent = records.find((record) => record.id === task.parentTaskId)?.title ?? task.parentTaskId.slice(0, 8);
    return `child of ${parent}`;
  }
  return 'agent';
}

/** Reads the chips of one task card: the category of the record, its place in the queue off the
 * default, and the share of its checklist a proof met. */
function taskChips(task: RailTask): RailChip[] {
  const chips: RailChip[] = [];
  if (task.category) {
    chips.push({ text: task.category, title: 'Category' });
  }
  if (typeof task.priority === 'number' && task.priority !== TASK_PRIORITY_DEFAULT) {
    chips.push({
      text: `P${task.priority}`,
      title: 'The place of the task in the queue. The queue starts the higher numbers first.',
    });
  }
  if (task.goals?.length) {
    const met = String(task.goals.filter((goal) => goal.met).length);
    const total = String(task.goals.length);
    chips.push({ text: `${met}/${total} goals`, title: `${met} of ${total} checklist goals met` });
  }
  return chips;
}

/** Reads one task record as a row, for the events panel and the tasks panel. The time reads the
 * settle, else the dispatch, else the create. A record that waits on its blockers names each one. */
function taskEvent(task: RailTask, records: readonly RailTask[]): RailEvent {
  const stamp = task.settledAt ?? task.dispatchedAt ?? task.createdAt;
  const blockers = taskBlockerNames(task, records);
  return {
    id: task.id,
    kind: 'task',
    facts: {
      title: task.title,
      tip: tipOf(task.title, 'Open the task record.'),
      time: railTime(stamp),
      timeTitle: railTimeTitle(stamp),
      origin: taskOrigin(task, records),
      chips: taskChips(task),
      ...(blockers.length > 0 ? { blockers: { label: 'Blocked by:', names: blockers } } : {}),
    },
    sortTime: Date.parse(stamp) || 0,
    state: taskState(task.status),
    tone: taskTone(task.status),
    status: TASK_LABELS[task.status] ?? task.status,
  };
}

/** Reads the pill of one job: the record of its latest fire waits for the user, the job waits its
 * next fire, or the job paused or ended. */
function jobPill(job: RailJob, waits: boolean): { readonly tone: RailTone; readonly status: string } {
  const live = job.enabled && job.nextRunAt;
  if (waits) {
    return { tone: 'waiting', status: 'To review' };
  }
  if (!job.enabled) {
    return { tone: 'quiet', status: 'Paused' };
  }
  return live ? { tone: 'active', status: 'Scheduled' } : { tone: 'quiet', status: 'Ended' };
}

/** Reads the name of one weekday, the English wording of the task board. */
function weekdayName(day: number): string {
  return new Date(2026, 0, 4 + day).toLocaleDateString('en', { weekday: 'short' });
}

/** Reads the label of one schedule, the English wording of the task board. The tab of a job names
 * the schedule with it too. */
export function scheduleLabel(schedule: JobSchedule): string {
  if (schedule.kind === 'once') {
    return `once at ${new Date(schedule.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  }
  if (schedule.kind === 'interval') {
    const unit = schedule.unit.toLowerCase();
    return schedule.every === 1 ? `every ${unit}` : `every ${schedule.every} ${unit}s`;
  }
  if (schedule.weekdays.length === 0) {
    return `daily at ${schedule.time}`;
  }
  return `${schedule.time} on ${schedule.weekdays.map(weekdayName).join(', ')}`;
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

/** Joins one folder path and one name into the relative path the file routes read. */
function joinPath(directory: string, name: string): string {
  return directory ? `${directory}/${name}` : name;
}

/** Drives the rail drawer of the phone page. */
export class PhoneRail {
  private readonly deps: PhoneRailDeps;
  private readonly tabButtons = new Map<string, HTMLButtonElement>();
  private readonly panels = new Map<string, HTMLElement>();
  private readonly drawer: HTMLElement;
  private readonly scrim: HTMLElement;
  private readonly eventList: HTMLElement;
  private readonly eventCount: HTMLElement;
  private readonly fileTree: HTMLElement;
  private readonly taskList: HTMLElement;
  private readonly taskCount: HTMLElement;
  private readonly scheduleList: HTMLElement;
  private readonly scheduleCount: HTMLElement;
  private activeTab: string | null = null;
  private filter: 'all' | 'pending' | 'completed' = 'all';
  /** The permission asks of the feed, pending and completed. The list lives in the memory of the page. */
  private readonly approvals: RailEvent[] = [];
  private treeLoaded = false;

  /**
   * @param deps The state readers, the folder listing, and the tab opener of the page.
   */
  constructor(deps: PhoneRailDeps) {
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
    this.drawer = document.querySelector<HTMLElement>('#rail') ?? document.createElement('div');
    this.scrim = document.querySelector<HTMLElement>('#rail-scrim') ?? document.createElement('div');
    this.eventList = document.querySelector<HTMLElement>('#rail-event-list') ?? document.createElement('div');
    this.eventCount = document.querySelector<HTMLElement>('#rail-event-count') ?? document.createElement('span');
    this.fileTree = document.querySelector<HTMLElement>('#rail-file-tree') ?? document.createElement('div');
    this.taskList = document.querySelector<HTMLElement>('#rail-task-list') ?? document.createElement('div');
    this.taskCount = document.querySelector<HTMLElement>('#rail-task-count') ?? document.createElement('span');
    this.scheduleList = document.querySelector<HTMLElement>('#rail-schedule-list') ?? document.createElement('div');
    this.scheduleCount = document.querySelector<HTMLElement>('#rail-schedule-count') ?? document.createElement('span');
  }

  /** Wires the section icons, the filter chips, and the scrim. The tree root loads on the first open. */
  start(): void {
    for (const [name, button] of this.tabButtons) {
      button.addEventListener('click', () => {
        this.toggle(name);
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
    document.querySelector<HTMLButtonElement>('#rail-task-create')?.addEventListener('click', () => {
      this.openSubject({ kind: 'new-task' });
    });
    this.scrim.addEventListener('click', () => {
      this.close();
    });
    this.syncPending();
    this.renderTasks();
    this.renderSchedule();
  }

  /** True while the drawer shows a panel. */
  isOpen(): boolean {
    return Boolean(this.activeTab);
  }

  /** Shows one rail section in the drawer, and slides the drawer in. The tree root loads on the
   * first open of the files section. */
  open(name: string): void {
    this.showTab(name);
  }

  /** Handles one icon tap: opens the section, or closes the drawer when that section shows. */
  toggle(name: string): void {
    if (this.isOpen() && this.activeTab === name) {
      this.close();
      return;
    }
    this.showTab(name);
  }

  /** Closes the drawer. No icon reads active while it stays closed. */
  close(): void {
    this.activeTab = null;
    document.body.classList.remove('rail-open');
    this.drawer.setAttribute('aria-hidden', 'true');
    for (const button of this.tabButtons.values()) {
      button.classList.remove('active');
      button.setAttribute('aria-expanded', 'false');
    }
  }

  /** Slides one rail section into the drawer. The tree root loads on the first open of the files
   * section. */
  private showTab(name: string): void {
    this.activeTab = name;
    this.deps.onOpen?.();
    document.body.classList.add('rail-open');
    this.drawer.setAttribute('aria-hidden', 'false');
    for (const [tab, button] of this.tabButtons) {
      const active = tab === name;
      button.classList.toggle('active', active);
      button.setAttribute('aria-expanded', String(active));
    }
    for (const [panel, element] of this.panels) {
      element.hidden = panel !== name;
    }
    if (name === 'files' && !this.treeLoaded) {
      this.treeLoaded = true;
      void this.mountRoots().then((loaded) => {
        if (!loaded) {
          this.treeLoaded = false;
        }
      });
    }
  }

  /** Re-renders the panels that read one state channel of the server. */
  refresh(channel: 'permission' | 'patches' | 'tasks' | 'jobs'): void {
    if (channel === 'permission') {
      this.syncPending();
    }
    if (channel === 'patches') {
      this.renderEvents();
    }
    if (channel === 'tasks') {
      this.renderEvents();
      this.renderTasks();
      // The rows of the schedule panel read the records of the latest fires.
      this.renderSchedule();
    }
    if (channel === 'jobs') {
      this.renderSchedule();
    }
  }

  /** Records the outcome of one ask the approval tab of the page answered. */
  noteResolution(id: number, approve: boolean): void {
    const event = this.approvals.find((candidate) => candidate.id === id);
    if (!event || event.state === 'completed') {
      return;
    }
    settleApproval(event, approve ? 'approved' : 'denied');
    this.renderEvents();
  }

  /** Reads the pending asks of the server into the feed: new ids join as pending, missing ids complete. */
  private syncPending(): void {
    const pending = this.deps.asks();
    const live = new Set(pending.map((ask) => ask.id));
    for (const event of this.approvals) {
      if (event.state === 'pending' && typeof event.id === 'number' && !live.has(event.id)) {
        // The ask left the queue outside this page, for example through an answer on the workspace.
        settleApproval(event, 'resolved');
      }
    }
    for (const ask of pending) {
      if (this.approvals.some((event) => event.id === ask.id && event.kind === 'approval')) {
        continue;
      }
      this.approvals.unshift(approvalEvent(ask));
    }
    this.renderEvents();
  }

  /** Reads the patch proposals of the server as feed rows, the second source of the events panel. */
  private patchRows(): RailEvent[] {
    const tasks = new Map(this.deps.patchTasks().map((task) => [task.id, task]));
    return this.deps.patches().map((record) =>
      patchEvent(record, record.taskId ? tasks.get(record.taskId) : undefined),
    );
  }

  /** Reads the task records of the server as rows, for the events panel and the tasks panel. */
  private taskRows(): { readonly event: RailEvent; readonly task: RailTask }[] {
    const records = this.deps.tasks();
    return records.map((task) => ({ task, event: taskEvent(task, records) }));
  }

  /** Re-renders the filter chips from the active filter. */
  private renderFilters(): void {
    for (const chip of document.querySelectorAll<HTMLButtonElement>('.rail-chip')) {
      chip.classList.toggle('active', chip.dataset.railFilter === this.filter);
    }
  }

  /** Opens the tab of one row subject and closes the drawer, so the tab shows. */
  private openSubject(subject: RailSubject): void {
    this.deps.openTab(subject);
    this.close();
  }

  /** Re-renders the events panel and the pending count. The waiting cards pin to the top, oldest
   * first, so nothing that needs an answer sinks under the history. The live task cards follow,
   * then the settled cards, newest first. */
  private renderEvents(): void {
    this.eventList.replaceChildren();
    const merged = [...this.approvals, ...this.patchRows(), ...this.taskRows().map((row) => row.event)].sort(sortFeed);
    const visible = merged.filter((event) =>
      this.filter === 'all' ? true : this.filter === 'pending' ? event.state === 'pending' : event.state === 'completed',
    );
    for (const event of visible) {
      // An approval card opens the tab that holds the approval card, pending or settled. Every task
      // card opens the tab of its record, and every patch card its review: the waiting one with its
      // actions, a settled one read-only.
      const row = buildRailCard(cardOf(event), () => {
        if (typeof event.id === 'number' && (event.kind === 'approval' || event.kind === 'patch')) {
          this.openSubject({ kind: event.kind, id: event.id });
        } else if (typeof event.id === 'string' && event.kind === 'task') {
          this.openSubject({ kind: 'task', id: event.id });
        }
      });
      this.eventList.append(row);
    }
    if (visible.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'rail-empty';
      empty.textContent =
        this.filter === 'pending' ? 'No event waits for review.' : this.filter === 'completed' ? 'No completed events yet.' : 'No events to review.';
      this.eventList.append(empty);
    }
    const pendingCount = merged.filter((event) => event.state === 'pending').length;
    this.eventCount.textContent = pendingCount === 1 ? '1 pending' : `${pendingCount} pending`;
  }

  /** Renders the tasks panel in three groups: the records that wait for the user, then the live
   * records, then the settles. A family of records lists as one tree, so each child sits under its
   * parent, and the family takes the group of its most urgent member. The heading counts the
   * families of its group. Every card opens the tab of its record. */
  private renderTasks(): void {
    this.taskList.replaceChildren();
    const nodes = nestTaskTree(
      this.taskRows().map(({ task, event }) => ({
        id: task.id,
        parentTaskId: task.parentTaskId,
        sortTime: event.sortTime,
        state: event.state,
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
      const section = buildRailGroup(`${group.label} (${families})`);
      for (const { row, depth } of members) {
        section.append(
          buildRailCard(
            // A child names no parent again, because the indent says it: an empty origin builds none.
            depth > 0 ? { ...cardOf(row.event), origin: '' } : cardOf(row.event),
            () => {
              this.openSubject({ kind: 'task', id: row.id });
            },
            depth,
          ),
        );
      }
      this.taskList.append(section);
    }
    if (nodes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'rail-empty';
      empty.textContent = 'No task record exists.';
      this.taskList.append(empty);
    }
    // The count names the reviews and the open questions, because both wait for the user.
    const records = this.deps.tasks();
    const reviews = records.filter((task) => task.status === 'review').length;
    const questions = records.filter((task) => task.status === 'blocked').length;
    this.taskCount.textContent =
      [
        reviews > 0 ? (reviews === 1 ? '1 in review' : `${reviews} in review`) : '',
        questions > 0 ? (questions === 1 ? '1 to answer' : `${questions} to answer`) : '',
      ].filter(Boolean).join(', ') || '0 in review';
  }

  /** Renders the schedule panel and the waiting count. A job whose latest record waits for the user
   * pins to the top, then the jobs with a next fire, then the paused jobs and the jobs that ended.
   * Every row opens the tab of the job. */
  private renderSchedule(): void {
    this.scheduleList.replaceChildren();
    const tasks = new Map(this.deps.tasks().map((task) => [task.id, task]));
    const rows: { readonly event: RailEvent; readonly job: RailJob }[] = [];
    for (const job of this.deps.jobs()) {
      const last = [...job.runs].reverse().find((run) => run.taskId);
      const record = last?.taskId ? tasks.get(last.taskId) : undefined;
      // A review and a question of a session both wait for the user.
      const waits = record?.status === 'review' || record?.status === 'blocked';
      const live = job.enabled && job.nextRunAt;
      const chips: RailChip[] = [];
      if (job.lastError) {
        chips.push({ text: 'Failed', tone: 'failed', title: 'last fire failed' });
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
            tip: tipOf(job.title, 'Open the job and the record of its latest fire.'),
            ...(instant ? { time: railTime(instant), timeTitle: railTimeTitle(instant) } : { time: '' }),
            origin: scheduleLabel(job.schedule),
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
      this.scheduleList.append(
        buildRailCard(cardOf(event), () => {
          this.openSubject({ kind: 'job', id: job.id });
        }),
      );
    }
    if (rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'rail-empty';
      empty.textContent = 'No scheduled job exists.';
      this.scheduleList.append(empty);
    }
    // The count names the jobs whose latest record waits for the user.
    const waiting = rows.filter((row) => row.event.state === 'pending').length;
    this.scheduleCount.textContent = waiting === 0 ? '0 to review' : waiting === 1 ? '1 to review' : `${waiting} to review`;
  }

  /**
   * Loads the top-level roots of the files tree: Workspace first (expanded), followed by configured
   * known paths from settings.
   *
   * @returns True when the roots loaded, false when the read failed.
   */
  private async mountRoots(): Promise<boolean> {
    let roots: readonly RailFileRoot[] | null;
    try {
      roots = await this.deps.listRoots();
    } catch {
      roots = null;
    }
    this.fileTree.replaceChildren();
    if (!roots) {
      const note = document.createElement('p');
      note.className = 'rail-empty';
      note.textContent = 'The folder cannot be read.';
      this.fileTree.append(note);
      return false;
    }
    for (const root of roots) {
      this.fileTree.append(this.buildRootRow(root, root.id === 'workspace'));
    }
    return true;
  }

  /** Builds one top-level root row for the files tree: a lazy folder or a single file, its icon, and
   * the access indicator of the agent at the right end. */
  private buildRootRow(root: RailFileRoot, openByDefault: boolean): HTMLElement {
    const row = document.createElement('div');
    row.className = `rail-tree-row${root.directory ? ' folder' : ' file'}`;
    row.style.setProperty('--d', '0');
    const twisty = document.createElement('span');
    twisty.className = 'rail-twisty';
    twisty.textContent = root.directory ? (openByDefault ? '▾' : '▸') : '';
    const label = document.createElement('span');
    label.className = 'rail-tree-label';
    label.textContent = root.name;
    const icon = root.id === 'workspace' ? 'workspace' : root.directory ? 'folder' : fileIconKind(root.name, false);
    row.append(twisty, createIcon(icon), label, createAccessIndicator(root.mode));
    if (!root.directory) {
      row.title = 'Open the file in a tab.';
      row.addEventListener('click', () => {
        this.openSubject({ kind: 'file', path: '', root: root.id, name: root.name });
      });
      return row;
    }
    const children = document.createElement('div');
    children.className = 'rail-tree-children';
    children.hidden = !openByDefault;
    const folder: TreeFolder = { children, loaded: openByDefault, open: openByDefault };
    if (openByDefault) {
      void this.mountFolder(children, '', 1, root.id).then((loaded) => {
        if (!loaded) {
          folder.loaded = false;
        }
      });
    }
    row.addEventListener('click', () => {
      folder.open = !folder.open;
      children.hidden = !folder.open;
      twisty.textContent = folder.open ? '▾' : '▸';
      if (folder.open && !folder.loaded) {
        folder.loaded = true;
        void this.mountFolder(children, '', 1, root.id).then((loaded) => {
          if (!loaded) {
            folder.loaded = false;
          }
        });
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
   * @param directory The root-relative path of the directory. Empty names the root itself.
   * @param depth The tree depth of the rows, for the indent.
   * @param root The file root id (`workspace`, or `known:` with the path of the rule).
   * @returns True when the folder loaded, false when the read failed.
   */
  private async mountFolder(container: HTMLElement, directory: string, depth: number, root = 'workspace'): Promise<boolean> {
    let entries: readonly RailFileEntry[] | null;
    try {
      entries = await this.deps.listFolder(directory, root);
    } catch {
      entries = null;
    }
    container.replaceChildren();
    if (!entries) {
      const note = document.createElement('p');
      note.className = 'rail-empty';
      note.textContent = 'The folder cannot be read.';
      container.append(note);
      return false;
    }
    // The listing of the server already orders the folders first, then the names.
    for (const entry of entries) {
      container.append(this.buildTreeRow(directory, entry, depth, root));
    }
    return true;
  }

  /** Builds one tree row: a lazy folder with its twisty, or a plain file line that opens the file
   * in a tab. */
  private buildTreeRow(directory: string, entry: RailFileEntry, depth: number, root = 'workspace'): HTMLElement {
    const row = document.createElement('div');
    row.className = `rail-tree-row${entry.directory ? ' folder' : ' file'}`;
    row.style.setProperty('--d', String(depth));
    const twisty = document.createElement('span');
    twisty.className = 'rail-twisty';
    twisty.textContent = entry.directory ? '▸' : '';
    const label = document.createElement('span');
    label.textContent = entry.name;
    row.append(twisty, createIcon(fileIconKind(entry.name, entry.directory)), label);
    const path = joinPath(directory, entry.name);
    if (!entry.directory) {
      row.title = 'Open the file in a tab.';
      row.addEventListener('click', () => {
        this.openSubject({ kind: 'file', path, root });
      });
      return row;
    }
    const children = document.createElement('div');
    children.className = 'rail-tree-children';
    children.hidden = true;
    const folder: TreeFolder = { children, loaded: false, open: false };
    row.addEventListener('click', () => {
      folder.open = !folder.open;
      children.hidden = !folder.open;
      twisty.textContent = folder.open ? '▾' : '▸';
      if (folder.open && !folder.loaded) {
        folder.loaded = true;
        void this.mountFolder(children, path, depth + 1, root).then((loaded) => {
          if (!loaded) {
            folder.loaded = false;
          }
        });
      }
    });
    const wrap = document.createElement('div');
    wrap.append(row, children);
    return wrap;
  }
}
