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
  /** The blockers of the row: the words of the list, and the name of each record it waits for.
   * Absent when it waits on none. */
  readonly blockers?: { readonly label: string; readonly names: readonly string[] };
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

/** The words of the blockers of one card: the label of one status, and the name of a blocker whose
 * record left the list. The caller hands the words, the way it hands the facts of a card. */
export interface BlockerWords {
  readonly status: (status: string) => string;
  readonly missing: (id: string) => string;
}

/**
 * Reads the blockers that still hold one task record: each record its `blockedBy` list names that
 * did not reach done, as its status label before its title, so a name that cuts keeps its status.
 * A record that settled waits on none. A blocker whose record left the list still holds the
 * record, so it reads by its id.
 *
 * @param task The record.
 * @param records The records the titles and the statuses of the blockers read from.
 * @param words The words of the card.
 * @returns The blockers, in the order of the list.
 */
export function taskBlockers(
  task: { readonly blockedBy?: readonly string[] | undefined; readonly status?: string | undefined },
  records: readonly { readonly id: string; readonly title: string; readonly status?: string }[],
  words: BlockerWords,
): string[] {
  if (taskState(task.status ?? '') === 'completed' || !task.blockedBy) {
    return [];
  }
  const byId = new Map(records.map((record) => [record.id, record]));
  return task.blockedBy.flatMap((id) => {
    const blocker = byId.get(id);
    if (!blocker) {
      return [words.missing(id)];
    }
    return blocker.status === 'done' ? [] : [`[${words.status(blocker.status ?? '')}] ${blocker.title}`];
  });
}

/** The slice of one task row the tree of the records reads. */
export interface TaskTreeRow {
  readonly id: string;
  /** The parent record. Null, undefined, or the id of a record the list does not hold: the row is
   * then a root. */
  readonly parentTaskId: string | null | undefined;
  readonly sortTime: number;
  readonly state: RailState;
}

/** One row of the tree of the task records: the row, its depth under its parent, and the state of
 * its family, which names the group the family lists under. */
export interface TaskTreeNode<T> {
  readonly row: T;
  readonly depth: number;
  readonly familyState: RailState;
}

/**
 * Orders the task records as trees: every root record heads its family, and each child follows its
 * parent one depth deeper. A family lists as one block, so the children of a record sit under it
 * whatever their own states. The family takes the most urgent state of its members: it waits when
 * one of them waits, it lives when one of them lives, and it settles when every member settled.
 *
 * @param rows The task rows, in any order.
 * @param compare Orders two rows of one level: the children of one parent, and the member that
 * leads one family against the member that leads another of the same state.
 * @returns The rows in tree order, the waiting families first, then the live ones, then the settled.
 */
export function nestTaskTree<T extends TaskTreeRow>(
  rows: readonly T[],
  compare: (left: T, right: T) => number,
): TaskTreeNode<T>[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const childrenOf = new Map<string, T[]>();
  const roots: T[] = [];
  for (const row of rows) {
    const parent = row.parentTaskId ? byId.get(row.parentTaskId) : undefined;
    if (parent && parent !== row) {
      const siblings = childrenOf.get(parent.id);
      if (siblings) {
        siblings.push(row);
      } else {
        childrenOf.set(parent.id, [row]);
      }
    } else {
      roots.push(row);
    }
  }
  const placed = new Set<string>();
  /** One family in the walk: its rows with their depths, the state it lists under, and the member
   * that orders it against the other families of that state. */
  const families: {
    readonly nodes: { readonly row: T; readonly depth: number }[];
    readonly state: RailState;
    readonly lead: T;
  }[] = [];
  const familyOf = (root: T): void => {
    const nodes: { row: T; depth: number }[] = [];
    const walk = (row: T, depth: number): void => {
      // A record that already listed keeps its first place, so a loop in the links ends the walk.
      if (placed.has(row.id)) {
        return;
      }
      placed.add(row.id);
      nodes.push({ row, depth });
      for (const child of [...(childrenOf.get(row.id) ?? [])].sort(compare)) {
        walk(child, depth + 1);
      }
    };
    walk(root, 0);
    // A waiting member leads, else a live one, else the family settled.
    let state: RailState = 'completed';
    for (const { row } of nodes) {
      if (row.state === 'pending' || (row.state === 'live' && state === 'completed')) {
        state = row.state;
      }
    }
    // The lead is the oldest waiting or live member, or the newest settle.
    const later = (left: T, right: T): boolean =>
      state === 'completed' ? right.sortTime > left.sortTime : right.sortTime < left.sortTime;
    const lead = nodes.reduce(
      (held, { row }) => (row.state === state && later(held, row) ? row : held),
      nodes[0]?.row ?? root,
    );
    families.push({ nodes, state, lead });
  };
  // The roots head their families. A record that no walk reached, because a loop kept it from the
  // roots, heads one too.
  for (const row of [...roots, ...rows]) {
    if (!placed.has(row.id)) {
      familyOf(row);
    }
  }
  families.sort((left, right) =>
    left.state === right.state ? compare(left.lead, right.lead) : rankOfRow(left.state) - rankOfRow(right.state),
  );
  const ordered: TaskTreeNode<T>[] = [];
  for (const family of families) {
    for (const { row, depth } of family.nodes) {
      ordered.push({ row, depth, familyState: family.state });
    }
  }
  return ordered;
}

/** The sort rank of one state: a waiting family comes first, a live one follows, and a settled one ends. */
function rankOfRow(state: RailState): number {
  return state === 'pending' ? 0 : state === 'live' ? 1 : 2;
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
 * @param depth The place of the card under its parent: zero for a root, and one more for each level
 * under it. A child indents by its depth.
 * @returns The root element of the card.
 */
export function buildRailCard(card: RailCard, open?: (click: MouseEvent) => void, depth = 0): HTMLDivElement {
  const row = document.createElement('div');
  row.className = `rail-card ${card.kind} ${card.state}${open ? ' opens' : ''}`;
  row.dataset.tone = card.tone;
  row.title = card.tip;
  if (depth > 0) {
    row.classList.add('child');
    row.style.setProperty('--depth', String(depth));
  }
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
  // The blockers sit under the title, because a row that waits on other records says so at once.
  // Each blocker takes one line, so a list of them stays whole on a page without a tip.
  if (card.blockers?.names.length) {
    const blockers = document.createElement('div');
    blockers.className = 'rail-card-blockers';
    const label = document.createElement('div');
    label.className = 'rail-card-blockers-label';
    label.textContent = card.blockers.label;
    blockers.append(label);
    for (const name of card.blockers.names) {
      const line = document.createElement('div');
      line.className = 'rail-card-blocker';
      line.textContent = name;
      line.title = name;
      blockers.append(line);
    }
    row.append(blockers);
  }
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
