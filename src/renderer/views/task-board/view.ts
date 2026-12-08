/**
 * The task board view of the workarea, over the dispatchable task records. The static skeleton
 * — the create form and the groups container — lives in the view folder as `template.html`
 * with `${token}` placeholders, and the styles live beside it as `styles.css`; this module
 * loads both on open (the workarea registers a view with a built element), wires the create
 * form against the store, and renders the record groups through the builders of
 * `src/renderer/task-board.ts`. The skeleton stays mounted between renders, so a typed create
 * draft survives a store event.
 */

import { getWorkarea, type WorkareaView } from '../../workarea.js';
import { localizeHTML, translateMessage } from '../../locale/index.js';
import { adoptStyles, loadTemplate } from '../../ui/template.js';
import {
  attachWorkFolderPickList,
  buildBoardSections,
  fillCategoryFilter,
  fillPrioritySelect,
  fillTemplateSelect,
  readAskInput,
  readCapInput,
  readLines,
  weekdayName,
  type BoardEditState,
  type TaskBoardDeps,
} from '../../task-board.js';
import type { JobIntervalUnit, JobScheduleInput } from '../../../shared/jobs.js';
import {
  TASK_MIN_TOKEN_CAP,
  TASK_MIN_TURN_CAP,
  TASK_PRIORITY_DEFAULT,
  type TaskTemplate,
} from '../../../shared/tasks.js';

/** The id of the one board view: a second open call only activates it again. */
const VIEW_ID = 'task-board';

/** The board that is open: the handle that brings it to the front on one record. Null while no
 * board is open. The close of the tab clears it. */
let openBoard: { focus(focusId: string | null): void } | null = null;

/** The build of a board that runs, so two quick calls build one board. */
let opening: Promise<void> | null = null;

/**
 * Opens the task board in the center workspace. A board that is open comes to the front on the
 * record the caller names, so the page holds one board at a time: each board keeps one store
 * subscription, and the close of its tab ends that subscription and takes its content out of the
 * page.
 *
 * @param deps The store, the dispatch and session callbacks, and the return action.
 * @param focusId The id of one record that opens straight into its edit form, focused on the
 * description, so a task drafted from a code selection takes its purpose at once.
 * @throws Error when an asset fails to load.
 */
export async function openTaskBoardView(deps: TaskBoardDeps, focusId: string | null = null): Promise<void> {
  if (!openBoard) {
    // A call that lands while a first one builds waits for that board.
    const building = opening ?? buildBoard(deps);
    opening = building;
    try {
      await building;
    } finally {
      opening = null;
    }
  }
  openBoard?.focus(focusId);
}

/** Builds the one board view and registers it. The handle stays until the tab closes. */
async function buildBoard(deps: TaskBoardDeps): Promise<void> {
  const [template] = await Promise.all([
    loadTemplate('views/task-board/template.html'),
    adoptStyles('views/task-board/styles.css'),
    // The work folder fields of the forms offer the known paths through the shared pick list.
    adoptStyles('pick-list/styles.css'),
  ]);
  localizeHTML(template.content);
  const content = document.createElement('div');
  content.className = 'task-board';
  content.append(template.content);
  const groups = content.querySelector<HTMLElement>('.task-board-groups');
  if (!groups) {
    throw new Error('The task board template holds no groups container.');
  }
  const refreshPickers = wireCreateForm(content, deps);
  const categoryFilter = content.querySelector<HTMLSelectElement>('.task-category-filter');
  if (!categoryFilter) {
    throw new Error('The task board template holds no category filter.');
  }
  /** Ends the store subscription, the session list subscription, and the permission subscription of this view. */
  let dispose = (): void => {};
  let disposeSessions = (): void => {};
  let disposePermissions = (): void => {};
  const edit: BoardEditState = {
    store: deps.store,
    editingId: null,
    categoryFilter: '',
    drafts: new Map(),
    answers: new Map(),
    openIds: new Set(),
    requestRender: (): void => {
      rerender();
    },
  };
  categoryFilter.addEventListener('change', () => {
    edit.categoryFilter = categoryFilter.value;
    rerender();
  });
  const rerender = (): void => {
    // The filter and the template list follow the store, and they keep the choice of the user.
    fillCategoryFilter(categoryFilter, deps.store, edit.categoryFilter);
    refreshPickers();
    // An answer in progress keeps its field: the rebuild hands the focus back to the same open card.
    const active = document.activeElement;
    const answeringId = active?.classList.contains('task-ask-input') ?
      active.closest<HTMLElement>('.task-board-card')?.dataset.taskId ?? null :
      null;
    groups.replaceChildren(...buildBoardSections(deps, edit));
    const field = answeringId ?
      [...groups.querySelectorAll<HTMLElement>('.task-board-card[open]')]
        .find((card) => card.dataset.taskId === answeringId)
        ?.querySelector<HTMLInputElement>('.task-ask-input') ?? null :
      null;
    if (field) {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    }
  };
  const view: WorkareaView = {
    label: translateMessage('tasks', 'viewLabel'),
    badge: 'task',
    title: translateMessage('tasks', 'viewTitle'),
    content,
    onClose: () => {
      // The close of the tab ends every subscription, forgets the board, and takes its content out of the page.
      dispose();
      disposeSessions();
      disposePermissions();
      openBoard = null;
      getWorkarea().unregister(VIEW_ID);
      content.remove();
    },
  };
  openBoard = {
    focus: (target: string | null): void => {
      // A call that names no record keeps the edit form that is open. A focused record also stays
      // open in the disclosure set, so leaving the edit form keeps its details and actions visible.
      if (target) {
        edit.editingId = target;
        edit.openIds.add(target);
      }
      // The register call activates a view that exists, and mounts one that lost its tab.
      getWorkarea().register(VIEW_ID, view);
      rerender();
      if (target) {
        content.querySelector<HTMLElement>('.task-board-edit textarea')?.focus();
      }
    },
  };
  dispose = deps.store.subscribe(rerender);
  // A chat that opens or closes changes the sessions the cards offer.
  disposeSessions = deps.subscribeSessions(rerender);
  // A permission card that queues or resolves changes the cards that wait on one.
  disposePermissions = deps.subscribePermissions?.(rerender) ?? ((): void => {});
  rerender();
  getWorkarea().register(VIEW_ID, view);
}

/** Wires the create form of the template against the store: a trimmed title creates a draft. A cap
 * field takes a whole number above zero, an empty field means no cap, and the time limit reads in
 * minutes. A template of the picker fills the fields of the form, which stay editable. A schedule
 * of the last row turns the same fields into a job: each fire of the job creates a record.
 *
 * @returns The refill of the template list, for each render of the view.
 */
function wireCreateForm(content: HTMLElement, deps: TaskBoardDeps): () => void {
  const form = content.querySelector<HTMLFormElement>('.task-create-form');
  const template = content.querySelector<HTMLSelectElement>('.task-create-template');
  const templateRemove = content.querySelector<HTMLButtonElement>('.task-template-remove');
  const title = content.querySelector<HTMLInputElement>('.task-create-title');
  const description = content.querySelector<HTMLTextAreaElement>('.task-create-brief');
  const goal = content.querySelector<HTMLInputElement>('.task-create-goal');
  const goals = content.querySelector<HTMLTextAreaElement>('.task-create-goals');
  const category = content.querySelector<HTMLInputElement>('.task-create-category');
  const workPath = content.querySelector<HTMLInputElement>('.task-create-workpath');
  const tokens = content.querySelector<HTMLInputElement>('.task-create-tokens');
  const turns = content.querySelector<HTMLInputElement>('.task-create-turns');
  const timeout = content.querySelector<HTMLInputElement>('.task-create-timeout');
  const asks = content.querySelector<HTMLInputElement>('.task-create-asks');
  const priority = content.querySelector<HTMLSelectElement>('.task-create-priority');
  const scheduleKind = content.querySelector<HTMLSelectElement>('.task-create-schedule-kind');
  const scheduleDelay = content.querySelector<HTMLInputElement>('.task-create-schedule-delay');
  const scheduleAt = content.querySelector<HTMLInputElement>('.task-create-schedule-at');
  const scheduleEvery = content.querySelector<HTMLInputElement>('.task-create-schedule-every');
  const scheduleUnit = content.querySelector<HTMLSelectElement>('.task-create-schedule-unit');
  const scheduleTime = content.querySelector<HTMLInputElement>('.task-create-schedule-time');
  const scheduleDays = content.querySelector<HTMLElement>('.task-create-schedule-days');
  const createJob = content.querySelector<HTMLButtonElement>('.task-create-job');
  if (
    !form || !template || !templateRemove || !title || !description || !goal || !goals || !category ||
    !workPath || !tokens || !turns || !timeout || !asks || !priority ||
    !scheduleKind || !scheduleDelay || !scheduleAt || !scheduleEvery || !scheduleUnit ||
    !scheduleTime || !scheduleDays || !createJob
  ) {
    throw new Error('The task board template holds an incomplete create form.');
  }
  // The token budget and the round budget take the smallest caps a record takes. The form refuses a
  // smaller one before it sends.
  tokens.min = String(TASK_MIN_TOKEN_CAP);
  turns.min = String(TASK_MIN_TURN_CAP);
  fillPrioritySelect(priority, TASK_PRIORITY_DEFAULT);
  attachWorkFolderPickList(workPath, deps.knownPaths);
  const pickedTemplate = (): TaskTemplate | undefined =>
    deps.store.templates().find((candidate) => candidate.id === template.value);
  /** Refills the template list, and keeps the template the user picked while it exists. */
  const refreshPickers = (): void => {
    const selected = template.value;
    fillTemplateSelect(template, deps.store);
    template.value = [...template.options].some((option) => option.value === selected) ? selected : '';
  };
  refreshPickers();
  template.addEventListener('change', () => {
    const picked = pickedTemplate();
    if (picked) {
      title.value = picked.title;
      description.value = picked.description;
      goal.value = picked.goal;
      goals.value = picked.goals.join('\n');
      category.value = picked.category;
    }
  });
  templateRemove.addEventListener('click', () => {
    if (template.value) {
      deps.removeTemplate(template.value);
    }
  });
  /** Reads the fields a draft and a job share: the brief, the checklist, the plan of the picked
   * template, the group, the caps, the ask limit, the place in the queue, and the work folder. */
  const readForm = () => {
    const minutes = readCapInput(timeout.value);
    // The plan of the picked template rides along: the create form holds no field for it.
    return {
      title: title.value.trim(),
      description: description.value.trim(),
      goal: goal.value.trim(),
      maxTokens: readCapInput(tokens.value),
      maxTurns: readCapInput(turns.value),
      timeoutMs: minutes ? minutes * 60_000 : null,
      maxAsks: readAskInput(asks.value),
      priority: Number(priority.value),
      goals: readLines(goals.value),
      plan: pickedTemplate()?.plan ?? [],
      category: category.value.trim(),
      workPath: workPath.value.trim() || null,
    };
  };
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const input = readForm();
    if (!input.title) {
      return;
    }
    // The core refuses a work folder it cannot read or that denies every access. The field shows
    // the reason, and the form keeps its text.
    workPath.setCustomValidity('');
    deps.store
      .create({ ...input, origin: 'user', originChatId: null, parentTaskId: null, blockedBy: [] })
      .catch((error: unknown) => {
        workPath.setCustomValidity(error instanceof Error ? error.message : String(error));
        workPath.reportValidity();
      });
  });
  // The weekday boxes of the daily schedule read Monday first, in the language of the app.
  for (const day of [1, 2, 3, 4, 5, 6, 0]) {
    const label = document.createElement('label');
    label.className = 'task-create-schedule-day';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = String(day);
    label.append(box, document.createTextNode(weekdayName(day)));
    scheduleDays.append(label);
  }
  /** Reads the fields of the picked schedule. A schedule of no kind reads none. */
  const scheduleFields = (): HTMLElement[] => {
    switch (scheduleKind.value) {
      case 'delay':
        return [scheduleDelay];
      case 'once':
        return [scheduleAt];
      case 'interval':
        return [scheduleEvery, scheduleUnit];
      case 'daily':
        return [scheduleTime, scheduleDays];
      default:
        return [];
    }
  };
  /** Reads the date of one instant as the local value of a date and time field: `YYYY-MM-DDTHH:mm`. */
  const localMinute = (date: Date): string => {
    const pad = (value: number): string => String(value).padStart(2, '0');
    const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };
  /** Shows the fields of the picked schedule, and hides and disables the others, so they take no
   * part in the validity of the form. The job button shows with a schedule. */
  const showSchedule = (): void => {
    const fields = scheduleFields();
    for (const control of [scheduleDelay, scheduleAt, scheduleEvery, scheduleUnit, scheduleTime]) {
      const shown = fields.includes(control);
      control.hidden = !shown;
      control.disabled = !shown;
      // The unit carries a default, so only a value field asks for one.
      control.required = shown && control !== scheduleUnit;
    }
    scheduleDays.hidden = !fields.includes(scheduleDays);
    if (scheduleKind.value === 'once') {
      // A date that passed creates no job: the field starts at the current minute.
      scheduleAt.min = localMinute(new Date());
    }
    scheduleKind.setCustomValidity('');
    createJob.hidden = fields.length === 0;
  };
  /** Reads the schedule the form shows. */
  const readSchedule = (): JobScheduleInput => {
    switch (scheduleKind.value) {
      case 'delay':
        return { kind: 'delay', delayMinutes: Number(scheduleDelay.value) };
      case 'once':
        return { kind: 'once', at: scheduleAt.value };
      case 'interval':
        return { kind: 'interval', unit: scheduleUnit.value as JobIntervalUnit, every: Number(scheduleEvery.value) };
      default: {
        const weekdays = [...scheduleDays.querySelectorAll<HTMLInputElement>('input:checked')].map((box) => Number(box.value));
        // A daily schedule with no weekday checked runs on every day.
        return weekdays.length > 0 ? { kind: 'daily', time: scheduleTime.value, weekdays } : { kind: 'daily', time: scheduleTime.value };
      }
    }
  };
  scheduleKind.addEventListener('change', showSchedule);
  showSchedule();
  createJob.addEventListener('click', () => {
    // The reason of an earlier refusal leaves first, so the validity of the form reads the fields.
    scheduleKind.setCustomValidity('');
    if (!form.checkValidity()) {
      form.reportValidity();
      return;
    }
    // The core anchors the schedule at the instant it reads the input, so the page computes no time.
    deps.jobs
      .create({ ...readForm(), schedule: readSchedule() })
      .then(() => {
        scheduleKind.value = 'none';
        showSchedule();
      })
      .catch((error: unknown) => {
        // A schedule that holds no future fire, or a work folder the core refuses, shows its reason.
        scheduleKind.setCustomValidity(error instanceof Error ? error.message : String(error));
        scheduleKind.reportValidity();
      });
  });
  // Each render of the view refills the template list, so a saved or removed template shows at once.
  return refreshPickers;
}
