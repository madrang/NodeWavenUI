/**
 * Specs for the task payload readers of the core contract: an update that arrives with a damaged
 * checklist or priority names no change, so the store keeps its stored values. A task tool call
 * reads for the mcp principal alone.
 */

import { expect } from 'chai';
import { readTaskCreatePayload, readTaskToolPayload, readTaskUpdatePayload } from '../../dist/shared/core-api.js';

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

  it('reads the parent only when the payload names a record or a null', () => {
    /** The parent of one update payload, and the change it names. An empty object names none. */
    const cases: readonly { readonly parentTaskId?: unknown; readonly named: unknown }[] = [
      { parentTaskId: 'parent-1', named: { parentTaskId: 'parent-1' } },
      { parentTaskId: 'parent', named: { parentTaskId: 'parent' } },
      { parentTaskId: '', named: { parentTaskId: '' } },
      { parentTaskId: null, named: { parentTaskId: null } },
      { parentTaskId: 7, named: {} },
      { named: {} },
    ];
    for (const item of cases) {
      const update = readTaskUpdatePayload({ id: 'task-1', input: { ...item } });
      expect(update?.input).to.deep.equal(item.named);
    }
  });
});

describe('the task tool payload', () => {
  it('reads a task tool call for the mcp principal alone', () => {
    const args = { action: 'list' };
    /** The payload of one `task.tool` request, and the call it reads. Null refuses the payload. */
    const cases: readonly { readonly payload: unknown; readonly call: unknown }[] = [
      { payload: { principal: 'mcp', args, source: 'session-1' }, call: { args, source: 'session-1' } },
      { payload: { principal: 'mcp', args }, call: { args, source: null } },
      { payload: { principal: 'mcp', args, source: '' }, call: { args, source: null } },
      { payload: { principal: 'agent', args, source: 'session-1' }, call: null },
      { payload: { principal: 'mcp', source: 'session-1' }, call: null },
      { payload: { principal: 'mcp', args: 'list', source: 'session-1' }, call: null },
    ];
    for (const item of cases) {
      expect(readTaskToolPayload(item.payload)).to.deep.equal(item.call);
    }
  });
});
