/**
 * Specs for the state mapping of the cards of the rails: the tone and the state of every task
 * status, the tone of every patch state, and the tone of every outcome of an approval.
 */

import { expect } from 'chai';
import { CORE_PATCH_STATES } from '../../dist/shared/core-api.js';
import { TASK_STATUSES } from '../../dist/shared/tasks.js';
import { approvalTone, patchTone, taskState, taskTone } from '../../dist/renderer/rail-cards/card.js';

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
