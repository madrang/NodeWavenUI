/**
 * The cards of the rails: one row shape for every panel of the rail, on the workspace window
 * (`src/renderer/rail.ts`) and on the phone page (`src/renderer/remote/rail.ts`). A card holds a
 * head with a status pill and a time, a title that stops at two lines, and a line of facts: an
 * origin text, then chips. The pill names the state of the row in the color of its tone, so the
 * title keeps the text color, and a row that ended well recedes. The caller hands the words: the
 * workspace window reads them from its dictionary, and the phone page passes its English.
 * The style rules live in `styles.css` beside this module, and each page links that sheet before
 * it builds a card.
 */

/** The tone of one pill or chip: the pair of colors it reads in. `waiting` waits for the user,
 * `active` shows work that runs, `queued` shows work that waits its turn or a retry, `done` ended
 * well, `failed` ended by an error or a refusal, and `quiet` sits outside the work. */
export type RailTone = 'waiting' | 'active' | 'queued' | 'done' | 'failed' | 'quiet';

/** The state of one row in a feed: it waits for the user, it shows work in flight, or it settled. */
export type RailState = 'pending' | 'live' | 'completed';

/** The source of one row. The class reaches one kind alone. */
export type RailKind = 'approval' | 'patch' | 'task' | 'job';

/** One fact of the row as a chip. A chip with no tone reads in the text color on the border. */
export interface RailChip {
  readonly text: string;
  /** The tooltip of the chip: the name of the fact. */
  readonly title?: string;
  readonly tone?: RailTone;
}

/** What one card shows beside its pill. */
export interface RailFacts {
  readonly title: string;
  /** The tooltip of the card. It leads with the whole title, because the card cuts a long one. */
  readonly tip: string;
  readonly time: string;
  /** The tooltip of the time: the whole date. */
  readonly timeTitle?: string;
  /** The origin of the row: a muted text that gives its room first when the line runs out. */
  readonly origin?: string;
  readonly chips?: readonly RailChip[];
}

/** One card of a rail. */
export interface RailCard extends RailFacts {
  readonly kind: RailKind;
  readonly state: RailState;
  readonly tone: RailTone;
  /** The label of the status pill. */
  readonly status: string;
  /** The tooltip of the status pill. */
  readonly statusTitle?: string;
}

/** Reads the tone of one task status. A review and an open question wait for the user, a queued
 * record waits its turn, a record that a budget or the wall clock ended waits a retry, and a
 * draft and a cancel sit outside the work. The phone page reads its records from the wire, so the
 * status is a string there: a status outside the contract reads as quiet and settled. */
export function taskTone(status: string): RailTone {
  if (status === 'review' || status === 'blocked') {
    return 'waiting';
  }
  if (status === 'running') {
    return 'active';
  }
  if (status === 'queued' || status === 'exhausted' || status === 'timeout') {
    return 'queued';
  }
  return status === 'done' ? 'done' : status === 'failed' ? 'failed' : 'quiet';
}

/** Reads the state of one task record in a rail: a review and an open question wait for the user,
 * a draft and the work in flight are live, and every other status settled. */
export function taskState(status: string): RailState {
  return status === 'review' || status === 'blocked' ?
    'pending' :
    status === 'draft' || status === 'queued' || status === 'running' ? 'live' : 'completed';
}

/** Reads the tone of one patch state. A pending patch waits for the review, a conflict waits too
 * but reads as a failure, and a dismissal sets the patch aside without a notice. */
export function patchTone(state: string): RailTone {
  return state === 'pending' ? 'waiting' : state === 'applied' ? 'done' : state === 'dismissed' ? 'quiet' : 'failed';
}

/** Reads the tone of the outcome of one approval. A request with no outcome still waits. */
export function approvalTone(outcome: 'approved' | 'denied' | 'resolved' | null): RailTone {
  return outcome === 'approved' ? 'done' : outcome === 'denied' ? 'failed' : outcome ? 'quiet' : 'waiting';
}

/** Reads one instant as the time of one card: the clock alone for an instant of the current day,
 * and the month and the day before the clock of an older one. */
export function railTime(instant: number | string): string {
  const date = new Date(instant);
  const now = new Date();
  const today =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const options: Intl.DateTimeFormatOptions = today ?
    { hour: 'numeric', minute: '2-digit' } :
    { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  return date.toLocaleString(undefined, options);
}

/** Reads the tooltip of the time of one card: the whole date in the locale of the system. */
export function railTimeTitle(instant: number | string): string {
  return new Date(instant).toLocaleString();
}

/** Builds one chip of the facts line. */
function buildChip(chip: RailChip): HTMLSpanElement {
  const element = document.createElement('span');
  element.className = 'rail-card-chip';
  if (chip.tone) {
    element.dataset.tone = chip.tone;
  }
  element.textContent = chip.text;
  if (chip.title) {
    element.title = chip.title;
  }
  return element;
}

/** Builds the line of the facts of one card: the origin, then the chips. A card without facts
 * shows no line. */
function buildFacts(facts: RailFacts): HTMLElement | null {
  if (!facts.origin && !facts.chips?.length) {
    return null;
  }
  const meta = document.createElement('div');
  meta.className = 'rail-card-meta';
  if (facts.origin) {
    const origin = document.createElement('span');
    origin.className = 'rail-card-origin';
    origin.textContent = facts.origin;
    meta.append(origin);
  }
  for (const chip of facts.chips ?? []) {
    meta.append(buildChip(chip));
  }
  return meta;
}

/**
 * Builds one card of a rail.
 *
 * @param card What the card shows.
 * @param open Runs on a click of the card, with the event of the click. A card without an action
 * opens nothing, so it takes no pointer and no hover.
 * @returns The root element of the card.
 */
export function buildRailCard(card: RailCard, open?: (click: MouseEvent) => void): HTMLDivElement {
  const row = document.createElement('div');
  row.className = `rail-card ${card.kind} ${card.state}${open ? ' opens' : ''}`;
  row.dataset.tone = card.tone;
  row.title = card.tip;
  if (open) {
    row.addEventListener('click', open);
  }
  const head = document.createElement('div');
  head.className = 'rail-card-head';
  const status = document.createElement('span');
  status.className = 'rail-card-status';
  status.dataset.tone = card.tone;
  status.textContent = card.status;
  if (card.statusTitle) {
    status.title = card.statusTitle;
  }
  const time = document.createElement('span');
  time.className = 'rail-card-time';
  time.textContent = card.time;
  if (card.timeTitle) {
    time.title = card.timeTitle;
  }
  head.append(status, time);
  const title = document.createElement('div');
  title.className = 'rail-card-title';
  title.textContent = card.title;
  row.append(head, title);
  const meta = buildFacts(card);
  if (meta) {
    row.append(meta);
  }
  return row;
}

/**
 * Builds one group of cards under its heading.
 *
 * @param heading The text of the heading: the name of the group with its count.
 * @returns The section of the group. The caller appends its cards.
 */
export function buildRailGroup(heading: string): HTMLElement {
  const section = document.createElement('section');
  section.className = 'rail-card-group';
  const element = document.createElement('h3');
  element.className = 'rail-card-group-heading';
  element.textContent = heading;
  section.append(element);
  return section;
}
