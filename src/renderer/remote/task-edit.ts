/**
 * The edit form of one task record on the phone page: the form of the task board of the workspace
 * window (`buildEditForm` in `src/renderer/task-board.ts`) in one column for a narrow screen. The
 * form holds the title, the brief, the completion test, the checklist, the category, the work
 * folder, and the limits, with Save and Cancel. The work folder field offers the known paths
 * through the shared pick list, the way the board of the workspace window does. The inputs write
 * the draft of the record on every change, so a re-render of the tab keeps the typed text. The
 * status badge of the card becomes a
 * status select in the edit state, and the choice applies with the same Save. The Save builds the
 * input of the core `task.update` call, and the route of the remote server reads it with the guard
 * of the contract.
 */

import type { CoreTaskCreateInput, CoreTaskUpdateInput } from '../../shared/core-api.js';
import { attachPickList, type PickListItem } from '../pick-list/pick-list.js';
import {
  TASK_MIN_TOKEN_CAP,
  TASK_MIN_TURN_CAP,
  TASK_PRIORITY_DEFAULT,
  TASK_PRIORITY_MAX,
  TASK_STATUSES,
  type TaskStatus,
} from '../../shared/tasks.js';

/** The slice of one task record the edit form reads. */
export interface TaskEditRecord {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly goal: string;
  readonly status: string;
  readonly maxTokens: number | null;
  readonly maxTurns: number | null;
  readonly timeoutMs: number | null;
  readonly maxAsks: number | null;
  readonly priority: number;
  readonly goals: readonly { readonly text: string }[];
  readonly category: string;
  readonly workPath: string | null;
}

/** The edit draft of one task card: the text of its fields, the text of its cap fields, and the
 * status choice. Null keeps the stored status. */
export interface TaskDraft {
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

/** The rows the work folder field of a form offers: the known paths of the page. */
interface TaskWorkFolders {
  /** Lists the known paths a task can work in, each with the text a pick writes into the field. */
  readonly workFolders: () => Promise<readonly PickListItem[]>;
}

/** What the form reports back to the page. */
export interface TaskEditHooks extends TaskWorkFolders {
  /** Saves the input of the edit. A refusal throws with its reason, and the form shows it above the actions. */
  readonly save: (input: CoreTaskUpdateInput) => Promise<unknown>;
  /** Closes the form. */
  readonly cancel: () => void;
}

/** Attaches the pick list of one work folder field: the rows the page lists, with the two texts
 * of the page. */
function attachWorkFolderPickList(input: HTMLInputElement, hooks: TaskWorkFolders): void {
  attachPickList(input, {
    items: hooks.workFolders,
    emptyText: 'No known path matches. Type its name or its path, or an absolute path.',
    label: 'Known paths',
  });
}

/** Reads one cap field: a whole number above zero, or null for an empty or invalid field. */
export function readCapInput(value: string): number | null {
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

/** Reads the ask limit field: a whole number from zero up, where zero turns asking off, or null
 * for an empty or invalid field. An empty field takes the default of the workspace. */
export function readAskInput(value: string): number | null {
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  return trimmed.length > 0 && Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** Reads one multi-line field as a list: one item per line, and the empty lines drop out. */
export function readLines(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** The caps of one record in whole minutes, at least one, so a short limit never reads as zero. */
function minutesOf(timeoutMs: number): string {
  return String(Math.max(1, Math.round(timeoutMs / 60_000)));
}

/** The edit draft of one record: the one its form holds, or a fresh copy of the record. */
export function taskDraftOf(task: TaskEditRecord, drafts: Map<string, TaskDraft>): TaskDraft {
  const existing = drafts.get(task.id);
  if (existing) {
    return existing;
  }
  const draft: TaskDraft = {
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
    maxAsks: typeof task.maxAsks === 'number' ? String(task.maxAsks) : '',
    maxAsksTouched: false,
    status: null,
  };
  drafts.set(task.id, draft);
  return draft;
}

/** Builds the status select of one card in its edit state over every status of the contract, so the
 * user hand-overrides the record. The choice rides the draft and applies on Save. */
export function buildStatusChoice(task: TaskEditRecord, draft: TaskDraft): HTMLSelectElement {
  const select = document.createElement('select');
  select.className = 'task-card-status-select';
  select.title = 'Sets the status of the record by hand. It applies on Save, whatever the state machine says.';
  select.setAttribute('aria-label', 'Status');
  for (const status of TASK_STATUSES) {
    const option = document.createElement('option');
    option.value = status;
    option.textContent = status;
    select.append(option);
  }
  select.value = draft.status ?? task.status;
  select.addEventListener('change', () => {
    draft.status = select.value as TaskStatus;
  });
  return select;
}

/** Builds one labeled field of the form: the label row, with an optional hint at its right, over
 * the control. */
function field(label: string, control: HTMLElement, hint = ''): HTMLLabelElement {
  const element = document.createElement('label');
  element.className = 'task-edit-field';
  const head = document.createElement('span');
  head.className = 'task-edit-head';
  const text = document.createElement('span');
  text.className = 'task-edit-label';
  text.textContent = label;
  head.append(text);
  if (hint) {
    const note = document.createElement('span');
    note.className = 'task-edit-hint';
    note.textContent = hint;
    head.append(note);
  }
  element.append(head, control);
  return element;
}

/** Builds one section of the form: its heading over its content. */
function section(heading: string, ...content: HTMLElement[]): HTMLElement {
  const element = document.createElement('div');
  element.className = 'task-edit-section';
  const title = document.createElement('h3');
  title.className = 'task-edit-section-heading';
  title.textContent = heading;
  element.append(title, ...content);
  return element;
}

/** Builds one number field of the form. A cap reads as a whole number from its minimum. */
function numberInput(value: string, placeholder: string, min = 1): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'number';
  input.min = String(min);
  input.step = '1';
  input.value = value;
  input.placeholder = placeholder;
  return input;
}

/** What the create form reports back to the page. */
export interface TaskCreateHooks extends TaskWorkFolders {
  /** Creates the record. A refusal throws with its reason, and the form shows it above the actions. */
  readonly create: (input: CoreTaskCreateInput) => Promise<unknown>;
  /** Closes the form. */
  readonly cancel: () => void;
}

/** Builds the create form of a new task record, with Create task and Cancel: the same labeled
 * fields and limits grid as the edit form, in one column for a narrow screen. */
export function buildTaskCreateForm(hooks: TaskCreateHooks): HTMLFormElement {
  const form = document.createElement('form');
  form.className = 'task-edit';
  const title = document.createElement('input');
  title.type = 'text';
  title.placeholder = 'Task title';
  title.required = true;
  const description = document.createElement('textarea');
  description.placeholder = 'The brief the session agent reads. Fenced code blocks render highlighted.';
  const goal = document.createElement('input');
  goal.type = 'text';
  goal.placeholder = 'Goal: the completion test (optional)';
  const maxTokens = numberInput('', 'No cap', TASK_MIN_TOKEN_CAP);
  const maxTurns = numberInput('', 'No cap', TASK_MIN_TURN_CAP);
  const timeoutMin = numberInput('', 'No limit');
  const maxAsks = numberInput('', 'Default', 0);
  maxAsks.title = 'Ask limit per stretch. Empty takes the workspace default, 0 turns asking off.';
  const priority = document.createElement('select');
  priority.title = 'The place of the task in the queue. The queue starts the higher numbers first.';
  for (let level = 0; level <= TASK_PRIORITY_MAX; level += 1) {
    const option = document.createElement('option');
    option.value = String(level);
    option.textContent = `Priority ${String(level)}`;
    priority.append(option);
  }
  priority.value = String(TASK_PRIORITY_DEFAULT);
  const goals = document.createElement('textarea');
  goals.placeholder = 'Goals to prove, one per line. The session proves each one with a patch or a command of its own.';
  const category = document.createElement('input');
  category.type = 'text';
  category.placeholder = 'Category. Empty means none.';
  const workPath = document.createElement('input');
  workPath.type = 'text';
  workPath.placeholder = 'Work folder. Empty means the workspace folder.';
  workPath.title = 'The folder the session of the task works in. Type the name or the path of a known path, or an absolute path. The agent reads and runs there.';
  workPath.autocomplete = 'off';
  workPath.spellcheck = false;
  attachWorkFolderPickList(workPath, hooks);
  const errorLine = document.createElement('p');
  errorLine.className = 'task-edit-error';
  errorLine.setAttribute('role', 'alert');
  errorLine.hidden = true;
  const clearError = (): void => {
    title.setCustomValidity('');
    errorLine.textContent = '';
    errorLine.hidden = true;
  };
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'primary';
  submit.textContent = 'Create task';
  submit.addEventListener('click', clearError);
  form.addEventListener('input', clearError);
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => {
    hooks.cancel();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    clearError();
    const trimmedTitle = title.value.trim();
    if (!trimmedTitle) {
      title.setCustomValidity('Enter a title for the task.');
      title.reportValidity();
      return;
    }
    void (async () => {
      const minutes = readCapInput(timeoutMin.value);
      try {
        await hooks.create({
          title: trimmedTitle,
          description: description.value.trim(),
          goal: goal.value.trim(),
          origin: 'user',
          originChatId: null,
          parentTaskId: null,
          blockedBy: [],
          maxTokens: readCapInput(maxTokens.value),
          maxTurns: readCapInput(maxTurns.value),
          timeoutMs: minutes ? minutes * 60_000 : null,
          maxAsks: readAskInput(maxAsks.value),
          priority: Number(priority.value),
          goals: readLines(goals.value),
          plan: [],
          category: category.value.trim(),
          workPath: workPath.value.trim() || null,
        });
      } catch (error) {
        errorLine.textContent = error instanceof Error ? error.message : String(error);
        errorLine.hidden = false;
      }
    })();
  });
  const controls = document.createElement('div');
  controls.className = 'task-edit-row';
  controls.append(submit, cancel);
  const caps = document.createElement('div');
  caps.className = 'task-edit-caps';
  caps.append(
    field('Tokens', maxTokens),
    field('Rounds', maxTurns),
    field('Time limit (minutes)', timeoutMin),
    field('Asks', maxAsks),
    field('Priority', priority),
  );
  const asksNote = document.createElement('p');
  asksNote.className = 'task-edit-note';
  asksNote.textContent = 'Asks: 0 turns asking off. Empty takes the workspace setting.';
  form.append(
    field('Title', title),
    field('Brief', description),
    field('Completion test', goal, 'The session agent tests it before review'),
    field('Checklist', goals, 'One goal per line. The session proves each one.'),
    field('Category', category),
    field('Work folder', workPath),
    section('Limits', caps, asksNote),
    errorLine,
    controls,
  );
  return form;
}

/** Builds the edit form of one record over the saved draft, with Save and Cancel: the labeled
 * fields in one column, the caps on a grid under the heading of the limits. The submit runs the
 * save for the tap and the Enter key alike. A cap follows its field: a number sets it, and an
 * empty field clears it. The time field shows whole minutes and the work folder resolves on the
 * core, so a field the user did not touch keeps the stored value. */
export function buildTaskEditForm(task: TaskEditRecord, draft: TaskDraft, hooks: TaskEditHooks): HTMLFormElement {
  const form = document.createElement('form');
  form.className = 'task-edit';
  const title = document.createElement('input');
  title.type = 'text';
  title.value = draft.title;
  title.placeholder = 'Task title';
  const description = document.createElement('textarea');
  description.value = draft.description;
  description.placeholder = 'The brief the session agent reads. Fenced code blocks render highlighted.';
  const goal = document.createElement('input');
  goal.type = 'text';
  goal.value = draft.goal;
  goal.placeholder = 'Goal: the completion test (optional)';
  // The token budget takes the smallest cap a record takes: a smaller one sits at the wrap-up reserve from the first round.
  const maxTokens = numberInput(draft.maxTokens, 'No cap', TASK_MIN_TOKEN_CAP);
  const maxTurns = numberInput(draft.maxTurns, 'No cap', TASK_MIN_TURN_CAP);
  const timeoutMin = numberInput(draft.timeoutMin, 'No limit');
  // The ask limit takes zero, the value that turns asking off. The tip names what an empty field and a zero mean.
  const maxAsks = numberInput(draft.maxAsks, 'Default', 0);
  maxAsks.title = 'Ask limit per stretch. Empty takes the workspace default, 0 turns asking off.';
  const priority = document.createElement('select');
  priority.title = 'The place of the task in the queue. The queue starts the higher numbers first.';
  for (let level = 0; level <= TASK_PRIORITY_MAX; level += 1) {
    const option = document.createElement('option');
    option.value = String(level);
    option.textContent = `Priority ${String(level)}`;
    priority.append(option);
  }
  priority.value = draft.priority;
  const goals = document.createElement('textarea');
  goals.value = draft.goals;
  goals.placeholder = 'Goals to prove, one per line. The session proves each one with a patch or a command of its own.';
  const category = document.createElement('input');
  category.type = 'text';
  category.value = draft.category;
  category.placeholder = 'Category. Empty means none.';
  // The work folder takes the name or the path of a known path, or an absolute path. An empty
  // field returns the task to the workspace folder.
  const workPath = document.createElement('input');
  workPath.type = 'text';
  workPath.value = draft.workPath;
  workPath.placeholder = 'Work folder. Empty means the workspace folder.';
  workPath.title = 'The folder the session of the task works in. Type the name or the path of a known path, or an absolute path. The agent reads and runs there.';
  workPath.autocomplete = 'off';
  workPath.spellcheck = false;
  attachWorkFolderPickList(workPath, hooks);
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
  });
  const errorLine = document.createElement('p');
  errorLine.className = 'task-edit-error';
  errorLine.setAttribute('role', 'alert');
  errorLine.hidden = true;
  const clearError = (): void => {
    errorLine.textContent = '';
    errorLine.hidden = true;
  };
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'primary';
  save.textContent = 'Save';
  save.addEventListener('click', clearError);
  form.addEventListener('input', clearError);
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => {
    hooks.cancel();
  });
  // The submit runs the save for the click and the Enter key alike, and the prevented default
  // keeps the form from navigating the page.
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    clearError();
    void (async () => {
      const minutes = readCapInput(timeoutMin.value);
      try {
        await hooks.save({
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
        errorLine.textContent = error instanceof Error ? error.message : String(error);
        errorLine.hidden = false;
        return;
      }
    })();
  });
  const controls = document.createElement('div');
  controls.className = 'task-edit-row';
  controls.append(save, cancel);
  const caps = document.createElement('div');
  caps.className = 'task-edit-caps';
  caps.append(
    field('Tokens', maxTokens),
    field('Rounds', maxTurns),
    field('Time limit (minutes)', timeoutMin),
    field('Asks', maxAsks),
    field('Priority', priority),
  );
  const asksNote = document.createElement('p');
  asksNote.className = 'task-edit-note';
  asksNote.textContent = 'Asks: 0 turns asking off. Empty takes the workspace setting.';
  form.append(
    field('Title', title),
    field('Brief', description),
    field('Completion test', goal, 'The session agent tests it before review'),
    field('Checklist', goals, 'One goal per line. The session proves each one.'),
    field('Category', category),
    field('Work folder', workPath),
    section('Limits', caps, asksNote),
    errorLine,
    controls,
  );
  return form;
}
