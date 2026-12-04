/**
 * The left rail of the workspace window: a strip of section icons beside the open panel.
 * The events panel lists three sources in one feed: the permission requests of the gate, the
 * patch proposals of the write tool, and the task records. A request waits as a pending row until
 * the approval card of its tab resolves it, and a patch waits until the user reviews it. A pending
 * approval row click activates the tab that holds the card, and a pending patch row click opens
 * its review in the center workspace. The files panel lists the workspace directory as a read-only
 * tree with lazy folder expansion. The tasks panel lists the task records: a waiting review pins
 * to the top, a row click opens the task board on its record, and the footer link opens the board
 * plain. The schedule panel lists the scheduled jobs: a job whose latest record waits for the user
 * pins to the top, a row click opens the task board on that record, and the right click offers the
 * pause, the resume, and the removal. An icon click on the open section minimizes the rail to the
 * strip, and any icon click opens its section again.
 */

import type { PermissionGate, PermissionRequestInfo } from './permission-gate.js';
import { showContextMenu } from './context-menu.js';
import { requireElement } from './dom.js';
import { joinPath, listDirectoryNames, realPath, statPath } from './file-system.js';
import { patchCounts, patchWaitsForReview, type PatchStore } from './patch-store.js';
import type { TaskStatus } from '../shared/tasks.js';
import type { JobRecord } from '../shared/jobs.js';
import { pathAccessMode, type PathRule, type PathRuleMode } from '../shared/permissions.js';
import { isAbsolutePath, workspacePathSegments } from '../shared/workspace.js';
import { createAccessIndicator, createIcon, fileIconKind, type IconName } from './icons.js';
import { translateMessage } from './locale/index.js';
import type { JobStore } from './job-store.js';
import { jobLatestRecord, jobScheduleLabel } from './task-board.js';
import type { TaskStore } from './task-store.js';

/** The dependencies the rail works with. */
export interface RailDeps {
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

/** Reads the row title of one request: the action over the target. */
function eventTitleOf(request: PermissionRequestInfo): string {
  return `${request.action} — ${request.target}`;
}

/** Reads the row meta of one request: the principal and the source that asked. */
function eventMetaOf(request: PermissionRequestInfo): string {
  return request.source ? `${request.principal} · ${request.source}` : request.principal;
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
    event.state = 'completed';
    event.outcome = approve ? 'approved' : 'denied';
    this.renderEvents();
  }

  /** Reads the pending requests of the gate into the feed: new ids join as pending, missing ids complete. */
  private syncPending(): void {
    const pending = this.deps.gate?.pendingRequests() ?? [];
    const live = new Set(pending.map((request) => request.id));
    for (const event of this.events) {
      if (event.state === 'pending' && typeof event.id === 'number' && !live.has(event.id)) {
        // The request left the queue outside the rail, for example through a rule change.
        event.state = 'completed';
        event.outcome = 'resolved';
      }
    }
    for (const request of pending) {
      if (this.events.some((event) => event.id === request.id && event.kind === 'approval')) {
        continue;
      }
      const arrived = Date.now();
      this.events.unshift({
        id: request.id,
        kind: 'approval',
        title: eventTitleOf(request),
        meta: eventMetaOf(request),
        time: new Date(arrived).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
        sortTime: arrived,
        state: 'pending',
        outcome: null,
        conflicted: false,
      });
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
    return store.listPatches().map((record) => {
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

  /** Reads the task records of the store as rows, for the events tab and the tasks panel. The
   * feed prefixes the kind, because it mixes three sources. A review row waits for the user; the
   * live states show the work in flight; a settle completes. */
  private taskRows(inFeed: boolean): RailEvent[] {
    const store = this.deps.taskStore;
    if (!store) {
      return [];
    }
    return store.list().map((task) => {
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

  /** Builds one feed row: the state classes, the body with the title and the meta line, and the
   * time. The caller wires the click and the menu of the row. */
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

  /** Re-renders the events feed and the pending count. The waiting events pin to the top, oldest
   * first, so nothing that needs an answer sinks under the history. The live task rows follow,
   * then the completed events, newest first. */
  private renderEvents(): void {
    this.eventList.replaceChildren();
    const merged = [...this.events, ...this.patchRows(), ...this.taskRows(true)].sort(sortFeed);
    const visible = merged.filter((event) =>
      this.filter === 'all' ? true : this.filter === 'pending' ? event.state === 'pending' : event.state === 'completed',
    );
    for (const event of visible) {
      const row = this.buildRow(event, event.state === 'completed' ? `${event.meta} · ${event.outcome}` : event.meta);
      if (event.state === 'pending' && event.kind === 'approval') {
        row.title = 'Open the tab that holds the approval card.';
        row.addEventListener('click', () => {
          const request = this.deps.gate?.pendingRequests().find((candidate) => candidate.id === event.id);
          if (request) {
            this.deps.openTab(request.source);
          }
        });
      }
      // Every task row opens the board, which carries the dispatch and the review actions.
      if (event.kind === 'task') {
        row.title = 'Open the task board.';
        row.addEventListener('click', () => {
          this.deps.openTaskBoard(typeof event.id === 'string' ? event.id : null);
        });
      }
      // The right click of one event row offers its single deletion: one patch record, or one
      // completed approval row. A waiting approval card answers no deletion, so it opens none.
      row.addEventListener('contextmenu', (menu) => {
        menu.preventDefault();
        if (event.kind === 'patch') {
          showContextMenu(menu.clientX, menu.clientY, [
            {
              label: 'Delete patch record',
              danger: true,
              title: 'Deletes the record and its file. A waiting patch leaves without a notice.',
              run: () => {
                if (typeof event.id === 'number') {
                  void this.deps.patchStore?.deletePatch(event.id);
                }
              },
            },
          ]);
          return;
        }
        if (event.state === 'completed') {
          showContextMenu(menu.clientX, menu.clientY, [
            {
              label: 'Delete event',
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
        }
      });
      if (event.kind === 'patch') {
        let hint = 'Open the read-only review of the resolved patch.';
        if (event.state === 'pending') {
          hint = event.conflicted ?
            'Open the review of the conflicting patch. Hold CTRL to open it in its own tab.' :
            'Open the review of the patch. Hold CTRL to open it in its own tab.';
        }
        row.title = hint;
        row.addEventListener('click', (click) => {
          if (typeof event.id === 'number') {
            this.deps.openPatch(event.id, click.ctrlKey);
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
   * the settles, newest first. Every row opens the task board on its record, and the right click
   * of one settle offers its removal. */
  private renderTasks(): void {
    this.taskList.replaceChildren();
    const rows = this.taskRows(false).sort(sortFeed);
    for (const event of rows) {
      const row = this.buildRow(event, event.meta);
      row.title = 'Open the task board on this record.';
      row.addEventListener('click', () => {
        this.deps.openTaskBoard(typeof event.id === 'string' ? event.id : null);
      });
      if (event.state === 'completed') {
        row.addEventListener('contextmenu', (menu) => {
          menu.preventDefault();
          showContextMenu(menu.clientX, menu.clientY, [
            {
              label: 'Delete task record',
              danger: true,
              title: 'Deletes the record and its file.',
              run: () => {
                void this.deps.taskStore?.remove(String(event.id));
              },
            },
          ]);
        });
      }
      this.taskList.append(row);
    }
    if (rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'rail-empty';
      empty.textContent = 'No task record exists.';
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
      const live = job.enabled && job.nextRunAt !== null;
      const clock = (instant: string): string => new Date(instant).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      const meta = [jobScheduleLabel(job.schedule)];
      if (!job.enabled) {
        meta.push(translateMessage('tasks', 'jobPaused'));
      } else if (!job.nextRunAt) {
        meta.push(translateMessage('tasks', 'jobNoNext'));
      } else {
        meta.push(translateMessage('tasks', 'jobNext', { time: clock(job.nextRunAt) }));
      }
      if (job.lastError) {
        meta.push(translateMessage('tasks', 'jobFailed'));
      }
      if (waits) {
        meta.push(translateMessage('tasks', 'jobWaitingOne'));
      }
      rows.push({
        job,
        event: {
          id: job.id,
          kind: 'job',
          title: job.title,
          meta: meta.join(' · '),
          // The time column reads the next fire, or the last one of a job that holds no next fire.
          time: job.nextRunAt || job.lastRunAt ? clock(job.nextRunAt ?? job.lastRunAt ?? '') : '',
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
      row.title = translateMessage('tasks', 'jobRowTitle');
      row.addEventListener('click', () => {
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
