/**
 * The pick list of one text field: a themed list of candidates that opens under the field, in the
 * place of the native list of a datalist. The popup of a datalist is a native widget, so no
 * palette of a page reaches it. The list opens when the field takes the focus and on each
 * keystroke. It keeps the rows that match the typed text, and a pick writes the value of its row
 * into the field and reports it as typed text, so the form that holds the field reads the change.
 * A source that holds no rows shows no panel.
 * The arrow keys mark a row, Enter picks the marked row, and Escape closes the list alone. The
 * panel takes the shape of the context menu of the workspace page
 * (`src/renderer/context-menu.ts`). The workspace window and the phone page attach the same
 * list, so a field suggests the same way on both. The page loads `styles.css` before it attaches
 * a list.
 */

/** One row of the pick list. */
export interface PickListItem {
  /** The text a pick writes into the field. */
  readonly value: string;
  /** The first line of the row. */
  readonly label: string;
  /** The second line of the row, in the muted color. Absent hides the line. */
  readonly detail?: string;
}

/** Where the rows of one pick list come from, with the two texts of its own. */
export interface PickListSource {
  /** Reads the rows of the moment. The list reads on each open, so a changed setting shows at
   * once. A refused read leaves the list empty. */
  readonly items: () => readonly PickListItem[] | Promise<readonly PickListItem[]>;
  /** The one line of the list when no row matches the typed text. */
  readonly emptyText: string;
  /** The accessible name of the list. */
  readonly label: string;
}

/** The row an open list marks first when its rows arrive: the first, the last, or none. */
type FirstMark = 'none' | 'first' | 'last';

/** The one open list of the page: its panel, the rows the source read, the rows it shows, the
 * marked row, and the mark its first panel takes. */
interface OpenList {
  readonly input: HTMLInputElement;
  readonly source: PickListSource;
  readonly root: HTMLElement;
  /** The rows the source read at the open. */
  rows: readonly PickListItem[];
  /** The rows the panel shows, each with its element, in order. */
  shown: { readonly element: HTMLElement; readonly item: PickListItem }[];
  /** The index of the marked row in `shown`, or -1 when the list marks none. */
  active: number;
  /** The mark the first panel takes. A later panel marks no row. */
  firstMark: FirstMark;
  readonly observer: MutationObserver;
}

/** The space between the field and the panel, and the space the panel keeps from the edges. */
const GAP = 4;
const MARGIN = 6;
/** The smallest width and height of the panel, and its largest height. */
const MIN_WIDTH = 200;
const MIN_ROOM = 96;
const MAX_HEIGHT = 320;

/** The number of the last list of the page. It names the panels and their rows. */
let sequence = 0;

let open: OpenList | null = null;

/** True while a pick reports to its field. The list of the field does not hear that report. */
let picking = false;

/** True when a value is a promise, so the list waits for its rows. */
function isPromise(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown> | undefined)?.then === 'function';
}

/** True when one row matches the text of the field. An empty text matches every row. Otherwise
 * the label, the value, or the detail of a row holds the text. */
function matches(item: PickListItem, text: string): boolean {
  if (text.length === 0) {
    return true;
  }
  const needle = text.toLowerCase();
  return [item.label, item.value, item.detail ?? ''].some((part) => part.toLowerCase().includes(needle));
}

/** Sets the position and the size of the panel: under the field, or above it when the room below
 * is short, as it is above the keyboard of a phone. The panel stays inside the viewport. */
function place(list: OpenList): void {
  const rect = list.input.getBoundingClientRect();
  const viewport = window.visualViewport;
  // The visual viewport is the part of the page that shows, without the keyboard of a phone.
  const top = viewport?.offsetTop ?? 0;
  const height = viewport?.height ?? window.innerHeight;
  const width = window.innerWidth;
  const roomBelow = top + height - rect.bottom - GAP - MARGIN;
  const roomAbove = rect.top - top - GAP - MARGIN;
  const upwards = roomBelow < MIN_ROOM && roomAbove > roomBelow;
  const panelWidth = Math.min(Math.max(rect.width, MIN_WIDTH), width - MARGIN * 2);
  const panelHeight = Math.max(MIN_ROOM, Math.min(MAX_HEIGHT, upwards ? roomAbove : roomBelow));
  const left = Math.max(MARGIN, Math.min(rect.left, width - panelWidth - MARGIN));
  list.root.style.width = `${Math.floor(panelWidth)}px`;
  list.root.style.left = `${Math.floor(left)}px`;
  list.root.style.maxHeight = `${Math.floor(panelHeight)}px`;
  list.root.style.top = '';
  list.root.style.bottom = '';
  if (upwards) {
    list.root.style.bottom = `${Math.floor(window.innerHeight - rect.top + GAP)}px`;
  } else {
    list.root.style.top = `${Math.floor(rect.bottom + GAP)}px`;
  }
}

/** Moves the panel with the field. A scroll inside the panel moves nothing. */
function reposition(event: Event): void {
  const inside = event.target instanceof Node && open?.root.contains(event.target);
  if (open && !inside) {
    place(open);
  }
}

/** Ends the list of a field that left the page. A form that rebuilds takes its fields with it. */
function watchField(): void {
  if (open && !open.input.isConnected) {
    closePickList();
  }
}

/** Fills the panel with the rows that match the text of the field, or with the empty line, and
 * applies the mark the panel takes at its open. */
function render(list: OpenList): void {
  const text = list.input.value.trim();
  // A text that equals the value of a row is a pick the field holds. The list then offers every
  // row again, so the user picks another one.
  const held = list.rows.some((item) => item.value === text);
  const items = held ? list.rows : list.rows.filter((item) => matches(item, text));
  list.shown = [];
  list.active = -1;
  list.root.replaceChildren();
  for (const [index, item] of items.entries()) {
    const element = document.createElement('div');
    element.className = 'pick-list-item';
    element.id = `${list.root.id}-${index}`;
    element.setAttribute('role', 'option');
    element.setAttribute('aria-selected', 'false');
    const label = document.createElement('span');
    label.className = 'pick-list-label';
    label.textContent = item.label;
    element.append(label);
    if (item.detail) {
      const detail = document.createElement('span');
      detail.className = 'pick-list-detail';
      detail.textContent = item.detail;
      detail.title = item.detail;
      element.append(detail);
    }
    list.root.append(element);
    list.shown.push({ element, item });
  }
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'pick-list-empty';
    empty.textContent = list.source.emptyText;
    list.root.append(empty);
  }
  list.input.removeAttribute('aria-activedescendant');
  if (list.firstMark === 'first') {
    mark(list, 0);
  } else if (list.firstMark === 'last') {
    mark(list, items.length - 1);
  }
  list.firstMark = 'none';
  // A source that holds no rows shows no panel: nothing can match, so the empty line would be
  // noise on every focus of the field. The list stays open and out of sight, so a keystroke reads
  // the source no more.
  const empty = list.rows.length === 0;
  list.input.setAttribute('aria-expanded', empty ? 'false' : 'true');
  if (empty) {
    list.root.hidden = true;
    return;
  }
  place(list);
  list.root.hidden = false;
}

/** Marks the row at an index, or no row at -1. The panel scrolls the marked row into view. */
function mark(list: OpenList, index: number): void {
  const next = Math.max(-1, Math.min(index, list.shown.length - 1));
  if (next === list.active) {
    return;
  }
  const before = list.active >= 0 ? list.shown[list.active] : undefined;
  before?.element.setAttribute('aria-selected', 'false');
  list.active = next;
  const row = next >= 0 ? list.shown[next] : undefined;
  if (!row) {
    list.input.removeAttribute('aria-activedescendant');
    return;
  }
  row.element.setAttribute('aria-selected', 'true');
  list.input.setAttribute('aria-activedescendant', row.element.id);
  row.element.scrollIntoView({ block: 'nearest' });
}

/** Reads the index of the row a pointer reaches, or -1 when it reaches none. */
function rowAt(list: OpenList, target: EventTarget | null): number {
  if (!(target instanceof Node)) {
    return -1;
  }
  return list.shown.findIndex((row) => row.element.contains(target));
}

/** Picks one shown row: its value goes into the field, the list closes, and the field reports
 * the pick as typed text and as a change. */
function pick(list: OpenList, index: number): void {
  const row = list.shown[index];
  if (!row) {
    return;
  }
  list.input.value = row.item.value;
  closePickList();
  // The field reports the pick to its form as typed text and as a change. The list does not hear
  // that report, or it would open again.
  picking = true;
  try {
    list.input.dispatchEvent(new Event('input', { bubbles: true }));
    list.input.dispatchEvent(new Event('change', { bubbles: true }));
  } finally {
    picking = false;
  }
}

/** Closes the open list of the page. */
export function closePickList(): void {
  if (!open) {
    return;
  }
  const { input, root, observer } = open;
  observer.disconnect();
  window.removeEventListener('scroll', reposition, true);
  window.removeEventListener('resize', reposition);
  window.visualViewport?.removeEventListener('resize', reposition);
  window.visualViewport?.removeEventListener('scroll', reposition);
  root.remove();
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
  open = null;
}

/** Opens the list of one field: it reads the rows, fills the panel when they arrive, and listens
 * for what moves or ends it. */
function openList(input: HTMLInputElement, source: PickListSource, firstMark: FirstMark): void {
  closePickList();
  const root = document.createElement('div');
  root.className = 'pick-list';
  root.id = `pick-list-${(sequence += 1)}`;
  root.setAttribute('role', 'listbox');
  root.setAttribute('aria-label', source.label);
  // The panel stays hidden until its rows arrive, so an empty panel never shows.
  root.hidden = true;
  const list: OpenList = {
    input,
    source,
    root,
    rows: [],
    shown: [],
    active: -1,
    firstMark,
    observer: new MutationObserver(watchField),
  };
  document.body.append(root);
  open = list;
  input.setAttribute('aria-expanded', 'true');
  list.observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('scroll', reposition, { capture: true, passive: true });
  window.addEventListener('resize', reposition);
  window.visualViewport?.addEventListener('resize', reposition);
  window.visualViewport?.addEventListener('scroll', reposition);
  root.addEventListener('pointerdown', (event) => {
    // The press keeps the focus in the field, so the field does not blur before the pick.
    event.preventDefault();
  });
  root.addEventListener('pointermove', (event) => {
    // A mouse marks the row it rests on. A finger marks nothing before its tap.
    if (event.pointerType === 'mouse') {
      mark(list, rowAt(list, event.target));
    }
  });
  root.addEventListener('click', (event) => {
    // The pick waits for the click, so the row is still there when the tap of a finger turns into
    // that click, and the click reaches nothing below the panel.
    event.preventDefault();
    pick(list, rowAt(list, event.target));
  });
  let read: readonly PickListItem[] | Promise<readonly PickListItem[]>;
  try {
    read = source.items();
  } catch {
    read = [];
  }
  const settle = (rows: readonly PickListItem[]): void => {
    if (open === list) {
      list.rows = rows;
      render(list);
    }
  };
  if (isPromise(read)) {
    void Promise.resolve(read).then(settle, (): void => settle([]));
  } else {
    settle(read);
  }
}

/**
 * Attaches one pick list to a text field. The field reads as a combo box to assistive technology.
 *
 * @param input The text field the list serves.
 * @param source The rows of the list and its two texts.
 * @returns The call that detaches the list and closes it.
 */
export function attachPickList(input: HTMLInputElement, source: PickListSource): () => void {
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  // A keystroke narrows the open list, and it opens the list a keystroke after Escape closed it.
  const onInput = (): void => {
    if (picking) {
      return;
    }
    if (open?.input === input) {
      render(open);
    } else {
      openList(input, source, 'none');
    }
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing) {
      return;
    }
    if (event.key === 'Escape') {
      if (open?.input === input) {
        // The list closes alone, so the key reaches no other handler of the page.
        event.preventDefault();
        event.stopPropagation();
        closePickList();
      }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const down = event.key === 'ArrowDown';
      if (open?.input !== input) {
        openList(input, source, down ? 'first' : 'last');
      } else if (open) {
        // A list that marks no row takes its first row from ArrowDown and its last row from ArrowUp.
        if (open.active < 0) {
          mark(open, down ? 0 : open.shown.length - 1);
        } else {
          mark(open, open.active + (down ? 1 : -1));
        }
      }
      return;
    }
    // Enter picks the marked row in the place of the form the field sits in.
    if (event.key === 'Enter' && open?.input === input && open.active >= 0) {
      event.preventDefault();
      pick(open, open.active);
    }
  };
  const onBlur = (): void => closePickList();
  input.addEventListener('focus', onInput);
  input.addEventListener('input', onInput);
  input.addEventListener('keydown', onKeyDown);
  input.addEventListener('blur', onBlur);
  return () => {
    input.removeEventListener('focus', onInput);
    input.removeEventListener('input', onInput);
    input.removeEventListener('keydown', onKeyDown);
    input.removeEventListener('blur', onBlur);
    closePickList();
  };
}
