/**
 * Specs for the state mapping of the cards of the rails: the tone and the state of every task
 * status, the tone of every patch state, the tone of every outcome of an approval, the tree order
 * of the task records, and the names of the blockers of one record.
 */

import { expect } from 'chai';
import { CORE_PATCH_STATES } from '../../dist/shared/core-api.js';
import { TASK_STATUSES } from '../../dist/shared/tasks.js';
import {
  approvalTone,
  nestTaskTree,
  patchTone,
  taskBlockers,
  taskState,
  taskTone,
  type RailState,
  type TaskTreeRow,
} from '../../dist/renderer/rail-cards/card.js';

/** The tone and the state of one task status. */
type TaskCard = { readonly tone: string; readonly state: string };

/** The tone and the state of every task status. */
const TASK_CARDS: Readonly<Record<(typeof TASK_STATUSES)[number], TaskCard>> = {
  draft: { tone: 'quiet', state: 'live' },
  queued: { tone: 'queued', state: 'live' },
  running: { tone: 'active', state: 'live' },
  blocked: { tone: 'waiting', state: 'pending' },
  review: { tone: 'waiting', state: 'pending' },
  done: { tone: 'done', state: 'completed' },
  failed: { tone: 'failed', state: 'completed' },
  exhausted: { tone: 'queued', state: 'completed' },
  timeout: { tone: 'queued', state: 'completed' },
  cancelled: { tone: 'quiet', state: 'completed' },
};

/** The tone of every patch state. */
const PATCH_CARDS: Readonly<Record<(typeof CORE_PATCH_STATES)[number], string>> = {
  pending: 'waiting',
  applied: 'done',
  conflicted: 'failed',
  denied: 'failed',
  dismissed: 'quiet',
};

describe('the card of one task record', () => {
  for (const status of TASK_STATUSES) {
    it(`reads the status ${status} in its tone and its state`, () => {
      expect({ tone: taskTone(status), state: taskState(status) }).to.deep.equal(TASK_CARDS[status]);
    });
  }
});

describe('the card of one patch record', () => {
  for (const state of CORE_PATCH_STATES) {
    it(`reads the state ${state} in its tone`, () => {
      expect(patchTone(state)).to.equal(PATCH_CARDS[state]);
    });
  }
});

describe('the card of one approval', () => {
  it('waits while the request has no outcome', () => {
    expect(approvalTone(null)).to.equal('waiting');
  });

  it('reads each outcome in its tone', () => {
    expect(approvalTone('approved')).to.equal('done');
    expect(approvalTone('denied')).to.equal('failed');
    expect(approvalTone('resolved')).to.equal('quiet');
  });
});

/** One row of the tree of the specs: a record with the fields the order reads. */
interface TreeRow extends TaskTreeRow {
  readonly title: string;
}

/** The rank of one state in the order of the feed. */
function rank(state: RailState): number {
  return state === 'pending' ? 0 : state === 'live' ? 1 : 2;
}

/** The order of the feed of the specs: the waiting rows first and the live rows after, the oldest
 * first, then the settles, the newest first. */
function feedOrder(left: TreeRow, right: TreeRow): number {
  return (
    rank(left.state) - rank(right.state) ||
    (rank(left.state) === 2 ? right.sortTime - left.sortTime : left.sortTime - right.sortTime)
  );
}

/** One row of the specs, with its title and the fields the order reads. */
function row(title: string, state: RailState, sortTime: number, parentTaskId: string | null = null): TreeRow {
  return { id: title, title, state, sortTime, parentTaskId };
}

/** Reads the rows of one tree as `title@depth` strings, in their order. */
function shape(rows: readonly TreeRow[]): string[] {
  return nestTaskTree(rows, feedOrder).map((node) => `${node.row.title}@${node.depth}`);
}

describe('the tree of the task records', () => {
  it('nests each child under its parent, one depth deeper, and keeps a family one block', () => {
    // The children of one parent sort the way the feed sorts: the review waits, so it comes first.
    expect(
      shape([
        row('Parent', 'live', 1),
        row('Running', 'live', 3, 'Parent'),
        row('Review', 'pending', 4, 'Parent'),
        row('Done', 'completed', 5, 'Running'),
        row('Alone', 'live', 2),
      ]),
    ).to.deep.equal(['Parent@0', 'Review@1', 'Running@1', 'Done@2', 'Alone@0']);
  });

  it('takes the state of its most urgent member', () => {
    /** The states of the members of one family, and the state the family lists under. */
    const families: readonly { readonly members: readonly RailState[]; readonly state: RailState }[] = [
      { members: ['completed', 'completed'], state: 'completed' },
      { members: ['live', 'completed'], state: 'live' },
      { members: ['pending', 'live', 'completed'], state: 'pending' },
      { members: ['live', 'live'], state: 'live' },
    ];
    for (const family of families) {
      const rows = family.members.map((state, index) =>
        row(`Member ${index}`, state, index, index === 0 ? null : 'Member 0'),
      );
      // Every member of the family carries the state of the family, whatever its own state.
      expect(nestTaskTree(rows, feedOrder).map((node) => node.familyState)).to.deep.equal(
        family.members.map(() => family.state),
      );
    }
  });

  it('lists a record whose parent sits outside the list as a root', () => {
    expect(shape([row('Orphan', 'live', 2, 'Archived'), row('Top', 'live', 1)])).to.deep.equal(['Top@0', 'Orphan@0']);
  });

  it('orders the waiting and the live families on their oldest member, and the settled ones on their newest settle', () => {
    // The second family waits through its newest member, so it comes before the older live family.
    // Among the settled families, the one that holds the newest settle comes first.
    expect(
      shape([
        row('Older', 'live', 1),
        row('Family', 'live', 5),
        row('Asks', 'pending', 9, 'Family'),
        row('Settled early', 'completed', 4),
        row('Settled late', 'completed', 8),
        row('Ended last', 'completed', 12, 'Settled early'),
      ]),
    ).to.deep.equal(['Family@0', 'Asks@1', 'Older@0', 'Settled early@0', 'Ended last@1', 'Settled late@0']);
  });

  it('places every row once when a loop joins the links of the parents', () => {
    const loop = [row('First', 'live', 1, 'Second'), row('Second', 'live', 2, 'First'), row('Third', 'live', 3)];
    // A record of the loop heads one family, the other follows it as its child, and no row drops.
    expect(shape(loop)).to.deep.equal(['First@0', 'Second@1', 'Third@0']);
  });
});

/** The words of the blockers in the specs: the status as it reads, and the name of a missing record. */
const WORDS = { status: (status: string) => status, missing: (id: string) => `${id} (no record)` };

describe('the blockers of one task record', () => {
  /** The records the titles and the statuses of the blockers read from. */
  const records = [
    { id: 'a', title: 'Applied', status: 'done' },
    { id: 'b', title: 'Runs', status: 'running' },
    { id: 'c', title: 'Waits', status: 'draft' },
  ];
  /** The blockedBy list and the status of one record, and the blockers its card names. */
  const cases: readonly {
    readonly blockedBy?: readonly string[];
    readonly status: string;
    readonly named: readonly string[];
  }[] = [
    { blockedBy: ['a', 'b', 'c'], status: 'queued', named: ['[running] Runs', '[draft] Waits'] },
    { blockedBy: ['a'], status: 'queued', named: [] },
    { blockedBy: ['gone'], status: 'queued', named: ['gone (no record)'] },
    { blockedBy: ['b'], status: 'blocked', named: ['[running] Runs'] },
    { blockedBy: ['b'], status: 'draft', named: ['[running] Runs'] },
    { blockedBy: ['b'], status: 'done', named: [] },
    { status: 'running', named: [] },
  ];

  it('names each blocker that did not reach done, with its status before its title', () => {
    for (const item of cases) {
      const record = { blockedBy: item.blockedBy, status: item.status };
      expect(taskBlockers(record, records, WORDS)).to.deep.equal(item.named);
    }
  });
});
