/**
 * Specs for the task payload readers of the core contract: an update that arrives with a damaged
 * checklist or priority names no change, so the store keeps its stored values.
 */

import { expect } from 'chai';
import { readTaskCreatePayload, readTaskUpdatePayload } from '../../dist/shared/core-api.js';

describe('the task update payload', () => {
  it('keeps the stored checklist and priority when the payload damages them', () => {
    // A checklist that is no list, and a priority that is no number, name no change.
    const damaged = readTaskUpdatePayload({ id: 'task-1', input: { goals: 'The tests pass', priority: 'high' } });
    expect(damaged?.id).to.equal('task-1');
    expect(damaged?.input).to.deep.equal({});
    // An empty list still clears the checklist, and a number still sets the priority.
    const clear = readTaskUpdatePayload({ id: 'task-1', input: { goals: [], priority: 9 } });
    expect(clear?.input).to.deep.equal({ goals: [], priority: 9 });
    // A list that holds something else than text keeps its texts only.
    const mixed = readTaskUpdatePayload({ id: 'task-1', input: { goals: ['The tests pass', 4] } });
    expect(mixed?.input).to.deep.equal({ goals: ['The tests pass'] });
  });

  it('reads the ask limit as a cap of its own, and keeps zero', () => {
    const create = { title: 'Sort the files', description: '', goal: '', origin: 'user', blockedBy: [] };
    expect(readTaskCreatePayload({ ...create, maxAsks: 0 })?.maxAsks).to.equal(0);
    expect(readTaskCreatePayload({ ...create, maxAsks: 4 })?.maxAsks).to.equal(4);
    expect(readTaskCreatePayload(create)?.maxAsks).to.equal(null);
    expect(readTaskCreatePayload({ ...create, maxAsks: -1 })?.maxAsks).to.equal(null);
    // The other caps still read a number above zero only, as before.
    expect(readTaskCreatePayload({ ...create, maxTurns: 0 })?.maxTurns).to.equal(null);
    // An update names the limit it carries, zero and null included, and one that leaves it out names no change.
    expect(readTaskUpdatePayload({ id: 'task-1', input: { maxAsks: 0 } })?.input).to.deep.equal({ maxAsks: 0 });
    expect(readTaskUpdatePayload({ id: 'task-1', input: { maxAsks: null } })?.input).to.deep.equal({ maxAsks: null });
    expect(readTaskUpdatePayload({ id: 'task-1', input: {} })?.input).to.deep.equal({});
  });
});
