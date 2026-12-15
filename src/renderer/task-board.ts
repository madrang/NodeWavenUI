/**
 * The task board building blocks: the record cards, their edit and dispatch forms, and the
 * state groups. The view folder (`views/task-board/`) owns the static skeleton — the create
 * form and the groups container — and mounts these builders over it. Every control calls the
 * store or the session callbacks of the app, so the board keeps no task state of its own.
 */

import { renderMarkdown } from './text/render.js';
import { currentLanguage, translateMessage } from './locale/index.js';
import { buildTaskAskCard } from './chat-cards/render.js';
import { attachPickList } from './pick-list/pick-list.js';
import { nestTaskTree, taskBlockers, type RailState, type TaskTreeNode, type TaskTreeRow } from './rail-cards/card.js';
import {
  TASK_MIN_TOKEN_CAP,
  TASK_MIN_TURN_CAP,
  TASK_PRIORITY_DEFAULT,
  TASK_PRIORITY_MAX,
  TASK_STATUSES,
  taskEvidenceLabel,
  taskIsLive,
  taskWaitsOnCard,
  type TaskDispatchMode,
  type TaskRecord,
  type TaskStatus,
} from '../shared/tasks.js';
import type { JobRecord, JobSchedule } from '../shared/jobs.js';
import type { JobStore } from './job-store.js';
import type { TaskStore } from './task-store.js';
import type { PathRule } from '../shared/permissions.js';

/** The deps the board needs beside the store. */
export interface TaskBoardDeps {
  readonly store: TaskStore;
  /** The job store of the page. The create form schedules a job through it. */
  readonly jobs: JobStore;
  /** Reads the known paths of the workspace. The work folder field of the forms offers them by name. */
  readonly knownPaths: () => readonly PathRule[];
  /** Lists the queued permission requests. A card whose session waits shows that it waits. */
  readonly pendingRequests: () => readonly { readonly source: string | null }[];
  /** Tells the board that a permission request was queued or resolved. Answers the end of the
   * subscription. Absent when the page holds no permission gate. */
  readonly subscribePermissions?: (listener: () => void) => () => void;
  /** Dispatches one task, through the same path the tasks tool takes: the record joins the queue,
   * then its session starts. A refusal reaches the log of the app. */
  readonly dispatch: (id: string, mode: TaskDispatchMode, sessionFileId: string | null) => void;
  /** Returns one failed task and the children it failed to the queue, on the named session. A
   * refusal reaches the log of the app. */
  readonly retry: (id: string, mode: TaskDispatchMode, sessionFileId: string | null) => void;
  /** Tells the board that the list of the chat sessions changed: a chat opened or closed. The
   * session pickers of the cards read that list. Answers the end of the subscription. */
  readonly subscribeSessions: (listener: () => void) => () => void;
  /** Opens a new chat that waits for one draft task. The send of that chat dispatches the task. */
  readonly openTaskChat: (taskId: string) => void;
  /** Activates the chat tab of one session, so Open session jumps to the conversation. */
  readonly openSession: (chatId: number) => void;
  /** Reads the chat sessions a dispatch can bind: file id and title pairs. */
  readonly sessions: () => readonly { fileId: string; title: string }[];
  /** Returns one review to its session with the comment of the user. */
  readonly returnTask: (id: string, comment: string | null) => void;
  /** Answers the question of a blocked task. The answer lands in its session, and the task runs on. */
  readonly answerTask: (id: string, answer: string) => void;
  /** Saves one record as a task template that keeps its brief, its checklist, its plan, and its category. */
  readonly saveTemplate: (id: string) => void;
  /** Removes one task template. The tasks that came from it stay as they are. */
  readonly removeTemplate: (id: string) => void;
  /** Puts one settled record away in the `archive/` folder. */
  readonly archive: (id: string) => void;
  /** Brings one archived record back to the live lists. */
  readonly restore: (id: string) => void;
}

/** The edit draft of one card: the text of its fields, the text of its cap fields, and the status
 * choice. Null keeps the stored status. */
export interface BoardDraft {
  title: string;
  description: string;
  goal: string;
  maxTokens: string;
  maxTurns: string;
  timeoutMin: string;
  /** True when the user typed in the time field. A save writes the limit then, and keeps the
   * stored one otherwise, because the field shows whole minutes. */
  timeoutTouched: boolean;
  priority: string;
  goals: string;
  category: string;
  workPath: string;
  /** True when the user typed in the work folder field. A save resolves the folder then, and keeps
   * the stored one otherwise, so a folder that disappeared blocks no other edit. */
  workPathTouched: boolean;
  /** The text of the ask limit field. An empty field takes the default of the workspace. */
  maxAsks: string;
  /** True when the user typed in the ask limit field. A save writes the limit then, and keeps the
   * stored one otherwise. */
  maxAsksTouched: boolean;
  status: TaskStatus | null;
}

/** The edit state of the board: which card sits in its edit form, the unsaved drafts and the typed
 * answers that survive a re-render so a settle elsewhere never eats a typed change, the cards that
 * sit open, and the category filter. An empty filter shows every category. */
export interface BoardEditState {
  readonly store: TaskStore;
  editingId: string | null;
  categoryFilter: string;
  readonly drafts: Map<string, BoardDraft>;
  /** The typed answer of each ask card, so a re-render keeps the text. */
  readonly answers: Map<string, string>;
  /** The ids of the records whose cards sit open. Every card sits collapsed, and each render builds
   * the cards again, so a card opens again from this set alone. */
  readonly openIds: Set<string>;
  readonly requestRender: () => void;
}

/** The state groups of the board, in display order, with their dictionary keys. The review stands
 * alone, the live states follow, and every settled state closes the board. A family of records
 * lists in one group, the group of its most urgent member, which `familyState` names. */
/** The state group of one record on the board. */
type BoardGroup = {
  readonly labelKey: 'groupReview' | 'groupLive' | 'groupSettled';
  readonly familyState: RailState;
};

const GROUPS: readonly BoardGroup[] = [
  { labelKey: 'groupReview', familyState: 'pending' },
  { labelKey: 'groupLive', familyState: 'live' },
  { labelKey: 'groupSettled', familyState: 'completed' },
];

/** Reads the state of one record in the tree of the board: the review waits, every other live
 * record lives, and a settled record settled. */
function familyStateOf(status: TaskStatus): RailState {
  if (status === 'review') {
    return 'pending';
  }
  return taskIsLive(status) ? 'live' : 'completed';
}

/** Reads the blockers that still hold one record, each as its title and its status. The rail cards
 * and the cards of the board read the same names. Empty when the record waits on none. */
export function taskBlockerLabels(task: TaskRecord, records: readonly TaskRecord[]): string[] {
  return taskBlockers(task, records, {
    status: (status) => translateMessage('tasks', 'status', status),
    missing: (id) => translateMessage('tasks', 'missingBlocker', { id }),
  });
}

/** The blockers of one record as a card shows them: the name of each blocker, and the line that
 * lists them. */
interface BlockerLine {
  readonly labels: string[];
  readonly line: string;
}

/** Reads the blockers of one record as a card shows them, or null when it waits on none. */
function blockerLine(task: TaskRecord, records: readonly TaskRecord[]): BlockerLine | null {
  const labels = taskBlockerLabels(task, records);
  if (labels.length === 0) {
    return null;
  }
  return { labels, line: translateMessage('tasks', 'blockedByLine', { tasks: labels.join(', ') }) };
}

/** The record of one card of the board with its place in the tree of the records: the records the
 * titles of the blockers read from, and the depth of the card under its parent. */
interface BoardTree {
  readonly records: readonly TaskRecord[];
  readonly depth: number;
}

/** Orders the records of the board as trees: the newest record first, the way the store lists
 * them, so a family keeps the place of the member that leads it. */
function newestFirst(left: { readonly sortTime: number }, right: { readonly sortTime: number }): number {
  return right.sortTime - left.sortTime;
}

/** One record of the board with the fields the tree of the records reads. */
interface BoardRow extends TaskTreeRow {
  readonly task: TaskRecord;
}

/** Nests one list of records as the trees of the board. */
function nestRecords(records: readonly TaskRecord[]): TaskTreeNode<BoardRow>[] {
  return nestTaskTree(
    records.map((task) => ({
      task,
      id: task.id,
      parentTaskId: task.parentTaskId,
      sortTime: Date.parse(task.createdAt),
      state: familyStateOf(task.status),
    })),
    newestFirst,
  );
}

/** Reads one cap field of the board: a whole number above zero, or null for an empty or invalid field. */
export function readCapInput(value: string): number | null {
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

/** Reads the ask limit field of the board: a whole number from zero up, where zero turns asking
 * off, or null for an empty or invalid field. An empty field takes the default of the workspace. */
export function readAskInput(value: string): number | null {
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  return trimmed.length > 0 && Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** Reads one multi-line field of the board as a list: one item per line, and the empty lines drop out. */
export function readLines(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** The locale of each language of the app, for the weekday names. */
const WEEKDAY_LOCALES: Readonly<Record<string, string>> = { en: 'en', fr: 'fr' };

/** Reads the name of one weekday, in the language of the app. The numbering follows `Date.getDay()`. */
export function weekdayName(day: number): string {
  // The fourth of January 2026 is a Sunday.
  return new Date(2026, 0, 4 + day).toLocaleDateString(WEEKDAY_LOCALES[currentLanguage()] ?? 'en', { weekday: 'short' });
}

/** Reads one instant as a clock time: the hour and the minute, with the date when asked. */
function clockOf(instant: string, withDate = false): string {
  const date = new Date(instant);
  return withDate ?
    date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) :
    date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** Reads the label of one schedule, the way the rail and the board name it. */
export function jobScheduleLabel(schedule: JobSchedule): string {
  if (schedule.kind === 'once') {
    return translateMessage('tasks', 'jobOnceAt', { time: clockOf(schedule.at, true) });
  }
  if (schedule.kind === 'interval') {
    // The dictionary carries one label per unit and per number: `jobEveryMinute` and `jobEveryMinutes`.
    const unit = schedule.unit.charAt(0).toUpperCase() + schedule.unit.slice(1);
    return translateMessage('tasks', `jobEvery${schedule.every === 1 ? unit : `${unit}s`}`, { every: String(schedule.every) });
  }
  if (schedule.weekdays.length === 0) {
    return translateMessage('tasks', 'jobDailyAt', { time: schedule.time });
  }
  return translateMessage('tasks', 'jobAtDays', { time: schedule.time, days: schedule.weekdays.map(weekdayName).join(', ') });
}

/** Reads the record of the latest fire of one job that created one. Null when no fire did, or when
 * the record left the store. */
export function jobLatestRecord(job: JobRecord, store: TaskStore): TaskRecord | null {
  const last = [...job.runs].reverse().find((run) => run.taskId);
  return last?.taskId ? store.get(last.taskId) : null;
}

/** Attaches the pick list of a work folder field: the known paths, each by its name, or by its
 * path without a name, with the path as its second line. A denied path stays out, because no task
 * works there. The list reads the paths on each open, so a changed setting shows at once. */
export function attachWorkFolderPickList(input: HTMLInputElement, rules: () => readonly PathRule[]): void {
  attachPickList(input, {
    items: () =>
      rules()
        .filter((rule) => rule.mode !== 'deny')
        .map((rule) => {
          const value = rule.name || rule.path;
          return rule.name ? { value, label: value, detail: rule.path } : { value, label: value };
        }),
    emptyText: translateMessage('tasks', 'workPathNoMatch'),
    label: translateMessage('tasks', 'workPathListLabel'),
  });
}

/** Reads the label of one work folder for a card: the name of the known path that names it, else
 * the name of the folder. */
export function workPathLabel(workPath: string, rules: readonly PathRule[]): string {
  const known = rules.find((rule) => rule.name && (workPath === rule.path || workPath.endsWith(`/${rule.path}`)));
  return known?.name ?? workPath.slice(workPath.lastIndexOf('/') + 1);
}

/** The categories of the live records and of the archived ones, in order, each once. */
export function boardCategories(store: TaskStore): string[] {
  const names = [...store.list(), ...store.archived()].map((task) => task.category).filter((name) => name.length > 0);
  return [...new Set(names)].sort();
}

/** Fills one select with the categories of the board: the first option shows every category. */
export function fillCategoryFilter(select: HTMLSelectElement, store: TaskStore, current: string): void {
  select.replaceChildren();
  const all = document.createElement('option');
  all.value = '';
  all.textContent = translateMessage('tasks', 'categoryFilterAll');
  select.append(all);
  for (const name of boardCategories(store)) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    select.append(option);
  }
  // A filter that names a category the board lost reads as every category.
  select.value = boardCategories(store).includes(current) ? current : '';
}

/** Fills the template select of the create form: the first option names no template. */
export function fillTemplateSelect(select: HTMLSelectElement, store: TaskStore): void {
  select.replaceChildren();
  const none = document.createElement('option');
  none.value = '';
  none.textContent = translateMessage('tasks', 'templateNone');
  select.append(none);
  for (const template of store.templates()) {
    const option = document.createElement('option');
    option.value = template.id;
    option.textContent = template.category ? `[${template.category}] ${template.title}` : template.title;
    select.append(option);
  }
  select.value = '';
}

/** The caps of one record in whole minutes, at least one, so a short limit never reads as zero. */
function minutesOf(timeoutMs: number): string {
  return String(Math.max(1, Math.round(timeoutMs / 60_000)));
}

/** Fills one priority select of the board forms with the levels from zero to the maximum, and
 * selects the level of one record. The queue starts the higher numbers first. */
export function fillPrioritySelect(select: HTMLSelectElement, priority: number): void {
  for (let level = 0; level <= TASK_PRIORITY_MAX; level += 1) {
    const option = document.createElement('option');
    option.value = String(level);
    option.textContent = translateMessage('tasks', 'priorityShort', { priority: String(level) });
    select.append(option);
  }
  select.value = String(priority);
}

/** The priority select of the edit form of one card. */
function prioritySelect(priority: number): HTMLSelectElement {
  const select = document.createElement('select');
  select.className = 'task-priority-select';
  select.title = translateMessage('tasks', 'createPriorityTitle');
  fillPrioritySelect(select, priority);
  return select;
}

/** The button variants of the board cards. A push button sits at the right end of its row. */
interface ButtonOptions {
  readonly primary?: boolean;
  readonly danger?: boolean;
  readonly push?: boolean;
}

/** Builds one plain button the board cards use. */
function button(label: string, run: () => void, options: ButtonOptions = {}): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'task-board-button';
  if (options.primary) {
    element.classList.add('primary');
  }
  if (options.danger) {
    element.classList.add('danger');
  }
  if (options.push) {
    element.classList.add('push');
  }
  element.textContent = label;
  element.addEventListener('click', () => {
    run();
  });
  return element;
}

/** Builds one number field of the board forms. A cap reads as a whole number from its minimum. */
function numberInput(value: string, placeholder: string, min = 1): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'number';
  input.min = String(min);
  input.step = '1';
  input.value = value;
  input.placeholder = placeholder;
  return input;
}

/** The edit draft of one card: the one its form holds, or a fresh copy of the record. */
function draftOf(task: TaskRecord, edit: BoardEditState): BoardDraft {
  const existing = edit.drafts.get(task.id);
  if (existing) {
    return existing;
  }
  const draft: BoardDraft = {
    title: task.title,
    description: task.description,
    goal: task.goal,
    maxTokens: task.maxTokens ? String(task.maxTokens) : '',
    maxTurns: task.maxTurns ? String(task.maxTurns) : '',
    timeoutMin: task.timeoutMs ? minutesOf(task.timeoutMs) : '',
    timeoutTouched: false,
    priority: String(task.priority),
    goals: task.goals.map((goal) => goal.text).join('\n'),
    category: task.category,
    workPath: task.workPath ?? '',
    workPathTouched: false,
    maxAsks: typeof task.maxAsks !== 'number' ? '' : String(task.maxAsks),
    maxAsksTouched: false,
    status: null,
  };
  edit.drafts.set(task.id, draft);
  return draft;
}

/** True for a record that retries: it failed, or a limit ended it. */
function retries(task: TaskRecord): boolean {
  return task.status === 'failed' || task.status === 'exhausted' || task.status === 'timeout';
}

/** The line of the note of one record, when it holds one. The note names why the record settled:
 * the reason of a failure, the blocker that ended it, or the comment of a cancel. Null without a
 * note. */
function noteLine(task: TaskRecord): HTMLElement | null {
  if (!task.note) {
    return null;
  }
  const note = document.createElement('p');
  note.className = 'task-board-note';
  note.textContent = translateMessage('tasks', 'notePrefix', { note: task.note });
  return note;
}

/** Appends the session picker of one draft or failed record to the given actions row and answers
 * its button, so the caller places the button after its neighbors. Null on any other record. A
 * draft dispatches onto a new chat that waits for it, or onto a picked session. A record that
 * retries uses the same picker: a new chat by default, and the chat of its ended run stays
 * selected while that chat is open. */
function buildDispatch(deps: TaskBoardDeps, task: TaskRecord, actions: HTMLElement): HTMLButtonElement | null {
  if (task.status !== 'draft' && !retries(task)) {
    return null;
  }
  const retry = retries(task);
  const sessions = deps.sessions();
  const label = document.createElement('span');
  label.className = 'task-board-label';
  label.textContent = translateMessage('tasks', 'sessionLabel');
  const select = document.createElement('select');
  select.title = translateMessage('tasks', 'sessionTitle');
  const fresh = document.createElement('option');
  fresh.value = '';
  fresh.textContent = translateMessage('tasks', 'sessionNew');
  select.append(fresh);
  for (const session of sessions) {
    const option = document.createElement('option');
    option.value = session.fileId;
    option.textContent = session.title;
    select.append(option);
  }
  if (retry && task.sessionFileId && sessions.some((session) => session.fileId === task.sessionFileId)) {
    select.value = task.sessionFileId;
  }
  const run = async (): Promise<void> => {
    if (retry) {
      deps.retry(task.id, select.value ? 'session' : 'new-session', select.value || null);
      return;
    }
    if (!select.value) {
      // A new session opens as a chat that waits for the task. Its send dispatches the task with the picks of that tab.
      deps.openTaskChat(task.id);
      return;
    }
    deps.dispatch(task.id, 'session', select.value);
  };
  actions.append(label, select);
  return button(translateMessage('tasks', retry ? 'retry' : 'dispatch'), () => {
    void run();
  }, { primary: true });
}

/** Builds the status badge of one card in its edit state: the badge becomes a select over every
 * status, so the user hand-overrides the record. The choice rides the edit draft and applies on
 * Save. */
function buildStatusChoice(task: TaskRecord, edit: BoardEditState): HTMLSelectElement {
  const select = document.createElement('select');
  select.className = 'task-board-status';
  select.title = translateMessage('tasks', 'statusTitle');
  for (const status of TASK_STATUSES) {
    const option = document.createElement('option');
    option.value = status;
    option.textContent = status;
    select.append(option);
  }
  select.value = edit.drafts.get(task.id)?.status ?? task.status;
  select.addEventListener('change', () => {
    draftOf(task, edit).status = select.value as TaskStatus;
  });
  return select;
}

/** Builds one labeled field of the board forms: the label row, with an optional hint at its right,
 * over the control. The create form carries the same structure in its template. */
function boardField(label: string, control: HTMLElement, hint = ''): HTMLLabelElement {
  const field = document.createElement('label');
  field.className = 'task-board-field';
  const head = document.createElement('span');
  head.className = 'task-board-field-head';
  const text = document.createElement('span');
  text.className = 'task-board-field-label';
  text.textContent = label;
  head.append(text);
  if (hint) {
    const note = document.createElement('span');
    note.className = 'task-board-field-hint';
    note.textContent = hint;
    head.append(note);
  }
  field.append(head, control);
  return field;
}

/** Builds one section of the board forms: its heading over its content. */
function boardSection(heading: string, ...content: HTMLElement[]): HTMLElement {
  const section = document.createElement('div');
  section.className = 'task-board-section';
  const title = document.createElement('h3');
  title.className = 'task-board-section-heading';
  title.textContent = heading;
  section.append(title, ...content);
  return section;
}

/** Builds the edit form of one card over the saved draft, with Save and Cancel: the labeled fields
 * of the create form in one column, the short fields paired, the caps on one row. The inputs write
 * the draft on every change, so a re-render keeps the typed text. The status choice of the head
 * select applies with the same Save. The work folder field offers the known paths through the
 * shared pick list. */
function buildEditForm(task: TaskRecord, edit: BoardEditState, rules: () => readonly PathRule[]): HTMLElement {
  const form = document.createElement('form');
  form.className = 'task-board-edit';
  const draft = draftOf(task, edit);
  const title = document.createElement('input');
  title.type = 'text';
  title.value = draft.title;
  title.placeholder = translateMessage('tasks', 'editTitlePlaceholder');
  const description = document.createElement('textarea');
  description.value = draft.description;
  description.placeholder = translateMessage('tasks', 'editBriefPlaceholder');
  const goal = document.createElement('input');
  goal.type = 'text';
  goal.value = draft.goal;
  goal.placeholder = translateMessage('tasks', 'editGoalPlaceholder');
  // The token budget takes the smallest cap a record takes: a smaller one sits at the wrap-up reserve from the first round.
  const maxTokens = numberInput(draft.maxTokens, translateMessage('tasks', 'editTokensPlaceholder'), TASK_MIN_TOKEN_CAP);
  const maxTurns = numberInput(draft.maxTurns, translateMessage('tasks', 'editTurnsPlaceholder'), TASK_MIN_TURN_CAP);
  const timeoutMin = numberInput(draft.timeoutMin, translateMessage('tasks', 'editTimeoutPlaceholder'));
  // The ask limit takes zero, the value that turns asking off. The tip names what an empty field and a zero mean.
  const maxAsks = numberInput(draft.maxAsks, translateMessage('tasks', 'editAsksPlaceholder'), 0);
  maxAsks.title = translateMessage('tasks', 'asksTitle');
  const priority = prioritySelect(Number(draft.priority));
  const goals = document.createElement('textarea');
  goals.value = draft.goals;
  goals.placeholder = translateMessage('tasks', 'editGoalsPlaceholder');
  const category = document.createElement('input');
  category.type = 'text';
  category.value = draft.category;
  category.placeholder = translateMessage('tasks', 'editCategoryPlaceholder');
  // The work folder takes the name or the path of a known path, or an absolute path. An empty
  // field returns the task to the workspace folder.
  const workPath = document.createElement('input');
  workPath.type = 'text';
  workPath.value = draft.workPath;
  workPath.placeholder = translateMessage('tasks', 'editWorkPathPlaceholder');
  workPath.title = translateMessage('tasks', 'workPathTitle');
  workPath.autocomplete = 'off';
  workPath.spellcheck = false;
  attachWorkFolderPickList(workPath, rules);
  for (
    const [input, key] of [
      [title, 'title'],
      [description, 'description'],
      [goal, 'goal'],
      [maxTokens, 'maxTokens'],
      [maxTurns, 'maxTurns'],
      [timeoutMin, 'timeoutMin'],
      [maxAsks, 'maxAsks'],
      [priority, 'priority'],
      [goals, 'goals'],
      [category, 'category'],
      [workPath, 'workPath'],
    ] as const
  ) {
    input.addEventListener('input', () => {
      (draft as unknown as Record<string, string>)[key] = input.value;
    });
  }
  timeoutMin.addEventListener('input', () => {
    draft.timeoutTouched = true;
  });
  maxAsks.addEventListener('input', () => {
    draft.maxAsksTouched = true;
  });
  workPath.addEventListener('input', () => {
    draft.workPathTouched = true;
    workPath.setCustomValidity('');
  });
  const save = button(translateMessage('tasks', 'save'), () => undefined, { primary: true });
  save.type = 'submit';
  // The submit runs the save for the click and the Enter key alike, and the prevented default
  // keeps the form from navigating the workspace page.
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void (async () => {
      // A cap follows its field: a number sets it, and an empty field clears it. The time field
      // shows whole minutes, so a field the user did not touch keeps the stored limit whole.
      const minutes = readCapInput(timeoutMin.value);
      try {
        await edit.store.update(task.id, {
          title: title.value.trim() || task.title,
          description: description.value.trim(),
          goal: goal.value.trim(),
          ...(draft.status && draft.status !== task.status ? { status: draft.status } : {}),
          maxTokens: readCapInput(maxTokens.value),
          maxTurns: readCapInput(maxTurns.value),
          ...(draft.timeoutTouched ? { timeoutMs: minutes ? minutes * 60_000 : null } : {}),
          // An untouched ask field keeps the stored limit, and an emptied one returns the task to the default of the workspace.
          ...(draft.maxAsksTouched ? { maxAsks: readAskInput(maxAsks.value) } : {}),
          priority: Number(priority.value),
          goals: readLines(goals.value),
          category: category.value.trim(),
          // An untouched field keeps the stored folder. An emptied one returns the task to the workspace directory.
          ...(draft.workPathTouched ? { workPath: workPath.value.trim() } : {}),
        });
      } catch (error) {
        // The core refuses a work folder it cannot read or that denies every access. The field
        // shows the reason, and the form stays open.
        workPath.setCustomValidity(error instanceof Error ? error.message : String(error));
        workPath.reportValidity();
        return;
      }
      edit.drafts.delete(task.id);
      edit.editingId = null;
      edit.requestRender();
    })();
  });
  const controls = document.createElement('div');
  controls.className = 'task-board-row';
  controls.append(
    save,
    button(translateMessage('tasks', 'cancel'), () => {
      edit.drafts.delete(task.id);
      edit.editingId = null;
      edit.requestRender();
    }),
  );
  // The short fields pair up, and the caps share one row under the heading of the limits.
  const pair = document.createElement('div');
  pair.className = 'task-board-form-grid';
  pair.append(
    boardField(translateMessage('tasks', 'fieldLabelCategory'), category),
    boardField(translateMessage('tasks', 'fieldLabelWorkPath'), workPath),
  );
  const caps = document.createElement('div');
  caps.className = 'task-board-cap-fields';
  caps.append(
    boardField(translateMessage('tasks', 'fieldLabelTokens'), maxTokens),
    boardField(translateMessage('tasks', 'fieldLabelTurns'), maxTurns),
    boardField(translateMessage('tasks', 'fieldLabelTimeout'), timeoutMin),
    boardField(translateMessage('tasks', 'fieldLabelAsks'), maxAsks),
    boardField(translateMessage('tasks', 'fieldLabelPriority'), priority),
  );
  const asksNote = document.createElement('p');
  asksNote.className = 'task-board-asks-note';
  asksNote.textContent = translateMessage('tasks', 'fieldAsksNote');
  form.append(
    boardField(translateMessage('tasks', 'fieldLabelTitle'), title),
    boardField(translateMessage('tasks', 'fieldLabelBrief'), description),
    boardField(
      translateMessage('tasks', 'fieldLabelGoal'),
      goal,
      translateMessage('tasks', 'fieldHintGoal'),
    ),
    boardField(
      translateMessage('tasks', 'fieldLabelGoals'),
      goals,
      translateMessage('tasks', 'fieldHintGoals'),
    ),
    pair,
    boardSection(translateMessage('tasks', 'fieldSectionLimits'), caps, asksNote),
    controls,
  );
  return form;
}

/** Builds one collapsed card of the board as a `details` element that holds its head as the
 * summary. Each render builds the cards again, so the open state of a card lives in the edit state:
 * the card opens again while the user left it open. */
function disclosure(id: string, edit: BoardEditState): HTMLDetailsElement {
  const card = document.createElement('details');
  card.open = edit.openIds.has(id);
  card.addEventListener('toggle', () => {
    // A toggle queued before a rerender can fire on a detached element and must not change state.
    if (!card.isConnected) {
      return;
    }
    if (card.open) {
      edit.openIds.add(id);
    } else {
      edit.openIds.delete(id);
    }
  });
  return card;
}

/** Builds one card of the board. A card is a disclosure that sits collapsed: its head is the
 * summary, and its body holds the record and its actions. A card in its edit state is an article
 * that shows the form alone in its body, and its status badge becomes the status select. */
function buildCard(deps: TaskBoardDeps, task: TaskRecord, edit: BoardEditState, tree: BoardTree): HTMLElement {
  const editing = edit.editingId === task.id;
  // The card of the edit form is an article with a plain head: a click on the status select of
  // that head would toggle a summary.
  const card: HTMLElement = editing ? document.createElement('article') : disclosure(task.id, edit);
  card.className = `task-board-card ${task.status}`;
  card.dataset.taskId = task.id;
  // A child card sits under the card of its parent, one depth deeper.
  if (tree.depth > 0) {
    card.classList.add('child');
    card.style.setProperty('--task-depth', String(tree.depth));
  }
  const head = document.createElement(editing ? 'div' : 'summary');
  head.className = 'task-board-card-head';
  const body = document.createElement('div');
  body.className = 'task-board-card-body';
  card.append(head, body);
  const title = document.createElement('h3');
  title.textContent = task.title;
  // The title of a collapsed card ends in an ellipsis, so the tip of the row holds the whole title.
  head.title = task.title;
  head.append(title);
  // The category of the record names its group beside the title.
  if (task.category) {
    const category = document.createElement('span');
    category.className = 'task-board-category';
    category.textContent = task.category;
    head.append(category);
  }
  // The work folder names where the session of the task does its work. The tip of the label shows
  // the whole path.
  if (task.workPath) {
    const workPath = document.createElement('span');
    workPath.className = 'task-board-workpath';
    workPath.textContent = workPathLabel(task.workPath, deps.knownPaths());
    workPath.title = task.workPath;
    head.append(workPath);
  }
  // A session that waits on a permission card spends nothing. The card names the wait, and the
  // Open session action of the card reaches the chat that answers it.
  const waits = taskWaitsOnCard(task, deps.pendingRequests());
  if (editing) {
    head.append(buildStatusChoice(task, edit));
  } else {
    const status = document.createElement('span');
    status.className = 'task-board-status';
    status.textContent = task.status;
    head.append(status);
  }
  // A priority off the default shows beside the status: the queue starts the higher numbers first.
  if (task.priority !== TASK_PRIORITY_DEFAULT) {
    const priority = document.createElement('span');
    priority.className = 'task-board-priority';
    priority.textContent = translateMessage('tasks', 'priorityShort', { priority: String(task.priority) });
    head.append(priority);
  }
  // A record that waits on its blockers says so in its head, so a collapsed card names the wait.
  // The tip of the mark names the blockers.
  const blockers = blockerLine(task, tree.records);
  if (blockers) {
    const mark = document.createElement('span');
    mark.className = 'task-board-waits';
    mark.textContent =
      blockers.labels.length === 1 ?
        translateMessage('tasks', 'waitsForOne') :
        translateMessage('tasks', 'waitsForCount', { count: String(blockers.labels.length) });
    mark.title = blockers.line;
    head.append(mark);
  }
  if (waits) {
    const line = document.createElement('p');
    line.className = 'task-board-note';
    line.textContent = translateMessage('tasks', 'waitsOnCard');
    body.append(line);
  }
  if (editing) {
    body.append(buildEditForm(task, edit, deps.knownPaths));
    return card;
  }
  if (blockers) {
    const line = document.createElement('p');
    line.className = 'task-board-blockers';
    line.textContent = blockers.line;
    body.append(line);
  }
  if (task.description) {
    const description = document.createElement('div');
    description.className = 'task-board-description md-body';
    renderMarkdown(description, task.description);
    body.append(description);
  }
  if (task.goal) {
    const goal = document.createElement('p');
    goal.className = 'task-board-goal';
    goal.textContent = translateMessage('tasks', 'goalPrefix', { goal: task.goal });
    body.append(goal);
  }
  // The checklist: a met goal carries the evidence that met it, and an open one waits for its proof.
  if (task.goals.length > 0) {
    const goals = document.createElement('ol');
    goals.className = 'task-board-goals';
    for (const entry of task.goals) {
      const item = document.createElement('li');
      item.className = entry.met ? 'met' : 'open';
      const proof = entry.evidence.map(taskEvidenceLabel).join(', ');
      item.textContent = entry.met && proof ? `${entry.text} (${proof})` : entry.text;
      goals.append(item);
    }
    body.append(goals);
  }
  // The plan the session agent wrote: one marked step per line.
  if (task.plan.length > 0) {
    const plan = document.createElement('ol');
    plan.className = 'task-board-plan';
    for (const step of task.plan) {
      const item = document.createElement('li');
      item.className = step.state;
      item.textContent = step.text;
      plan.append(item);
    }
    body.append(plan);
  }
  if (task.result) {
    const result = document.createElement('p');
    result.className = 'task-board-result';
    result.textContent = translateMessage('tasks', 'resultPrefix', { result: task.result });
    body.append(result);
  }
  // The caps show when the record carries one, the spend once a session ran a round, and the cause once a limit ended it.
  if (task.maxTokens || task.maxTurns || task.timeoutMs) {
    const caps = document.createElement('p');
    caps.className = 'task-board-caps';
    caps.textContent = translateMessage('tasks', 'capsLine', {
      tokens: task.maxTokens ? String(task.maxTokens) : '–',
      turns: task.maxTurns ? String(task.maxTurns) : '–',
      minutes: task.timeoutMs ? minutesOf(task.timeoutMs) : '–',
    });
    body.append(caps);
  }
  // An ask limit of the record shows with the asks of its stretch. A record that takes the default
  // of the workspace shows no line. Zero is a limit of its own, the one that turns asking off.
  if (typeof task.maxAsks === 'number') {
    const asks = document.createElement('p');
    asks.className = 'task-board-caps';
    asks.textContent = translateMessage('tasks', 'askLimitLine', { limit: String(task.maxAsks), asks: String(task.asks) });
    body.append(asks);
  }
  if (task.turns > 0) {
    const spend = document.createElement('p');
    spend.className = 'task-board-spend';
    spend.textContent = translateMessage('tasks', task.turns === 1 ? 'spendLineOne' : 'spendLine', {
      tokens: String(task.tokensIn + task.tokensOut),
      input: String(task.tokensIn),
      output: String(task.tokensOut),
      turns: String(task.turns),
    });
    body.append(spend);
  }
  if (task.endCause) {
    const cause = document.createElement('p');
    cause.className = 'task-board-cause';
    cause.textContent = translateMessage('tasks', 'causePrefix', { cause: task.endCause });
    body.append(cause);
  }
  const note = noteLine(task);
  if (note) {
    body.append(note);
  }
  const actions = document.createElement('div');
  actions.className = 'task-board-row';
  actions.append(
    button(translateMessage('tasks', 'edit'), () => {
      edit.editingId = task.id;
      edit.requestRender();
    }),
    button(translateMessage('tasks', 'saveTemplate'), () => {
      deps.saveTemplate(task.id);
    }),
  );
  // A blocked task shows the question of its session, and the field that answers it.
  if (task.status === 'blocked' && task.question) {
    // The typed answer survives a re-render, and it leaves with the answer.
    body.append(
      buildTaskAskCard(
        task.question,
        (text) => {
          edit.answers.delete(task.id);
          deps.answerTask(task.id, text);
        },
        {
          text: edit.answers.get(task.id) ?? '',
          keep: (text) => {
            edit.answers.set(task.id, text);
          },
        },
      ),
    );
  }
  if (task.status === 'draft' || task.status === 'queued' || task.status === 'running' || task.status === 'blocked') {
    const dispatch = buildDispatch(deps, task, actions);
    actions.append(
      button(translateMessage('tasks', 'cancel'), () => {
        void deps.store.cancel(task.id, null);
      }, { danger: true, push: true }),
    );
    if (dispatch) {
      actions.append(dispatch);
    }
  }
  if (task.status === 'running' && typeof task.sessionChatId === 'number') {
    const chatId = task.sessionChatId;
    actions.append(
      button(translateMessage('tasks', 'openSession'), () => {
        deps.openSession(chatId);
      }),
    );
  }
  if (task.status === 'review') {
    const comment = document.createElement('input');
    comment.type = 'text';
    comment.placeholder = translateMessage('tasks', 'returnCommentPlaceholder');
    actions.append(
      comment,
      button(translateMessage('tasks', 'returnAction'), () => {
        deps.returnTask(task.id, comment.value.trim() || null);
      }),
    );
    if (task.sessionChatId) {
      const chatId = task.sessionChatId;
      actions.append(
        button(translateMessage('tasks', 'openSession'), () => {
          deps.openSession(chatId);
        }),
      );
    }
    actions.append(
      button(translateMessage('tasks', 'accept'), () => {
        void deps.store.accept(task.id);
      }, { primary: true, push: true }),
    );
  }
  // A record that failed, or ended by a limit, retries on the session its picker names, beside the controls of a settled record.
  if (retries(task)) {
    const retry = buildDispatch(deps, task, actions);
    if (retry) {
      actions.append(retry);
    }
  }
  if (!taskIsLive(task.status)) {
    // A settled record goes to the archive folder, or leaves for good.
    actions.append(
      button(translateMessage('tasks', 'archive'), () => {
        deps.archive(task.id);
      }),
      button(translateMessage('tasks', 'remove'), () => {
        void deps.store.remove(task.id);
      }, { danger: true, push: true }),
    );
  }
  body.append(actions);
  return card;
}

/** Reads the place of one card of the board in the tree of the records. */
function treeOf(records: readonly TaskRecord[], node: { readonly depth: number }): BoardTree {
  return { records, depth: node.depth };
}

/**
 * Builds the state group sections of the board over the current records: one section per group
 * that holds members, and the empty note alone when no task exists. The records list as trees: a
 * family stays one block, each child sits under its parent, and the family lists in the group of
 * its most urgent member. The heading of a group counts its families.
 *
 * @param deps The store, the dispatch and session callbacks, and the return action.
 * @param edit The edit state of the board, shared with the view that mounts the sections.
 * @returns The sections of one board render.
 */
export function buildBoardSections(deps: TaskBoardDeps, edit: BoardEditState): HTMLElement[] {
  const shown = (task: TaskRecord): boolean => !edit.categoryFilter || task.category === edit.categoryFilter;
  const records = deps.store.list().filter(shown);
  const nodes = nestRecords(records);
  const sections: HTMLElement[] = [];
  for (const group of GROUPS) {
    const members = nodes.filter((node) => node.familyState === group.familyState);
    if (members.length === 0) {
      continue;
    }
    const section = document.createElement('section');
    section.className = 'task-board-group';
    const head = document.createElement('h2');
    head.textContent = translateMessage('tasks', 'groupHeading', {
      label: translateMessage('tasks', group.labelKey),
      count: String(members.filter((node) => node.depth === 0).length),
    });
    section.append(head);
    for (const node of members) {
      section.append(buildCard(deps, node.row.task, edit, treeOf(records, node)));
    }
    sections.push(section);
  }
  // The archived records close the board: the user put them away, and a restore brings one back.
  const archived = deps.store.archived().filter(shown);
  if (archived.length > 0) {
    const section = document.createElement('section');
    section.className = 'task-board-group';
    const head = document.createElement('h2');
    head.textContent = translateMessage('tasks', 'groupHeading', {
      label: translateMessage('tasks', 'groupArchived'),
      count: String(archived.length),
    });
    section.append(head);
    for (const node of nestRecords(archived)) {
      section.append(buildArchivedCard(deps, node.row.task, edit, treeOf(archived, node)));
    }
    sections.push(section);
  }
  if (sections.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'task-board-empty';
    empty.textContent = translateMessage('tasks', 'empty');
    sections.push(empty);
  }
  return sections;
}

/** Builds the card of one archived record, a disclosure like a live card: its head holds its state
 * and its title, and its body holds its result and the controls that bring it back or remove it
 * for good. */
function buildArchivedCard(deps: TaskBoardDeps, task: TaskRecord, edit: BoardEditState, tree: BoardTree): HTMLElement {
  const card = disclosure(task.id, edit);
  card.className = `task-board-card ${task.status}`;
  if (tree.depth > 0) {
    card.classList.add('child');
    card.style.setProperty('--task-depth', String(tree.depth));
  }
  const head = document.createElement('summary');
  head.className = 'task-board-card-head';
  const body = document.createElement('div');
  body.className = 'task-board-card-body';
  card.append(head, body);
  const status = document.createElement('span');
  status.className = 'task-board-status';
  status.textContent = task.status;
  const title = document.createElement('h3');
  title.textContent = task.title;
  head.title = task.title;
  head.append(status, title);
  if (task.result) {
    const result = document.createElement('p');
    result.className = 'task-board-result';
    result.textContent = translateMessage('tasks', 'resultPrefix', { result: task.result });
    body.append(result);
  }
  const note = noteLine(task);
  if (note) {
    body.append(note);
  }
  const actions = document.createElement('div');
  actions.className = 'task-board-row';
  actions.append(
    button(translateMessage('tasks', 'restore'), () => {
      deps.restore(task.id);
    }, { primary: true, push: true }),
    button(translateMessage('tasks', 'remove'), () => {
      void deps.store.remove(task.id);
    }, { danger: true }),
  );
  body.append(actions);
  return card;
}
