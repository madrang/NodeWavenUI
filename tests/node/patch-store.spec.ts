/**
 * Specs for the patch store: a write proposes instead of writing, the rolling patch refreshes in
 * place, an approve applies and closes the record, a denial notices the agent, a drifted file
 * conflicts instead of guessing, and the records persist across a reload.
 */

import { expect } from 'chai';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PatchStore, type PatchNotice } from '../../dist/worker/patch-store.js';

/** One store over a fresh temp workspace. */
function freshStore(): { store: PatchStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'nvpatch-'));
  return { store: new PatchStore(root), root };
}

describe('the patch store', () => {
  let root: string;
  let store: PatchStore;
  let notices: PatchNotice[];
  let target: string;

  beforeEach(async () => {
    const fresh = freshStore();
    root = fresh.root;
    store = fresh.store;
    await store.load();
    notices = [];
    store.onNotice((notice) => {
      notices.push(notice);
    });
    target = join(root, 'note.md');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('proposes without writing the file', async () => {
    const record = await store.propose(7, null,target, '', 'line one\nline two\n');
    expect(record.state).to.equal('pending');
    expect(record.taskId).to.equal(null);
    expect(existsSync(target)).to.equal(false);
  });

  it('refreshes the rolling patch of the same waiting file', async () => {
    const first = await store.propose(7, null, target, '', 'line one\nline two\n');
    const second = await store.propose(7, null, target, '', 'line one\nline two changed\nline three\n');
    expect(second.id).to.equal(first.id);
    expect(second.patch).to.include('line three');
    expect(store.listPatches()).to.have.lengthOf(1);
  });

  it('keeps the rolling patch of a chat across a restore, keyed on the session file id', async () => {
    const first = await store.propose(7, 'session-file-9', target, '', 'line one\n');
    // The restored chat runs under a new runtime id, with the same session file id.
    const second = await store.propose(12, 'session-file-9', target, 'line one\n', 'line one\nline two\n');
    expect(second.id).to.equal(first.id);
    expect(store.listPatches()).to.have.lengthOf(1);
  });

  it('applies on approve and closes the record', async () => {
    const record = await store.propose(7, null,target, '', 'line one\nline two\n');
    expect(await store.apply(record.id)).to.equal('applied');
    expect(readFileSync(target, 'utf8')).to.equal('line one\nline two\n');
    expect(store.patch(record.id)?.state).to.equal('applied');
  });

  it('opens a fresh record after a review closed the rolling one', async () => {
    const first = await store.propose(7, null,target, '', 'line one\n');
    await store.apply(first.id);
    const second = await store.propose(7, null,target, 'line one\n', 'line one\nline two\n');
    expect(second.id).to.not.equal(first.id);
  });

  it('denies without touching the file and notices the agent', async () => {
    writeFileSync(target, 'line one\n');
    const record = await store.propose(7, null,target, 'line one\n', 'line changed\n');
    await store.deny(record.id);
    expect(readFileSync(target, 'utf8')).to.equal('line one\n');
    expect(store.patch(record.id)?.state).to.equal('denied');
    expect(notices).to.have.lengthOf(1);
    expect(notices[0]?.chatId).to.equal(7);
    expect(notices[0]?.text).to.include('denied');
  });

  it('conflicts when the file drifted under the patch', async () => {
    const record = await store.propose(7, null,target, 'line one\nline two\n', 'line one changed\nline two\n');
    writeFileSync(target, 'someone rewrote everything here\n');
    expect(await store.apply(record.id)).to.equal('conflicted');
    expect(readFileSync(target, 'utf8')).to.equal('someone rewrote everything here\n');
    expect(store.patch(record.id)?.comment).to.include('drifted');
  });

  it('applies with the offset search after a nearby shift', async () => {
    const record = await store.propose(7, null,target, 'top\nline two\nline three\n', 'top\nline two\nline three changed\n');
    writeFileSync(target, 'inserted header\ntop\nline two\nline three\n');
    expect(await store.apply(record.id)).to.equal('applied');
    expect(readFileSync(target, 'utf8')).to.equal('inserted header\ntop\nline two\nline three changed\n');
  });

  it('denies with a comment and sends both to the agent', async () => {
    const record = await store.propose(7, null,target, '', 'proposed\n');
    await store.deny(record.id, 'Keep the original wording.');
    expect(store.patch(record.id)?.state).to.equal('denied');
    expect(store.patch(record.id)?.comment).to.equal('Keep the original wording.');
    expect(notices).to.have.lengthOf(1);
    expect(notices[0]?.text).to.include('Keep the original wording.');
  });

  it('dismisses without any notice to the agent', async () => {
    const record = await store.propose(7, null,target, '', 'proposed\n');
    await store.dismiss(record.id);
    expect(store.patch(record.id)?.state).to.equal('dismissed');
    expect(store.patch(record.id)?.comment).to.equal(null);
    expect(notices).to.have.lengthOf(0);
  });

  it('restores every record from a reload', async () => {
    const first = await store.propose(7, null,target, '', 'one\n');
    await store.apply(first.id);
    const second = await store.propose(7, null,target, 'one\n', 'two\n');
    await store.deny(second.id);
    const reopened = new PatchStore(root);
    await reopened.load();
    expect(reopened.listPatches()).to.have.lengthOf(2);
    expect(reopened.patch(first.id)?.state).to.equal('applied');
    expect(reopened.patch(second.id)?.state).to.equal('denied');
  });

  it('starts, amends, and replaces tasks, and the title names the tab', async () => {
    expect(store.openTaskTitle('session-file-7')).to.equal(null);
    await store.setTask(7, 'session-file-7', 'Fix the build', 'The rail breaks', false);
    expect(store.openTaskTitle('session-file-7')).to.equal('Fix the build');
    await store.setTask(7, 'session-file-7', 'Fix the rail', null, true);
    expect(store.openTaskTitle('session-file-7')).to.equal('Fix the rail');
    expect(store.openTask('session-file-7')?.description).to.equal('The rail breaks');
    await store.setTask(7, 'session-file-7', 'Second task', null, false);
    expect(store.openTask('session-file-7')?.title).to.equal('Second task');
    const record = await store.propose(7, 'session-file-7', target, '', 'proposed\n');
    expect(record.taskId).to.equal(store.openTask('session-file-7')?.id);
  });

  it('carries the task of a chat over a reload, keyed on the session file id', async () => {
    await store.setTask(7, 'session-file-7', 'Persisted task', null, false);
    const reopened = new PatchStore(root);
    await reopened.load();
    // The restored chat runs under a new runtime id, with the same session file id.
    expect(reopened.openTaskTitle('session-file-7')).to.equal('Persisted task');
    const amended = await reopened.setTask(12, 'session-file-7', 'Amended task', null, true);
    expect(amended.title).to.equal('Amended task');
  });

  it('matches the task of a chat through the session file id alone', async () => {
    await store.setTask(7, 'session-file-7', 'Old task', null, false);
    // A new run reuses the runtime id 7 for another chat. That chat takes no old task.
    expect(store.openTaskTitle('session-file-8')).to.equal(null);
    expect(store.openTask(null)).to.equal(null);
    const record = await store.propose(7, 'session-file-8', target, '', 'proposed\n');
    expect(record.taskId).to.equal(null);
    await store.setTask(7, 'session-file-8', 'New task', null, false);
    // The new task of the other chat leaves the old one open.
    expect(store.listTasks().map((task) => [task.title, task.closedAt])).to.deep.equal([
      ['New task', null],
      ['Old task', null],
    ]);
  });

  it('leaves an old record without a session file id open, and it names no chat', async () => {
    // The shape before the field existed: the runtime id was the only identity.
    const legacy = {
      kind: 'task',
      id: 1,
      chatId: 7,
      title: 'Legacy task',
      description: null,
      createdAt: new Date().toISOString(),
      closedAt: null,
    };
    writeFileSync(join(root, 'patches', 'task-1.json'), JSON.stringify(legacy));
    const reopened = new PatchStore(root);
    await reopened.load();
    const loaded = reopened.listTasks().find((task) => task.id === 1);
    expect(loaded?.sessionFileId).to.equal(null);
    expect(loaded?.closedAt).to.equal(null);
    expect(reopened.openTaskTitle('session-file-7')).to.equal(null);
    expect(reopened.openTask(null)).to.equal(null);
    // The load writes nothing: the record stays as it was.
    const stored = JSON.parse(readFileSync(join(root, 'patches', 'task-1.json'), 'utf8')) as Record<string, unknown>;
    expect(stored.closedAt).to.equal(null);
    expect(stored).to.not.have.property('sessionFileId');
  });

  it('closes the open task of a chat through its session file id', async () => {
    await store.setTask(7, 'session-file-7', 'Open task', null, false);
    await store.closeTask(null);
    expect(store.openTaskTitle('session-file-7')).to.equal('Open task');
    await store.closeTask('session-file-7');
    expect(store.openTaskTitle('session-file-7')).to.equal(null);
    expect(store.listTasks()[0]?.closedAt).to.be.a('string');
  });

  it('deletes one record alone, whatever its state', async () => {
    const waiting = await store.propose(7, null,join(root, 'waiting.md'), '', 'waits\n');
    const applied = await store.propose(7, null,join(root, 'applied.md'), '', 'content\n');
    await store.apply(applied.id);
    await store.deletePatch(waiting.id);
    expect(store.listPatches().map((record) => record.path.split('/').at(-1))).to.deep.equal(['applied.md']);
    expect(existsSync(join(root, 'patches', `patch-${waiting.id}.json`))).to.equal(false);
    expect(existsSync(join(root, 'patches', `patch-${applied.id}.json`))).to.equal(true);
    // A waiting record leaves without any notice to the agent.
    expect(notices).to.have.lengthOf(0);
  });

  it('clears the resolved records and keeps the waiting ones', async () => {
    await store.setTask(7, 'session-file-7', 'Old task', null, false);
    const applied = await store.propose(7, 'session-file-7', join(root, 'applied.md'), '', 'content\n');
    await store.apply(applied.id);
    const denied = await store.propose(7, 'session-file-7', join(root, 'denied.md'), '', 'no\n');
    await store.deny(denied.id);
    await store.setTask(7, 'session-file-7', 'Open task', null, false);
    const waiting = await store.propose(7, 'session-file-7', join(root, 'waiting.md'), '', 'waits\n');
    await store.propose(7, 'session-file-7', join(root, 'open-task.md'), '', 'rides\n');
    await store.clearResolved();
    const states = store.listPatches().map((record) => [record.path.split('/').at(-1), record.state]);
    expect(states).to.deep.equal([
      ['open-task.md', 'pending'],
      ['waiting.md', 'pending'],
    ]);
    expect(existsSync(join(root, 'patches', `patch-${applied.id}.json`))).to.equal(false);
    expect(existsSync(join(root, 'patches', `patch-${waiting.id}.json`))).to.equal(true);
    // The closed task of the cleared records drops, the open task stays for the tab name.
    expect(store.listTasks().map((task) => task.title)).to.deep.equal(['Open task']);
  });
});
