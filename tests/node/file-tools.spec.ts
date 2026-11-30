/**
 * Specs for the file tool permissions: every write proposes without a card, an outside read
 * asks one card, a deny rule refuses, an allow rule reads free, the workspace config files
 * refuse without a rule, a `..` or a symlink never carries a path out of the folder its name
 * starts with, the pending patch overlays the reads, and the read-first gate holds until the
 * chat reads the file.
 */

import { expect } from 'chai';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createFileTools, type FileToolDeps } from '../../dist/worker/file-tools.js';
import { PatchStore } from '../../dist/worker/patch-store.js';
import type { AgentTool } from '../../dist/worker/agent-tools.js';
import type { PathRule } from '../../dist/shared/permissions.js';

/** One recorded permission call of the fake gate. */
interface RecordedCheck {
  action: string;
  path: string;
}

describe('the file tool permissions', () => {
  let root: string;
  let outside: string;
  let checks: RecordedCheck[];
  let rules: readonly PathRule[];
  let store: PatchStore;
  let files: AgentTool;
  let write: AgentTool;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nvfiles-'));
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
    await files.run({ action: 'read', path: target });
    expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(target) }]);
  });

  it('refuses a write and a read under a deny rule', async () => {
    rules = [{ path: 'secrets', name: '', mode: 'deny' }];
    writeFileSync(join(root, 'secrets'), 'key');
    const writeError = await errorOf(() => write.run({ action: 'write', path: 'secrets', text: 'leak' }));
    const readError = await errorOf(() => files.run({ action: 'read', path: 'secrets' }));
    expect(writeError).to.include('denies every agent write');
    expect(readError).to.include('denies every agent access');
    expect(checks).to.deep.equal([]);
  });

  it('reads free under an allow rule', async () => {
    rules = [{ path: 'docs', name: '', mode: 'allow' }];
    writeFileSync(join(root, 'docs'), 'open data');
    const output = await files.run({ action: 'read', path: 'docs' });
    expect(output.text).to.equal('open data');
    expect(checks).to.deep.equal([]);
  });

  it('refuses the workspace config files without a rule', async () => {
    writeFileSync(join(root, '.nodewavenui-settings.json'), '{"remote-token":"secret"}');
    const readError = await errorOf(() => files.run({ action: 'read', path: '.nodewavenui-settings.json' }));
    const writeError = await errorOf(() => write.run({ action: 'write', path: '.nodewavenui-settings.json', text: '{}' }));
    expect(readError).to.include('holds workspace configuration');
    expect(writeError).to.include('holds workspace configuration');
    expect(checks).to.deep.equal([]);
  });

  it('refuses the remote certificate folder without a rule, and a rule opens it', async () => {
    mkdirSync(join(root, '.nodewavenui-remote'));
    writeFileSync(join(root, '.nodewavenui-remote', 'key.pem'), 'private');
    const refused = await errorOf(() => files.run({ action: 'read', path: '.nodewavenui-remote/key.pem' }));
    expect(refused).to.include('holds workspace configuration');
    rules = [{ path: '.nodewavenui-remote', name: 'Remote certificate', mode: 'allow' }];
    const output = await files.run({ action: 'read', path: '.nodewavenui-remote/key.pem' });
    expect(output.text).to.equal('private');
    expect(checks).to.deep.equal([]);
  });

  it('skips refused paths inside a grep scan', async () => {
    writeFileSync(join(root, 'note.md'), 'needle');
    writeFileSync(join(root, '.nodewavenui-settings.json'), '{"needle":"secret"}');
    const output = await files.run({ action: 'grep', path: root, pattern: 'needle' });
    expect(output.text).to.include('note.md');
    expect(output.text).to.not.include('.nodewavenui-settings.json');
  });

  it('asks one card for a read that climbs out of an allowed folder with ..', async () => {
    rules = [{ path: 'src', name: '', mode: 'allow' }];
    const target = join(outside, 'note.txt');
    writeFileSync(target, 'outside');
    // The path joins by hand: `join` would fold the `..` before the tool sees it.
    const climbing = `${root}/src/../../${relative(join(root, '..'), target)}`;
    const output = await files.run({ action: 'read', path: climbing });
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
    const error = await errorOf(() => files.run({ action: 'read', path: `${root}/src/sub/../secrets/key.txt` }));
    expect(error).to.include('denies every agent access');
    expect(checks).to.deep.equal([]);
  });

  it('refuses a config file that a .. reaches under an allowed folder', async () => {
    rules = [{ path: 'src', name: '', mode: 'allow' }];
    writeFileSync(join(root, '.nodewavenui-settings.json'), '{"remote-token":"secret"}');
    const readError = await errorOf(() => files.run({ action: 'read', path: `${root}/src/../.nodewavenui-settings.json` }));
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
    const output = await files.run({ action: 'read', path: 'link/note.txt' });
    expect(output.text).to.equal('through the link');
    expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(target) }]);
  });

  (process.platform === 'win32' ? it.skip : it)('skips a denied folder that a symlinked name reaches in a grep scan', async () => {
    rules = [{ path: 'secrets', name: '', mode: 'deny' }];
    mkdirSync(join(root, 'secrets'));
    writeFileSync(join(root, 'secrets', 'key.md'), 'needle');
    symlinkSync(join(root, 'secrets'), join(root, 'link'), 'dir');
    const output = await files.run({ action: 'grep', path: root, pattern: 'needle' });
    expect(output.text).to.equal('No match.');
  });

  (process.platform === 'win32' ? it.skip : it)('ends a grep scan on a symlink cycle, and reads each folder once', async () => {
    writeFileSync(join(root, 'note.md'), 'needle');
    // The link resolves back to the scanned folder, so a walk without a memory never ends.
    symlinkSync('.', join(root, 'loop'), 'dir');
    const scan = files.run({ action: 'grep', path: root, pattern: 'needle' });
    const output = await Promise.race([scan, new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000))]);
    expect(output, 'the scan did not end').to.not.equal(null);
    expect(output?.text).to.equal(`${realpathSync(join(root, 'note.md'))}:1:needle`);
  });

  it('reads free under a known path outside the workspace', async () => {
    const target = join(outside, 'note.txt');
    writeFileSync(target, 'outside');
    rules = [{ path: outside, name: 'Other project', mode: 'allow' }];
    const output = await files.run({ action: 'read', path: target });
    expect(output.text).to.equal('outside');
    expect(checks).to.deep.equal([]);
  });

  it('joins a relative path to the working folder of the chat, outside the workspace', async () => {
    const target = join(outside, 'note.txt');
    writeFileSync(target, 'outside');
    rules = [{ path: outside, name: 'Other project', mode: 'allow' }];
    const tools = createFileTools({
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
    });
    const output = await tools.find((tool) => tool.name === 'files')!.run({ action: 'read', path: 'note.txt' });
    expect(output.text).to.equal('outside');
    expect(checks).to.deep.equal([]);
  });

  it('reads a written file back with its pending patch applied', async () => {
    await write.run({ action: 'write', path: 'draft.md', text: 'one\ntwo\n' });
    const output = await files.run({ action: 'read', path: 'draft.md' });
    expect(output.text).to.equal('one\ntwo\n');
    expect(existsSync(join(root, 'draft.md'))).to.equal(false);
  });

  it('stacks a later write on the pending content', async () => {
    await write.run({ action: 'write', path: 'stack.md', text: 'alpha\n' });
    await write.run({ action: 'replace', path: 'stack.md', oldText: 'alpha', newText: 'beta' });
    const output = await files.run({ action: 'read', path: 'stack.md' });
    expect(output.text).to.equal('beta\n');
    const records = store.listPatches().filter((record) => record.path === join(root, 'stack.md'));
    expect(records).to.have.lengthOf(1);
  });

  it('greps and lists the pending files of the chat', async () => {
    await write.run({ action: 'write', path: 'needle.md', text: 'the needle sleeps\n' });
    const grep = await files.run({ action: 'grep', path: root, pattern: 'needle sleeps' });
    expect(grep.text).to.include('needle.md');
    const list = await files.run({ action: 'list', path: root });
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
    const read = await restoredTools.find((tool) => tool.name === 'files')!.run({ action: 'read', path: 'restore.md' });
    expect(read.text).to.equal('first\n');
    await restoredTools.find((tool) => tool.name === 'write')!.run({ action: 'replace', path: 'restore.md', oldText: 'first', newText: 'second' });
    const records = store.listPatches().filter((record) => record.path === join(root, 'restore.md'));
    expect(records).to.have.lengthOf(1);
    const again = await restoredTools.find((tool) => tool.name === 'files')!.run({ action: 'read', path: 'restore.md' });
    expect(again.text).to.equal('second\n');
  });

  it('holds the read-first gate until the chat reads the file', async () => {
    const path = join(root, 'existing.md');
    writeFileSync(path, 'current text');
    const gateError = await errorOf(() => write.run({ action: 'write', path, text: 'new text' }));
    expect(gateError).to.include('never read');
    await files.run({ action: 'read', path });
    await write.run({ action: 'write', path, text: 'new text' });
    expect(store.listPatches()).to.have.lengthOf(1);
  });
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
