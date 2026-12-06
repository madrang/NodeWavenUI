/**
 * The rail of the phone page: the four panels of the left rail of the workspace window (`AppRail`
 * in `src/renderer/rail.ts`), in one drawer that slides in from the left over the page. The section
 * icons sit in the top bar. A tap on one opens its panel, and a tap on the icon of the open section
 * closes the drawer, the way the workspace rail minimizes. The events panel lists the same three
 * sources in one feed: the permission asks of the gate, the patch proposals of the write tool, and
 * the task records. The asks join as pending rows in the memory of the page, and an ask that left
 * the queue completes. A row tap opens the tab of its subject in the page and closes the drawer.
 * The files panel lists the workspace folder as a read-only tree with lazy folder expansion, over
 * the file routes of the remote server. The tasks panel lists the task records, and the schedule
 * panel the scheduled jobs. The right click menus of the workspace rail have no place on a touch
 * screen: the job actions sit in the tab of the job, and the deletions stay on the workspace page.
 */

import type { JobSchedule } from '../../shared/jobs.js';
import type { PathRuleMode } from '../../shared/permissions.js';
import type { TaskStatus } from '../../shared/tasks.js';
import { createAccessIndicator, createIcon, fileIconKind } from '../icons.js';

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
  readonly kind: 'approval' | 'patch' | 'task' | 'job';
  readonly title: string;
  readonly meta: string;
  readonly time: string;
  /** The epoch time the row last changed, so every source sorts together. */
  readonly sortTime: number;
  state: 'pending' | 'live' | 'completed';
  outcome: 'approved' | 'denied' | 'resolved' | 'applied' | 'dismissed' | TaskStatus | null;
  /** True on a patch whose apply failed, so the conflict still waits. */
  conflicted: boolean;
}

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

/** Reads the row title of one request: the action over the target. */
function eventTitleOf(ask: RailAsk): string {
  return `${ask.action} — ${ask.target}`;
}

/** Reads the row meta of one request: the principal and the source that asked. */
function eventMetaOf(ask: RailAsk): string {
  return ask.source ? `${ask.principal} · ${ask.source}` : ask.principal;
}

/** Reads one instant as a clock time: the hour and the minute. */
function clockOf(instant: string): string {
  return new Date(instant).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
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
    return this.activeTab !== null;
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
    event.state = 'completed';
    event.outcome = approve ? 'approved' : 'denied';
    this.renderEvents();
  }

  /** Reads the pending asks of the server into the feed: new ids join as pending, missing ids complete. */
  private syncPending(): void {
    const pending = this.deps.asks();
    const live = new Set(pending.map((ask) => ask.id));
    for (const event of this.approvals) {
      if (event.state === 'pending' && typeof event.id === 'number' && !live.has(event.id)) {
        // The ask left the queue outside this page, for example through an answer on the workspace.
        event.state = 'completed';
        event.outcome = 'resolved';
      }
    }
    for (const ask of pending) {
      if (this.approvals.some((event) => event.id === ask.id && event.kind === 'approval')) {
        continue;
      }
      const arrived = Date.now();
      this.approvals.unshift({
        id: ask.id,
        kind: 'approval',
        title: eventTitleOf(ask),
        meta: eventMetaOf(ask),
        time: new Date(arrived).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
        sortTime: arrived,
        state: 'pending',
        outcome: null,
        conflicted: false,
      });
    }
    this.renderEvents();
  }

  /** Reads the patch proposals of the server as feed rows, the second source of the events panel. */
  private patchRows(): RailEvent[] {
    const tasks = new Map(this.deps.patchTasks().map((task) => [task.id, task]));
    return this.deps.patches().map((record) => {
      const waiting = patchWaitsForReview(record.state);
      const counts = patchCounts(record.patch);
      const file = record.path.split('/').at(-1) ?? record.path;
      const task = record.taskId ? tasks.get(record.taskId) : undefined;
      return {
        id: record.id,
        kind: 'patch',
        title: `${file} (+${counts.added} -${counts.removed})`,
        meta: `patch · ${task?.title ?? 'no task'}`,
        time: new Date(record.resolvedAt ?? record.createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
        sortTime: Date.parse(record.resolvedAt ?? record.createdAt) || Date.parse(record.createdAt) || 0,
        state: (waiting ? 'pending' : 'completed') as RailEvent['state'],
        outcome: (waiting ? null : record.state) as RailEvent['outcome'],
        conflicted: record.state === 'conflicted',
      };
    });
  }

  /** Reads the task records of the server as rows, for the events panel and the tasks panel. The
   * feed prefixes the kind, because it mixes three sources. A review row waits for the user; the
   * live states show the work in flight; a settle completes. */
  private taskRows(inFeed: boolean): RailEvent[] {
    return this.deps.tasks().map((task) => {
      const live = task.status === 'draft' || task.status === 'queued' || task.status === 'running';
      // A review and a question of a session both wait for the user.
      const waiting = task.status === 'review' || task.status === 'blocked';
      const stamp = Date.parse(task.settledAt ?? task.dispatchedAt ?? task.createdAt) || 0;
      const origin = task.origin === 'user' ? 'user' : `agent · ${task.parentTaskId ? 'child of ' + task.parentTaskId.slice(0, 8) : 'top'}`;
      return {
        id: task.id,
        kind: 'task',
        title: task.title,
        meta: inFeed ? `task · ${task.status} · ${origin}` : `${task.status} · ${origin}`,
        time: new Date(stamp).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
        sortTime: stamp,
        state: (waiting ? 'pending' : live ? 'live' : 'completed') as RailEvent['state'],
        outcome: (waiting || live ? null : task.status) as RailEvent['outcome'],
        conflicted: false,
      };
    });
  }

  /** Re-renders the filter chips from the active filter. */
  private renderFilters(): void {
    for (const chip of document.querySelectorAll<HTMLButtonElement>('.rail-chip')) {
      chip.classList.toggle('active', chip.dataset.railFilter === this.filter);
    }
  }

  /** Builds one feed row: the state classes, the body with the title and the meta line, and the
   * time. The caller wires the tap of the row. */
  private buildRow(event: RailEvent, meta: string): HTMLDivElement {
    const row = document.createElement('div');
    const classes = ['rail-event', event.state, event.kind];
    if (event.conflicted) {
      classes.push('conflicted');
    }
    if (event.state === 'completed' && event.outcome === 'denied') {
      classes.push('denied');
    }
    row.className = classes.join(' ');
    const body = document.createElement('div');
    body.className = 'rail-event-body';
    const title = document.createElement('div');
    title.className = 'rail-event-title';
    title.textContent = event.title;
    const metaLine = document.createElement('div');
    metaLine.className = 'rail-event-meta';
    metaLine.textContent = meta;
    body.append(title, metaLine);
    const time = document.createElement('span');
    time.className = 'rail-event-time';
    time.textContent = event.time;
    row.append(body, time);
    return row;
  }

  /** Opens the tab of one row subject and closes the drawer, so the tab shows. */
  private openSubject(subject: RailSubject): void {
    this.deps.openTab(subject);
    this.close();
  }

  /** Re-renders the events panel and the pending count. The waiting events pin to the top, oldest
   * first, so nothing that needs an answer sinks under the history. The live task rows follow,
   * then the completed events, newest first. */
  private renderEvents(): void {
    this.eventList.replaceChildren();
    const merged = [...this.approvals, ...this.patchRows(), ...this.taskRows(true)].sort(sortFeed);
    const visible = merged.filter((event) =>
      this.filter === 'all' ? true : this.filter === 'pending' ? event.state === 'pending' : event.state === 'completed',
    );
    for (const event of visible) {
      const row = this.buildRow(event, event.state === 'completed' ? `${event.meta} · ${event.outcome}` : event.meta);
      // An approval row opens the tab that holds the approval card, pending or settled.
      if (event.kind === 'approval') {
        row.title = 'Open the approval card.';
        row.addEventListener('click', () => {
          if (typeof event.id === 'number') {
            this.openSubject({ kind: 'approval', id: event.id });
          }
        });
      }
      // Every task row opens the tab of its record, which carries the dispatch and the review actions.
      if (event.kind === 'task') {
        row.title = 'Open the task record.';
        row.addEventListener('click', () => {
          if (typeof event.id === 'string') {
            this.openSubject({ kind: 'task', id: event.id });
          }
        });
      }
      // A patch row opens its review: the waiting one with its actions, a settled one read-only.
      if (event.kind === 'patch') {
        row.title = event.state === 'pending' ? 'Open the review of the patch.' : 'Open the read-only review of the resolved patch.';
        row.addEventListener('click', () => {
          if (typeof event.id === 'number') {
            this.openSubject({ kind: 'patch', id: event.id });
          }
        });
      }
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

  /** Renders the tasks panel and the waiting count. The rows are the task rows of the feed under
   * the feed order: the waiting reviews pin to the top, oldest first, then the live records, then
   * the settles, newest first. Every row opens the tab of its record. */
  private renderTasks(): void {
    this.taskList.replaceChildren();
    const rows = this.taskRows(false).sort(sortFeed);
    for (const event of rows) {
      const row = this.buildRow(event, event.meta);
      row.title = 'Open the task record.';
      row.addEventListener('click', () => {
        if (typeof event.id === 'string') {
          this.openSubject({ kind: 'task', id: event.id });
        }
      });
      this.taskList.append(row);
    }
    if (rows.length === 0) {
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
      const live = job.enabled && job.nextRunAt !== null;
      const meta = [scheduleLabel(job.schedule)];
      if (!job.enabled) {
        meta.push('paused');
      } else if (!job.nextRunAt) {
        meta.push('no next run');
      } else {
        meta.push(`next ${clockOf(job.nextRunAt)}`);
      }
      if (job.lastError) {
        meta.push('last fire failed');
      }
      if (waits) {
        meta.push('1 to review');
      }
      rows.push({
        job,
        event: {
          id: job.id,
          kind: 'job',
          title: job.title,
          meta: meta.join(' · '),
          // The time column reads the next fire, or the last one of a job that holds no next fire.
          time: job.nextRunAt || job.lastRunAt ? clockOf(job.nextRunAt ?? job.lastRunAt ?? '') : '',
          sortTime: Date.parse(job.nextRunAt ?? job.lastRunAt ?? job.createdAt) || 0,
          state: (waits ? 'pending' : live ? 'live' : 'completed') as RailEvent['state'],
          outcome: null,
          conflicted: false,
        },
      });
    }
    rows.sort((left, right) => sortFeed(left.event, right.event));
    for (const { event, job } of rows) {
      const row = this.buildRow(event, event.meta);
      row.title = 'Open the job and the record of its latest fire.';
      row.addEventListener('click', () => {
        this.openSubject({ kind: 'job', id: job.id });
      });
      this.scheduleList.append(row);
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
