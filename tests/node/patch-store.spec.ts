/**
 * Specs for the patch store: a write proposes instead of writing, the rolling patch refreshes in
 * place, an approve applies and closes the record, a denial notices the agent, a drifted file
 * conflicts instead of guessing, and the records persist across a reload.
 */

import { expect } from 'chai';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PatchStore, type PatchNotice, type PatchRecord } from '../../dist/worker/patch-store.js';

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

  /** The text one file holds, or null when nothing sits there. */
  function textOf(path: string): string | null {
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  }

  /** The four file-management changes. Every row proposes over a source that holds SOURCE_TEXT, and
   * reads the disk its apply leaves: the source first, then the destination. */
  const SOURCE_TEXT = 'line one\n';
  const CHANGES: ReadonlyArray<{
    readonly change: 'create' | 'copy' | 'delete' | 'move';
    /** The noun the denial notice names the change by. */
    readonly noun: string;
    readonly propose: (store: PatchStore, source: string, destination: string) => Promise<PatchRecord>;
    readonly sourceAfter: string | null;
    readonly destinationAfter: string | null;
  }> = [
    {
      change: 'create',
      noun: 'creation',
      propose: (store, _source, destination) => store.propose(7, null, destination, '', '', { change: 'create' }),
      sourceAfter: SOURCE_TEXT,
      destinationAfter: '',
    },
    {
      change: 'copy',
      noun: 'copy',
      propose: (store, source, destination) =>
        store.propose(7, null, destination, '', SOURCE_TEXT, { change: 'copy', target: source }),
      sourceAfter: SOURCE_TEXT,
      destinationAfter: SOURCE_TEXT,
    },
    {
      change: 'delete',
      noun: 'deletion',
      propose: (store, source) => store.propose(7, null, source, SOURCE_TEXT, '', { change: 'delete' }),
      sourceAfter: null,
      destinationAfter: null,
    },
    {
      change: 'move',
      noun: 'move',
      propose: (store, source, destination) =>
        store.propose(7, null, source, SOURCE_TEXT, SOURCE_TEXT, { change: 'move', target: destination }),
      sourceAfter: null,
      destinationAfter: SOURCE_TEXT,
    },
  ];

  for (const { change, noun, propose, sourceAfter, destinationAfter } of CHANGES) {
    it(`applies a ${change} once approved, and writes nothing before`, async () => {
      writeFileSync(target, SOURCE_TEXT);
      const destination = join(root, 'nested', 'other.md');
      const record = await propose(store, target, destination);
      expect(record.change).to.equal(change);
      expect(record.state).to.equal('pending');
      expect(textOf(target)).to.equal(SOURCE_TEXT);
      expect(textOf(destination)).to.equal(null);
      expect(await store.apply(record.id)).to.equal('applied');
      expect(textOf(target)).to.equal(sourceAfter);
      expect(textOf(destination)).to.equal(destinationAfter);
      expect(store.patch(record.id)?.state).to.equal('applied');
    });

    it(`denies a ${change} and names it in the notice of the agent`, async () => {
      writeFileSync(target, SOURCE_TEXT);
      const record = await propose(store, target, join(root, 'nested', 'other.md'));
      await store.deny(record.id);
      expect(textOf(target)).to.equal(SOURCE_TEXT);
      expect(textOf(join(root, 'nested', 'other.md'))).to.equal(null);
      expect(store.patch(record.id)?.state).to.equal('denied');
      expect(notices).to.have.lengthOf(1);
      expect(notices[0]?.text).to.include(`the ${noun} of`);
    });
  }

  /** The proposals of one chat that land a new file through a record of kind edit: the write tool
   * alone, and a write that rolls a creation or a copy back to an edit. Each row proposes into a
   * folder that sits absent, and reads the disk its apply leaves. */
  const NEW_FILES: ReadonlyArray<{
    readonly name: string;
    readonly propose: (path: string) => Promise<PatchRecord>;
  }> = [
    {
      name: 'a write that opens a new file',
      propose: (path) => store.propose(7, null, path, '', 'line new\n'),
    },
    {
      name: 'a write after a creation',
      propose: async (path) => {
        await store.propose(7, null, path, '', '', { change: 'create' });
        return store.propose(7, null, path, '', 'line new\n');
      },
    },
    {
      name: 'a write after a copy',
      propose: async (path) => {
        await store.propose(7, null, path, '', SOURCE_TEXT, { change: 'copy', target: join(root, 'source.md') });
        return store.propose(7, null, path, '', 'line new\n');
      },
    },
  ];

  for (const { name, propose } of NEW_FILES) {
    it(`makes the missing parent folders of the file of ${name} at the apply`, async () => {
      const path = join(root, 'nested', 'deep', 'new.md');
      const record = await propose(path);
      expect(record.change).to.equal('edit');
      expect(existsSync(join(root, 'nested'))).to.equal(false);
      expect(await store.apply(record.id)).to.equal('applied');
      expect(textOf(path)).to.equal('line new\n');
    });
  }

  for (const { change, propose } of CHANGES.filter((row) => row.change === 'create' || row.change === 'copy')) {
    it(`conflicts a ${change} onto a file that appeared since the proposal`, async () => {
      writeFileSync(target, SOURCE_TEXT);
      const destination = join(root, 'appeared.md');
      const record = await propose(store, target, destination);
      writeFileSync(destination, 'someone wrote here\n');
      expect(await store.apply(record.id)).to.equal('conflicted');
      expect(textOf(destination)).to.equal('someone wrote here\n');
      expect(store.patch(record.id)?.comment).to.include('appeared');
    });
  }

  it('keeps the whole text of a deleted file in its removal diff', async () => {
    writeFileSync(target, SOURCE_TEXT);
    const record = await store.propose(7, null, target, SOURCE_TEXT, '', { change: 'delete' });
    expect(record.patch).to.include('-line one');
  });

  it('conflicts a deletion of a file that drifted, and the file stays', async () => {
    writeFileSync(target, SOURCE_TEXT);
    const record = await store.propose(7, null, target, SOURCE_TEXT, '', { change: 'delete' });
    writeFileSync(target, 'someone rewrote everything here\n');
    expect(await store.apply(record.id)).to.equal('conflicted');
    expect(textOf(target)).to.equal('someone rewrote everything here\n');
    expect(store.patch(record.id)?.comment).to.include('drifted');
  });

  it('applies a deletion of a file that is already gone', async () => {
    const record = await store.propose(7, null, target, '', '', { change: 'delete' });
    expect(await store.apply(record.id)).to.equal('applied');
    expect(textOf(target)).to.equal(null);
  });

  it('names both paths of a move in the header lines of its diff', async () => {
    const record = await store.propose(7, null, join(root, 'note.md'), SOURCE_TEXT, SOURCE_TEXT, {
      change: 'move',
      target: join(root, 'nested', 'moved.md'),
    });
    expect(record.target).to.equal(join(root, 'nested', 'moved.md'));
    expect(record.patch).to.include('--- note.md');
    expect(record.patch).to.include('+++ nested/moved.md');
  });

  it('conflicts a move onto a destination that exists, and the source stays', async () => {
    writeFileSync(target, SOURCE_TEXT);
    mkdirSync(join(root, 'nested'));
    const destination = join(root, 'nested', 'other.md');
    writeFileSync(destination, 'taken\n');
    const record = await store.propose(7, null, target, SOURCE_TEXT, SOURCE_TEXT, { change: 'move', target: destination });
    expect(await store.apply(record.id)).to.equal('conflicted');
    expect(textOf(target)).to.equal(SOURCE_TEXT);
    expect(textOf(destination)).to.equal('taken\n');
    expect(store.patch(record.id)?.comment).to.include('would overwrite');
  });

  it('moves a file with the edits its diff carries, and the rename keeps the file mode', async () => {
    writeFileSync(target, SOURCE_TEXT);
    chmodSync(target, 0o755);
    const destination = join(root, 'nested', 'moved.md');
    const record = await store.propose(7, null, target, SOURCE_TEXT, 'line changed\n', { change: 'move', target: destination });
    expect(await store.apply(record.id)).to.equal('applied');
    expect(textOf(target)).to.equal(null);
    expect(textOf(destination)).to.equal('line changed\n');
    // The mode bits mean nothing on Windows, and a folder there holds no executable file.
    if (process.platform !== 'win32') {
      expect(statSync(destination).mode & 0o777).to.equal(0o755);
    }
  });

  it('conflicts a move whose source drifted under its edits', async () => {
    writeFileSync(target, SOURCE_TEXT);
    const record = await store.propose(7, null, target, SOURCE_TEXT, 'line changed\n', {
      change: 'move',
      target: join(root, 'nested', 'moved.md'),
    });
    writeFileSync(target, 'someone rewrote everything here\n');
    expect(await store.apply(record.id)).to.equal('conflicted');
    expect(textOf(target)).to.equal('someone rewrote everything here\n');
  });

  it('rolls one record from a deletion back to an edit when the chat writes the file again', async () => {
    writeFileSync(target, SOURCE_TEXT);
    const deletion = await store.propose(7, null, target, SOURCE_TEXT, '', { change: 'delete' });
    const rewrite = await store.propose(7, null, target, SOURCE_TEXT, 'line new\n');
    expect(rewrite.id).to.equal(deletion.id);
    expect(rewrite.change).to.equal('edit');
    expect(rewrite.target).to.equal(null);
    expect(await store.apply(rewrite.id)).to.equal('applied');
    expect(textOf(target)).to.equal('line new\n');
  });

  it('rolls a write on the destination of a move into the move record', async () => {
    const destination = join(root, 'nested', 'moved.md');
    const move = await store.propose(7, null, target, SOURCE_TEXT, SOURCE_TEXT, { change: 'move', target: destination });
    // The write names the destination and carries no change of its own.
    const edit = await store.propose(7, null, destination, SOURCE_TEXT, 'line edited\n');
    expect(edit.id).to.equal(move.id);
    expect(edit.path).to.equal(target);
    expect(edit.change).to.equal('move');
    expect(edit.target).to.equal(destination);
    expect(store.listPatches()).to.have.lengthOf(1);
    writeFileSync(target, SOURCE_TEXT);
    expect(await store.apply(edit.id)).to.equal('applied');
    expect(textOf(target)).to.equal(null);
    expect(textOf(destination)).to.equal('line edited\n');
  });

  it('retargets a move record when the chat moves the file on', async () => {
    const first = await store.propose(7, null, target, SOURCE_TEXT, SOURCE_TEXT, {
      change: 'move',
      target: join(root, 'first.md'),
    });
    const second = await store.propose(7, null, join(root, 'first.md'), SOURCE_TEXT, SOURCE_TEXT, {
      change: 'move',
      target: join(root, 'second.md'),
    });
    expect(second.id).to.equal(first.id);
    expect(second.path).to.equal(target);
    expect(second.target).to.equal(join(root, 'second.md'));
    expect(store.listPatches()).to.have.lengthOf(1);
  });

  it('reads a move that names no destination as an edit', async () => {
    const record = await store.propose(7, null, target, SOURCE_TEXT, 'line changed\n', { change: 'move' });
    expect(record.change).to.equal('edit');
    expect(record.target).to.equal(null);
  });

  it('relocates the creation of a waiting record, and the review creates the file there', async () => {
    const record = await store.propose(7, null, join(root, 'draft.md'), '', 'line new\n');
    const relocated = await store.relocate(record.id, join(root, 'nested', 'moved.md'), 'line new\n');
    expect(relocated?.id).to.equal(record.id);
    expect(relocated?.path).to.equal(join(root, 'nested', 'moved.md'));
    expect(relocated?.patch).to.include('+++ nested/moved.md');
    expect(store.listPatches()).to.have.lengthOf(1);
    expect(await store.apply(record.id)).to.equal('applied');
    expect(textOf(join(root, 'draft.md'))).to.equal(null);
    expect(textOf(join(root, 'nested', 'moved.md'))).to.equal('line new\n');
  });

  /** The records that never relocate. Each row proposes its record and settles what it needs. */
  const KEPT: ReadonlyArray<{ readonly name: string; readonly propose: () => Promise<PatchRecord> }> = [
    {
      name: 'a move record',
      propose: async () => {
        writeFileSync(target, SOURCE_TEXT);
        return store.propose(7, null, target, SOURCE_TEXT, SOURCE_TEXT, { change: 'move', target: join(root, 'moved.md') });
      },
    },
    {
      name: 'a denied record',
      propose: async () => {
        const record = await store.propose(7, null, join(root, 'draft.md'), '', 'line\n');
        await store.deny(record.id);
        return record;
      },
    },
  ];

  for (const { name, propose } of KEPT) {
    it(`relocates ${name} nowhere`, async () => {
      const record = await propose();
      expect(await store.relocate(record.id, join(root, 'elsewhere.md'), 'line\n')).to.equal(null);
      expect(store.patch(record.id)).to.deep.include({ path: record.path, patch: record.patch });
    });
  }

  /** The stored shapes a record can carry around its change. A stored path and a kept path are
   * relative to the workspace. */
  const STORED_SHAPES: ReadonlyArray<{
    readonly name: string;
    readonly change: string | null;
    readonly storedTarget: string | null;
    readonly expectedChange: string;
    readonly keptTarget: string | null;
  }> = [
    { name: 'no change', change: null, storedTarget: null, expectedChange: 'edit', keptTarget: null },
    { name: 'an edit', change: 'edit', storedTarget: 'stray.md', expectedChange: 'edit', keptTarget: null },
    { name: 'a copy', change: 'copy', storedTarget: 'source.md', expectedChange: 'copy', keptTarget: 'source.md' },
    {
      name: 'a move',
      change: 'move',
      storedTarget: join('nested', 'moved.md'),
      expectedChange: 'move',
      keptTarget: join('nested', 'moved.md'),
    },
    { name: 'a move without a destination', change: 'move', storedTarget: null, expectedChange: 'edit', keptTarget: null },
  ];

  for (const { name, change, storedTarget, expectedChange, keptTarget } of STORED_SHAPES) {
    it(`loads a stored record with ${name}`, async () => {
      const legacy = {
        kind: 'patch',
        id: 1,
        path: target,
        chatId: 7,
        sessionFileId: 'session-file-7',
        taskId: null,
        patch: '--- note.md\n+++ note.md\n',
        state: 'pending',
        comment: null,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
        ...(change ? { change } : {}),
        ...(storedTarget ? { target: join(root, storedTarget) } : {}),
      };
      writeFileSync(join(root, 'patches', 'patch-1.json'), JSON.stringify(legacy));
      const reopened = new PatchStore(root);
      await reopened.load();
      const loaded = reopened.patch(1);
      expect(loaded?.change).to.equal(expectedChange);
      expect(loaded?.target).to.equal(keptTarget ? join(root, keptTarget) : null);
    });
  }
});
