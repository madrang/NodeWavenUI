/**
 * Specs for the file tool permissions: every write proposes without a card, an outside read
 * asks one card, a deny rule refuses, an allow rule reads free, the workspace config files
 * refuse without a rule, a `..` or a symlink never carries a path out of the folder its name
 * starts with, the pending patch overlays the reads, and the read-first gate holds until the
 * chat reads the file. The reads run through the `read` tool, and the file management through the
 * `files` tool: each of its actions proposes one patch, or changes the patch that creates a file
 * no review created yet, the refusals name their reason, and the reads of the chat answer as if a
 * proposed change landed.
 */

import { expect } from 'chai';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createReadTool, type AgentToolDeps } from '../../dist/worker/agent-tools.js';
import { createFileTools, type FileToolDeps } from '../../dist/worker/file-tools.js';
import { PatchStore } from '../../dist/worker/patch-store.js';
import type { AgentTool } from '../../dist/worker/agent-tools.js';
import type { PathRule } from '../../dist/shared/permissions.js';

/** One recorded permission call of the fake gate. */
interface RecordedCheck {
  action: string;
  path: string;
}

/** The read tool over the gates and the store of one file tool set. */
function readToolOver(fileDeps: FileToolDeps): AgentTool {
  return createReadTool({
    gate: fileDeps.check,
    mcpClients: {
      readResource: async () => '',
      nativeTools: () => [],
      runNativeTool: async () => {
        throw new Error('not used');
      },
    },
    runWindowTool: async () => {
      throw new Error('not used');
    },
    workspacePath: fileDeps.workspacePath,
    workPath: fileDeps.workPath,
    storageShares: { readKey: async () => null },
    toolRules: () => [],
    source: fileDeps.source,
    chatId: fileDeps.chatId,
    sessionFileId: fileDeps.sessionFileId,
    patchStore: fileDeps.store,
    pathRules: fileDeps.pathRules,
  } as unknown as AgentToolDeps);
}

describe('the file tool permissions', () => {
  let root: string;
  let outside: string;
  let checks: RecordedCheck[];
  let rules: readonly PathRule[];
  let store: PatchStore;
  let files: AgentTool;
  let write: AgentTool;
  let read: AgentTool;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nvfiles-'));
    source = join(root, 'note.md');
    outside = mkdtempSync(join(tmpdir(), 'nvoutside-'));
    checks = [];
    rules = [];
    store = new PatchStore(root);
    await store.load();
    const deps: FileToolDeps = {
      check: {
        check: async (_principal, action, target, _detail, _source) => {
          checks.push({ action, path: target.path });
        },
      },
      workspacePath: root,
      workPath: root,
      chatId: 3,
      sessionFileId: 'spec-session',
      source: 'chat-agent:3',
      store,
      pathRules: () => rules,
    };
    const tools = createFileTools(deps);
    files = tools.find((tool) => tool.name === 'files')!;
    write = tools.find((tool) => tool.name === 'write')!;
    read = readToolOver(deps);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('proposes a workspace write without a card', async () => {
    const output = await write.run({ action: 'write', path: 'inside.md', text: 'one\n' });
    expect(checks).to.deep.equal([]);
    expect(output.text).to.include('waits for review');
    expect(store.listPatches()).to.have.lengthOf(1);
    expect(existsSync(join(root, 'inside.md'))).to.equal(false);
  });

  it('proposes a patch for a write outside the workspace without a card', async () => {
    const target = join(outside, 'agent-test.md');
    const output = await write.run({ action: 'write', path: target, text: 'outside\n' });
    expect(checks).to.deep.equal([]);
    expect(output.text).to.include('waits for review');
    expect(store.listPatches()).to.have.lengthOf(1);
    expect(existsSync(target)).to.equal(false);
  });

  it('asks one read card for a read outside the workspace', async () => {
    const target = join(outside, 'note.txt');
    writeFileSync(target, 'content');
    await read.run({ action: 'read', path: target });
    expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(target) }]);
  });

  it('refuses a write and a read under a deny rule', async () => {
    rules = [{ path: 'secrets', name: '', mode: 'deny' }];
    writeFileSync(join(root, 'secrets'), 'key');
    const writeError = await errorOf(() => write.run({ action: 'write', path: 'secrets', text: 'leak' }));
    const readError = await errorOf(() => read.run({ action: 'read', path: 'secrets' }));
    expect(writeError).to.include('denies every agent write');
    expect(readError).to.include('denies every agent access');
    expect(checks).to.deep.equal([]);
  });

  it('reads free under an allow rule', async () => {
    rules = [{ path: 'docs', name: '', mode: 'allow' }];
    writeFileSync(join(root, 'docs'), 'open data');
    const output = await read.run({ action: 'read', path: 'docs' });
    expect(output.text).to.equal('open data');
    expect(checks).to.deep.equal([]);
  });

  it('refuses the workspace config files without a rule', async () => {
    writeFileSync(join(root, '.nodewavenui-settings.json'), '{"remote-token":"secret"}');
    const readError = await errorOf(() => read.run({ action: 'read', path: '.nodewavenui-settings.json' }));
    const writeError = await errorOf(() => write.run({ action: 'write', path: '.nodewavenui-settings.json', text: '{}' }));
    expect(readError).to.include('holds workspace configuration');
    expect(writeError).to.include('holds workspace configuration');
    expect(checks).to.deep.equal([]);
  });

  it('refuses the remote certificate folder without a rule, and a rule opens it', async () => {
    mkdirSync(join(root, '.nodewavenui-remote'));
    writeFileSync(join(root, '.nodewavenui-remote', 'key.pem'), 'private');
    const refused = await errorOf(() => read.run({ action: 'read', path: '.nodewavenui-remote/key.pem' }));
    expect(refused).to.include('holds workspace configuration');
    rules = [{ path: '.nodewavenui-remote', name: 'Remote certificate', mode: 'allow' }];
    const output = await read.run({ action: 'read', path: '.nodewavenui-remote/key.pem' });
    expect(output.text).to.equal('private');
    expect(checks).to.deep.equal([]);
  });

  it('skips refused paths inside a grep scan', async () => {
    writeFileSync(join(root, 'note.md'), 'needle');
    writeFileSync(join(root, '.nodewavenui-settings.json'), '{"needle":"secret"}');
    const output = await read.run({ action: 'grep', path: root, pattern: 'needle' });
    expect(output.text).to.include('note.md');
    expect(output.text).to.not.include('.nodewavenui-settings.json');
  });

  it('asks one card for a read that climbs out of an allowed folder with ..', async () => {
    rules = [{ path: 'src', name: '', mode: 'allow' }];
    const target = join(outside, 'note.txt');
    writeFileSync(target, 'outside');
    // The path joins by hand: `join` would fold the `..` before the tool sees it.
    const climbing = `${root}/src/../../${relative(join(root, '..'), target)}`;
    const output = await read.run({ action: 'read', path: climbing });
    expect(output.text).to.equal('outside');
    expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(target) }]);
  });

  it('refuses a denied folder that a .. reaches under an allowed one', async () => {
    rules = [
      { path: 'src', name: '', mode: 'allow' },
      { path: 'src/secrets', name: '', mode: 'deny' },
    ];
    mkdirSync(join(root, 'src', 'secrets'), { recursive: true });
    writeFileSync(join(root, 'src', 'secrets', 'key.txt'), 'key');
    const error = await errorOf(() => read.run({ action: 'read', path: `${root}/src/sub/../secrets/key.txt` }));
    expect(error).to.include('denies every agent access');
    expect(checks).to.deep.equal([]);
  });

  it('refuses a config file that a .. reaches under an allowed folder', async () => {
    rules = [{ path: 'src', name: '', mode: 'allow' }];
    writeFileSync(join(root, '.nodewavenui-settings.json'), '{"remote-token":"secret"}');
    const readError = await errorOf(() => read.run({ action: 'read', path: `${root}/src/../.nodewavenui-settings.json` }));
    const writeError = await errorOf(() =>
      write.run({ action: 'write', path: `${root}/src/../.nodewavenui-settings.json`, text: '{}' }),
    );
    expect(readError).to.include('holds workspace configuration');
    expect(writeError).to.include('holds workspace configuration');
    expect(checks).to.deep.equal([]);
  });

  // A directory symlink needs a privilege on Windows.
  (process.platform === 'win32' ? it.skip : it)('reads a symlink as its target, outside the rule of its name', async () => {
    rules = [{ path: 'link', name: '', mode: 'allow' }];
    const target = join(outside, 'note.txt');
    writeFileSync(target, 'through the link');
    symlinkSync(outside, join(root, 'link'), 'dir');
    const output = await read.run({ action: 'read', path: 'link/note.txt' });
    expect(output.text).to.equal('through the link');
    expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(target) }]);
  });

  (process.platform === 'win32' ? it.skip : it)('skips a denied folder that a symlinked name reaches in a grep scan', async () => {
    rules = [{ path: 'secrets', name: '', mode: 'deny' }];
    mkdirSync(join(root, 'secrets'));
    writeFileSync(join(root, 'secrets', 'key.md'), 'needle');
    symlinkSync(join(root, 'secrets'), join(root, 'link'), 'dir');
    const output = await read.run({ action: 'grep', path: root, pattern: 'needle' });
    expect(output.text).to.equal('No match.');
  });

  (process.platform === 'win32' ? it.skip : it)('ends a grep scan on a symlink cycle, and reads each folder once', async () => {
    writeFileSync(join(root, 'note.md'), 'needle');
    // The link resolves back to the scanned folder, so a walk without a memory never ends.
    symlinkSync('.', join(root, 'loop'), 'dir');
    const scan = read.run({ action: 'grep', path: root, pattern: 'needle' });
    const output = await Promise.race([scan, new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000))]);
    expect(output, 'the scan did not end').to.not.equal(null);
    expect(output?.text).to.equal(`${realpathSync(join(root, 'note.md'))}:1:needle`);
  });

  it('reads free under a known path outside the workspace', async () => {
    const target = join(outside, 'note.txt');
    writeFileSync(target, 'outside');
    rules = [{ path: outside, name: 'Other project', mode: 'allow' }];
    const output = await read.run({ action: 'read', path: target });
    expect(output.text).to.equal('outside');
    expect(checks).to.deep.equal([]);
  });

  it('joins a relative path to the working folder of the chat, outside the workspace', async () => {
    const target = join(outside, 'note.txt');
    writeFileSync(target, 'outside');
    rules = [{ path: outside, name: 'Other project', mode: 'allow' }];
    const outsideDeps: FileToolDeps = {
      check: {
        check: async (_principal, action, target) => {
          checks.push({ action, path: target.path });
        },
      },
      workspacePath: root,
      workPath: outside,
      chatId: 3,
      sessionFileId: 'spec-session',
      source: 'chat-agent:3',
      store,
      pathRules: () => rules,
    };
    const output = await readToolOver(outsideDeps).run({ action: 'read', path: 'note.txt' });
    expect(output.text).to.equal('outside');
    expect(checks).to.deep.equal([]);
  });

  it('reads a written file back with its pending patch applied', async () => {
    await write.run({ action: 'write', path: 'draft.md', text: 'one\ntwo\n' });
    const output = await read.run({ action: 'read', path: 'draft.md' });
    expect(output.text).to.equal('one\ntwo\n');
    expect(existsSync(join(root, 'draft.md'))).to.equal(false);
  });

  it('stacks a later write on the pending content', async () => {
    await write.run({ action: 'write', path: 'stack.md', text: 'alpha\n' });
    await write.run({ action: 'replace', path: 'stack.md', oldText: 'alpha', newText: 'beta' });
    const output = await read.run({ action: 'read', path: 'stack.md' });
    expect(output.text).to.equal('beta\n');
    const records = store.listPatches().filter((record) => record.path === join(root, 'stack.md'));
    expect(records).to.have.lengthOf(1);
  });

  it('greps and lists the pending files of the chat', async () => {
    await write.run({ action: 'write', path: 'needle.md', text: 'the needle sleeps\n' });
    const grep = await read.run({ action: 'grep', path: root, pattern: 'needle sleeps' });
    expect(grep.text).to.include('needle.md');
    const list = await read.run({ action: 'folder', path: root });
    expect(list.text).to.include('needle.md');
    expect(existsSync(join(root, 'needle.md'))).to.equal(false);
  });

  it('keeps the overlay across a restore, keyed on the session file id', async () => {
    // The write runs under chat id 3; the restored chat runs under a new runtime id.
    await write.run({ action: 'write', path: 'restore.md', text: 'first\n' });
    const restoredDeps = {
      check: { check: async () => {} },
      workspacePath: root,
      workPath: root,
      chatId: 9,
      sessionFileId: 'spec-session',
      source: 'chat-agent:9',
      store,
      pathRules: () => rules,
    };
    const restoredTools = createFileTools(restoredDeps);
    const restoredRead = readToolOver(restoredDeps);
    const first = await restoredRead.run({ action: 'read', path: 'restore.md' });
    expect(first.text).to.equal('first\n');
    await restoredTools.find((tool) => tool.name === 'write')!.run({ action: 'replace', path: 'restore.md', oldText: 'first', newText: 'second' });
    const records = store.listPatches().filter((record) => record.path === join(root, 'restore.md'));
    expect(records).to.have.lengthOf(1);
    const again = await restoredRead.run({ action: 'read', path: 'restore.md' });
    expect(again.text).to.equal('second\n');
    // The listing of the chat names the pending file too, under the restored identity.
    const list = await restoredRead.run({ action: 'folder', path: root });
    expect(list.text).to.include('restore.md');
  });

  it('holds the read-first gate until the chat reads the file', async () => {
    const path = join(root, 'existing.md');
    writeFileSync(path, 'current text');
    const gateError = await errorOf(() => write.run({ action: 'write', path, text: 'new text' }));
    expect(gateError).to.include('never read');
    await read.run({ action: 'read', path });
    await write.run({ action: 'write', path, text: 'new text' });
    expect(store.listPatches()).to.have.lengthOf(1);
  });

  /** The text one file holds, or null when nothing sits there. */
  function textOf(path: string): string | null {
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  }

  const SOURCE = 'line one\n';
  /** The file the `files` action rows change. `beforeEach` sets it with the workspace. */
  let source: string;

  /** The four actions of the `files` tool over a source file that holds SOURCE. Each row reads the
   * record its action proposes and the disk the review still holds. */
  const ACTIONS: ReadonlyArray<{
    readonly action: 'create' | 'delete' | 'move' | 'copy';
    readonly args: Readonly<Record<string, string>>;
    /** True when the action changes the existing file, so the chat must read it first. */
    readonly needsRead: boolean;
    readonly change: string;
    /** The second path of the record, relative to the workspace, or null. */
    readonly target: string | null;
    /** Every path the action would touch, relative to the workspace. */
    readonly touches: readonly string[];
    /** The paths that already hold SOURCE before the call. */
    readonly existing: readonly string[];
  }> = [
    { action: 'create', args: { path: 'new.md' }, needsRead: false, change: 'create', target: null, touches: ['new.md'], existing: [] },
    { action: 'delete', args: { path: 'note.md' }, needsRead: true, change: 'delete', target: null, touches: ['note.md'], existing: ['note.md'] },
    {
      action: 'move',
      args: { path: 'note.md', destination: join('nested', 'moved.md') },
      needsRead: true,
      change: 'move',
      target: join('nested', 'moved.md'),
      touches: ['note.md', join('nested', 'moved.md')],
      existing: ['note.md'],
    },
    {
      action: 'copy',
      args: { path: 'note.md', destination: 'copy.md' },
      needsRead: true,
      change: 'copy',
      target: 'note.md',
      touches: ['note.md', 'copy.md'],
      existing: ['note.md'],
    },
  ];

  for (const { action, args, needsRead, change, target, touches, existing } of ACTIONS) {
    it(`proposes a ${action} without a card, and the disk waits for the review`, async () => {
      writeFileSync(source, SOURCE);
      if (needsRead) {
        await read.run({ action: 'read', path: source });
      }
      const output = await files.run({ action, ...args });
      expect(output.text).to.include('waits for review');
      // The permission pipeline hears the read alone: a proposal is no write, so it asks nothing.
      expect(checks).to.deep.equal(needsRead ? [{ action: 'read', path: realpathSync(source) }] : []);
      const [record] = store.listPatches();
      expect(record?.change).to.equal(change);
      expect(record?.target).to.equal(target ? join(root, target) : null);
      for (const path of touches) {
        expect(textOf(join(root, path))).to.equal(existing.includes(path) ? SOURCE : null);
      }
    });

    if (needsRead) {
      it(`holds the read-first gate of a ${action}`, async () => {
        writeFileSync(source, SOURCE);
        const error = await errorOf(() => files.run({ action, ...args }));
        expect(error).to.include('never read');
        expect(store.listPatches()).to.have.lengthOf(0);
      });
    }
  }

  /** One call of the `files` tool that must refuse. Each row builds its own disk state. */
  const REFUSALS: ReadonlyArray<{
    readonly name: string;
    readonly build: () => Promise<void> | void;
    readonly call: Readonly<Record<string, string>>;
    readonly error: string;
  }> = [
    { name: 'an unknown action', build: () => {}, call: { action: 'rename', path: 'a.md' }, error: 'Unknown action "rename" for files' },
    { name: 'a missing action', build: () => {}, call: { path: 'a.md' }, error: 'Unknown action' },
    {
      name: 'a missing destination',
      build: async () => {
        writeFileSync(source, SOURCE);
        await read.run({ action: 'read', path: source });
      },
      call: { action: 'move', path: 'note.md' },
      error: 'Action "files.move" requires: destination.',
    },
    {
      name: 'a missing file',
      build: () => {},
      call: { action: 'delete', path: 'absent.md' },
      error: 'does not exist',
    },
    {
      name: 'a folder',
      build: () => mkdirSync(join(root, 'sub')),
      call: { action: 'delete', path: 'sub' },
      error: 'serves files only',
    },
    {
      name: 'a create onto an existing file',
      build: () => writeFileSync(source, SOURCE),
      call: { action: 'create', path: 'note.md' },
      error: 'exists already',
    },
    {
      name: 'a create onto a file the chat proposed',
      build: async () => {
        await write.run({ action: 'write', path: 'draft.md', text: 'draft\n' });
      },
      call: { action: 'create', path: 'draft.md' },
      error: 'exists already',
    },
    {
      name: 'a move onto an existing destination',
      build: async () => {
        writeFileSync(source, SOURCE);
        writeFileSync(join(root, 'taken.md'), 'taken\n');
        await read.run({ action: 'read', path: source });
      },
      call: { action: 'move', path: 'note.md', destination: 'taken.md' },
      error: 'refuses to overwrite',
    },
    {
      name: 'a copy onto an existing destination',
      build: async () => {
        writeFileSync(source, SOURCE);
        writeFileSync(join(root, 'taken.md'), 'taken\n');
        await read.run({ action: 'read', path: source });
      },
      call: { action: 'copy', path: 'note.md', destination: 'taken.md' },
      error: 'refuses to overwrite',
    },
    {
      name: 'a destination under a file',
      build: async () => {
        writeFileSync(source, SOURCE);
        writeFileSync(join(root, 'blocker'), 'a file\n');
        await read.run({ action: 'read', path: source });
      },
      call: { action: 'move', path: 'note.md', destination: 'blocker/x.md' },
      error: 'is a file, so no file can sit under it',
    },
    {
      name: 'a source under a deny rule',
      build: () => {
        rules = [{ path: 'secrets', name: '', mode: 'deny' }];
        writeFileSync(join(root, 'secrets'), 'key');
      },
      call: { action: 'delete', path: 'secrets' },
      error: 'denies every agent write',
    },
    {
      name: 'a destination under a deny rule',
      build: async () => {
        rules = [{ path: 'vault', name: '', mode: 'deny' }];
        writeFileSync(source, SOURCE);
        await read.run({ action: 'read', path: source });
      },
      call: { action: 'move', path: 'note.md', destination: 'vault/x.md' },
      error: 'denies every agent write',
    },
    {
      name: 'a destination that holds workspace configuration',
      build: async () => {
        writeFileSync(source, SOURCE);
        await read.run({ action: 'read', path: source });
      },
      call: { action: 'copy', path: 'note.md', destination: '.nodewavenui-settings.json' },
      error: 'holds workspace configuration',
    },
    {
      name: 'the deletion of a binary file',
      build: async () => {
        writeFileSync(source, 'a\u0000b\n');
        await read.run({ action: 'read', path: source });
      },
      call: { action: 'delete', path: 'note.md' },
      error: 'Binary file deletion is not implemented',
    },
    {
      name: 'the copy of a binary file',
      build: async () => {
        writeFileSync(source, 'a\u0000b\n');
        await read.run({ action: 'read', path: source });
      },
      call: { action: 'copy', path: 'note.md', destination: 'copy.md' },
      error: 'Binary file copy is not implemented',
    },
    {
      name: 'a path a pending deletion empties',
      build: async () => {
        writeFileSync(source, SOURCE);
        await read.run({ action: 'read', path: source });
        await files.run({ action: 'delete', path: 'note.md' });
      },
      call: { action: 'move', path: 'note.md', destination: 'x.md' },
      error: 'deletes this file and waits for review',
    },
  ];

  for (const { name, build, call, error } of REFUSALS) {
    it(`refuses ${name} and proposes nothing`, async () => {
      await build();
      const before = store.listPatches().length;
      expect(await errorOf(() => files.run(call))).to.include(error);
      expect(store.listPatches()).to.have.lengthOf(before);
    });
  }

  /** A path that a waiting record of the chat empties. The file sits on disk until the review
   * applies, so a creation and an arrival there refuse, and the refusal names the record. */
  const EMPTIED: ReadonlyArray<{
    readonly name: string;
    readonly empty: () => Promise<unknown>;
    /** How the refusal names the waiting record. The paths resolve when the test runs. */
    readonly named: () => string;
    /** The way the refusal gives after the path, or nothing when the call waits for the review. */
    readonly advice: string;
  }> = [
    {
      name: 'a pending deletion',
      empty: () => files.run({ action: 'delete', path: 'note.md' }),
      named: () => 'deletes this file and waits for review, so nothing lands at',
      advice: ' To change the content of the file now, write it with the write tool.',
    },
    {
      name: 'a pending move away',
      empty: () => files.run({ action: 'move', path: 'note.md', destination: 'moved.md' }),
      named: () => `moves this file to ${join(realpathSync(root), 'moved.md')} and waits for review, so nothing lands at`,
      advice: '',
    },
  ];

  /** Empties the path of the source file through the record the row makes. */
  async function emptied(empty: () => Promise<unknown>): Promise<void> {
    writeFileSync(source, SOURCE);
    await read.run({ action: 'read', path: source });
    await empty();
  }

  for (const { name, empty, named, advice } of EMPTIED) {
    it(`refuses a creation on a path ${name} empties, and names the record`, async () => {
      await emptied(empty);
      const refusal = await errorOf(() => files.run({ action: 'create', path: 'note.md' }));
      expect(refusal).to.include(`${named()} ${realpathSync(source)} until that review applies.${advice}`);
      expect(store.listPatches()).to.have.lengthOf(1);
    });

    it(`refuses a copy onto a path ${name} empties, and names the record`, async () => {
      await emptied(empty);
      writeFileSync(join(root, 'other.md'), 'other\n');
      await read.run({ action: 'read', path: 'other.md' });
      const refusal = await errorOf(() => files.run({ action: 'copy', path: 'other.md', destination: 'note.md' }));
      expect(refusal).to.include(`${named()} ${realpathSync(source)} until that review applies.${advice}`);
      expect(store.listPatches()).to.have.lengthOf(1);
    });
  }

  /** The three forms of a destination, over the file src/a.ts. */
  const DESTINATIONS: ReadonlyArray<{ readonly raw: string; readonly target: string }> = [
    { raw: 'renamed.ts', target: join('src', 'renamed.ts') },
    { raw: 'renamed', target: join('src', 'renamed.ts') },
    { raw: 'lib/', target: join('lib', 'a.ts') },
    { raw: join('lib', 'deep', 'x.ts'), target: join('lib', 'deep', 'x.ts') },
  ];

  for (const { raw, target } of DESTINATIONS) {
    it(`reads the destination "${raw}" as ${target}`, async () => {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src', 'a.ts'), SOURCE);
      await read.run({ action: 'read', path: 'src/a.ts' });
      await files.run({ action: 'move', path: 'src/a.ts', destination: raw });
      expect(store.listPatches()[0]?.target).to.equal(join(root, target));
    });
  }

  it('reads a deleted file as absent, and lists it and greps it nowhere', async () => {
    mkdirSync(join(root, 'src'));
    const path = join(root, 'src', 'note.md');
    writeFileSync(path, 'the needle sleeps\n');
    await read.run({ action: 'read', path });
    await files.run({ action: 'delete', path: 'src/note.md' });
    const absent = await errorOf(() => read.run({ action: 'read', path }));
    expect(absent).to.include('sits absent while patch');
    expect(absent).to.include('deletes the file');
    const list = await read.run({ action: 'folder', path: join(root, 'src') });
    expect(list.text).to.not.include('note.md');
    const scan = await read.run({ action: 'grep', path: join(root, 'src'), pattern: 'needle sleeps' });
    expect(scan.text).to.equal('No match.');
    // The file waits on disk for the review.
    expect(textOf(path)).to.equal('the needle sleeps\n');
  });

  it('reads a moved file at its destination, and nowhere at its source', async () => {
    mkdirSync(join(root, 'src'));
    const path = join(root, 'src', 'a.ts');
    const destination = join(root, 'lib', 'b.ts');
    writeFileSync(path, 'export const a = 1;\n');
    await read.run({ action: 'read', path });
    await files.run({ action: 'move', path: 'src/a.ts', destination: 'lib/b.ts' });
    const moved = await read.run({ action: 'read', path: 'lib/b.ts' });
    expect(moved.text).to.equal('export const a = 1;\n');
    const sourceError = await errorOf(() => read.run({ action: 'read', path }));
    expect(sourceError).to.include('moves the file to');
    expect((await read.run({ action: 'folder', path: join(root, 'lib') })).text).to.include('b.ts');
    expect((await read.run({ action: 'folder', path: join(root, 'src') })).text).to.equal('(the folder holds nothing)');
    expect((await read.run({ action: 'grep', path: join(root, 'src'), pattern: 'export' })).text).to.equal('No match.');
    // The destination folder sits only in the virtual view until the review, so the scan reaches
    // the moved file through its own path.
    expect((await read.run({ action: 'grep', path: 'lib/b.ts', pattern: 'export' })).text).to.include('lib/b.ts:1:');
    expect(textOf(path)).to.equal('export const a = 1;\n');
    expect(textOf(destination)).to.equal(null);
  });

  it('greps one file by its path, and a file the chat proposed', async () => {
    writeFileSync(source, 'the needle sleeps\n');
    const single = await read.run({ action: 'grep', path: 'note.md', pattern: 'needle' });
    expect(single.text).to.equal(`${realpathSync(source)}:1:the needle sleeps`);
    await write.run({ action: 'write', path: 'draft.md', text: 'a needle in a draft\n' });
    const draft = await read.run({ action: 'grep', path: 'draft.md', pattern: 'needle' });
    expect(draft.text).to.include('a needle in a draft');
  });

  it('rolls a write on the destination of a move into the move record', async () => {
    mkdirSync(join(root, 'src'));
    const path = join(root, 'src', 'a.ts');
    const destination = join(root, 'lib', 'b.ts');
    writeFileSync(path, 'export const a = 1;\n');
    await read.run({ action: 'read', path });
    await files.run({ action: 'move', path: 'src/a.ts', destination: 'lib/b.ts' });
    await write.run({ action: 'replace', path: 'lib/b.ts', oldText: 'a = 1', newText: 'a = 2' });
    const [record] = store.listPatches();
    expect(store.listPatches()).to.have.lengthOf(1);
    expect(record?.change).to.equal('move');
    expect(record?.path).to.equal(path);
    expect(record?.patch).to.include('+++ lib/b.ts');
    expect(record?.patch).to.include('+export const a = 2;');
    expect(await store.apply(record!.id)).to.equal('applied');
    expect(textOf(path)).to.equal(null);
    expect(textOf(destination)).to.equal('export const a = 2;\n');
  });

  it('refuses a write on the path a pending move carries away', async () => {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.ts'), SOURCE);
    await read.run({ action: 'read', path: 'src/a.ts' });
    await files.run({ action: 'move', path: 'src/a.ts', destination: 'lib/b.ts' });
    const error = await errorOf(() => write.run({ action: 'write', path: 'src/a.ts', text: 'again\n' }));
    expect(error).to.include('moves this file to');
    expect(store.listPatches()).to.have.lengthOf(1);
  });

  it('rolls a pending deletion back to an edit when the chat writes the file again', async () => {
    writeFileSync(source, SOURCE);
    await read.run({ action: 'read', path: source });
    await files.run({ action: 'delete', path: 'note.md' });
    await write.run({ action: 'write', path: 'note.md', text: 'again\n' });
    const [record] = store.listPatches();
    expect(record?.change).to.equal('edit');
    expect(record?.target).to.equal(null);
  });

  it('fills the blank file of a pending deletion when the chat inserts lines', async () => {
    writeFileSync(source, 'one\ntwo\n');
    await read.run({ action: 'read', path: source });
    await files.run({ action: 'delete', path: 'note.md' });
    await write.run({ action: 'insert', path: 'note.md', text: 'zero\n', line: 1, before: true });
    const [record] = store.listPatches();
    // The file reads as blank, so the patch removes every line of the file and adds the inserted text.
    const lines = (record?.patch ?? '').split('\n');
    expect(lines.filter((line) => line.startsWith('-') && !line.startsWith('---'))).to.deep.equal(['-one', '-two']);
    expect(lines).to.include('+zero');
    expect(record?.change).to.equal('edit');
  });

  it('refuses a replace on a file a pending deletion empties, because no passage sits there', async () => {
    writeFileSync(source, 'one\ntwo\n');
    await read.run({ action: 'read', path: source });
    await files.run({ action: 'delete', path: 'note.md' });
    const error = await errorOf(() => write.run({ action: 'replace', path: 'note.md', oldText: 'one', newText: 'ONE' }));
    expect(error).to.include('sits nowhere');
    expect(store.listPatches()[0]?.change).to.equal('delete');
  });

  /** The sessions a copy comes from, over a source file that holds one text on disk and a pending
   * edit of the first session. Each row names the session file id of the copying chat and the text
   * its copy holds. */
  const COPY_SESSIONS: ReadonlyArray<{
    readonly name: string;
    readonly sessionFileId: string;
    readonly copied: string;
  }> = [
    { name: 'the same session', sessionFileId: 'spec-session', copied: 'line one changed\n' },
    { name: 'another session', sessionFileId: 'other-session', copied: 'line one\n' },
  ];

  for (const { name, sessionFileId, copied } of COPY_SESSIONS) {
    it(`copies the file from ${name} with the text that session reads`, async () => {
      writeFileSync(source, 'line one\n');
      await read.run({ action: 'read', path: source });
      await write.run({ action: 'replace', path: 'note.md', oldText: 'line one', newText: 'line one changed' });
      const copyDeps: FileToolDeps = {
        check: { check: async () => {} },
        workspacePath: root,
        workPath: root,
        chatId: 9,
        sessionFileId,
        source: 'chat-agent:9',
        store,
        pathRules: () => rules,
      };
      const copyTools = createFileTools(copyDeps);
      const copyRead = readToolOver(copyDeps);
      await copyRead.run({ action: 'read', path: source });
      await copyTools.find((tool) => tool.name === 'files')!.run({ action: 'copy', path: 'note.md', destination: 'copy.md' });
      const copy = store.listPatches().find((record) => record.change === 'copy');
      // The copy opens a record of its own, and the edit of the source keeps its record.
      expect(copy?.sessionFileId).to.equal(sessionFileId);
      expect(copy?.target).to.equal(realpathSync(source));
      expect(store.listPatches().filter((record) => record.path === realpathSync(source))).to.have.lengthOf(1);
      // Every record applies, and the copy holds the text the copying chat read.
      for (const record of store.listPatches()) {
        expect(await store.apply(record.id)).to.equal('applied');
      }
      expect(textOf(join(root, 'copy.md'))).to.equal(copied);
    });
  }

  /** The changes the chat proposes one after another on one file. Each row reads the records left
   * and the change and the paths of the one that stays. */
  const SEQUENCES: ReadonlyArray<{
    readonly name: string;
    readonly steps: readonly Readonly<Record<string, string>>[];
    readonly change: string;
    readonly target: string | null;
  }> = [
    {
      name: 'a move of the moved file retargets the record',
      steps: [
        { action: 'move', path: 'a.ts', destination: 'b.ts' },
        { action: 'move', path: 'b.ts', destination: 'deep/c.ts' },
      ],
      change: 'move',
      target: join('deep', 'c.ts'),
    },
    {
      name: 'a deletion of the moved file empties the record',
      steps: [
        { action: 'move', path: 'a.ts', destination: 'b.ts' },
        { action: 'delete', path: 'b.ts' },
      ],
      change: 'delete',
      target: null,
    },
  ];

  for (const { name, steps, change, target } of SEQUENCES) {
    it(`keeps one record through ${name}`, async () => {
      writeFileSync(join(root, 'a.ts'), SOURCE);
      await read.run({ action: 'read', path: 'a.ts' });
      for (const step of steps) {
        await files.run(step);
      }
      const [record] = store.listPatches();
      expect(store.listPatches()).to.have.lengthOf(1);
      // The record stays keyed on the file that sits on disk.
      expect(record?.path).to.equal(join(root, 'a.ts'));
      expect(record?.change).to.equal(change);
      expect(record?.target).to.equal(target ? join(root, target) : null);
    });
  }

  /** The proposals of the chat that create a file no review created yet. Each row builds its
   * record, and reads the fields the record keeps. A path is relative to the workspace. */
  const CREATIONS: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly change: string;
    /** The text the review creates. A creation holds none. */
    readonly text: string;
    /** The source of a copy as the record names it, or null. */
    readonly target: () => string | null;
    readonly build: () => Promise<void>;
  }> = [
    {
      name: 'a creation',
      path: 'new.md',
      change: 'create',
      text: '',
      target: () => null,
      build: async () => {
        await files.run({ action: 'create', path: 'new.md' });
      },
    },
    {
      name: 'a write that opens a new file',
      path: 'draft.md',
      change: 'edit',
      text: 'draft\n',
      target: () => null,
      build: async () => {
        await write.run({ action: 'write', path: 'draft.md', text: 'draft\n' });
      },
    },
    {
      name: 'a copy',
      path: 'copy.md',
      change: 'copy',
      text: SOURCE,
      target: () => realpathSync(source),
      build: async () => {
        writeFileSync(source, SOURCE);
        await read.run({ action: 'read', path: source });
        await files.run({ action: 'copy', path: 'note.md', destination: 'copy.md' });
      },
    },
  ];

  /** The path the review creates a moved file at, relative to the workspace. */
  const MOVED = join('nested', 'moved.md');

  for (const { name, path, change, text, target, build } of CREATIONS) {
    it(`withdraws ${name} on a delete, with no patch of its own`, async () => {
      await build();
      const [record] = store.listPatches();
      const output = await files.run({ action: 'delete', path });
      expect(output.text).to.include('no longer waits for review');
      // The record ends without a notice and keeps its change: no deletion waits for the user.
      expect(store.listPatches()).to.have.lengthOf(1);
      expect(record?.state).to.equal('dismissed');
      expect(record?.change).to.equal(change);
      // The file reads as absent again, and the same proposal opens a fresh record.
      expect(await errorOf(() => read.run({ action: 'read', path }))).to.include('does not read');
      await build();
      expect(store.listPatches()).to.have.lengthOf(2);
    });

    it(`moves ${name} to its destination, with no patch of its own`, async () => {
      await build();
      const [record] = store.listPatches();
      const output = await files.run({ action: 'move', path, destination: MOVED });
      expect(output.text).to.include('where the patch creates the file');
      expect(store.listPatches()).to.have.lengthOf(1);
      expect(record?.path).to.equal(join(root, MOVED));
      expect(record?.change).to.equal(change);
      expect(record?.target).to.equal(target());
      // The diff of the record names the new path. A creation holds its header alone.
      expect(record?.patch).to.include(`+++ ${MOVED}`);
      expect(record?.patch.includes('@@')).to.equal(change !== 'create');
      // The reads of the chat find the file at its new path alone, and the review creates it there.
      expect(await errorOf(() => read.run({ action: 'read', path }))).to.include('does not read');
      expect((await read.run({ action: 'read', path: MOVED })).text).to.equal(text);
      expect(await store.apply(record!.id)).to.equal('applied');
      expect(textOf(join(root, MOVED))).to.equal(text);
    });

    it(`answers a delete and a move of ${name} with patches of their own once the review created the file`, async () => {
      await build();
      const [record] = store.listPatches();
      await store.apply(record!.id);
      await read.run({ action: 'read', path });
      await files.run({ action: 'move', path, destination: 'moved.md' });
      const [moved] = store.listPatches();
      expect(moved?.id).to.not.equal(record?.id);
      expect(moved?.change).to.equal('move');
      expect(moved?.path).to.equal(join(root, path));
      await files.run({ action: 'delete', path: 'moved.md' });
      // The deletion of the moved file rolls its record, so the two actions leave one new record.
      expect(store.listPatches()[0]).to.deep.include({ id: moved?.id, change: 'delete' });
      expect(store.listPatches()).to.have.lengthOf(2);
    });
  }
});

/** Reads the message of the error one call throws, or null when it passes. */
async function errorOf(call: () => Promise<unknown>): Promise<string | null> {
  try {
    await call();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
