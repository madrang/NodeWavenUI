/**
 * Specs for the read tool: the harness scheme serves the folder listing, the live known-paths
 * document, and the shipped documents; the file scheme shares the read gate of the path actions,
 * so a known path or the config guard decides before the gate, and outside the workspace only a
 * known path reads free; the storage scheme serves shared records; every other scheme reaches the
 * MCP resource surface. The tool runs in the worker core, so it reads the files and the harness
 * documents from disk. The path actions guard their parameters, read an exact line range, a
 * window of lines, and a folder listing under a glob, and they come by pages behind a cursor.
 */

import { expect } from 'chai';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadTool, type AgentToolDeps } from '../../dist/worker/agent-tools.js';
import { KNOWN_PATHS_URI, setHarnessDocLoader } from '../../dist/shared/harness-docs.js';
import { READ_PAGE_CHARS } from '../../dist/worker/read-cursor.js';
import type { PathRule } from '../../dist/shared/permissions.js';

/** The harness documents of the build, read from disk the way the worker core reads them. */
const docsRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'renderer');
setHarnessDocLoader(async (file) => readFileSync(join(docsRoot, file), 'utf-8'));

/** One recorded permission check of the stub gate. */
interface RecordedCheck {
  readonly action: string;
  readonly path: string;
  readonly preauthorized: boolean;
}

describe('the read tool', () => {
  let root: string;
  let checks: RecordedCheck[];
  let rules: readonly PathRule[];
  let mcpUris: string[];
  let tool: ReturnType<typeof createReadTool>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nvread-'));
    writeFileSync(join(root, 'note.md'), 'the note text');
    checks = [];
    rules = [];
    mcpUris = [];
    const deps = {
      gate: {
        check: async (
          _principal: string,
          action: string,
          target: { kind: string; path?: string },
          _detail: string,
          _source?: string | null,
          preauthorized?: boolean,
        ) => {
          checks.push({ action, path: target.path ?? target.kind, preauthorized: Boolean(preauthorized) });
        },
      },
      mcpClients: {
        readResource: async (uri: string) => {
          mcpUris.push(uri);
          return `resource of ${uri}`;
        },
      },
      workspacePath: root,
      workPath: root,
      storageShares: {
        readKey: async (storageId: string, key: string) => `value of ${storageId}/${key}`,
      },
      toolRules: () => [],
      source: 'chat:1',
      chatId: 1,
      patchStore: {
        propose: async () => {
          throw new Error('not used');
        },
        listPatches: () => [],
      },
      pathRules: () => rules,
    } as unknown as AgentToolDeps;
    tool = createReadTool(deps);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('needs a uri string', async () => {
    const error = await errorOf(() => tool.run({}));
    expect(error).to.include('uri');
  });

  it('serves the live known-paths document from the path rules', async () => {
    rules = [{ path: 'src', name: 'Source', mode: 'allow' }];
    const output = await tool.run({ uri: KNOWN_PATHS_URI });
    expect(output.text).to.include('**Source** — `src` — allow');
    expect(checks).to.deep.equal([]);
  });

  it('lists the harness root folder with documents and subfolders', async () => {
    const output = await tool.run({ uri: 'harness:///nodewavenui/' });
    expect(output.text).to.contain('# harness:///nodewavenui/');
    expect(output.text).to.contain('overview.md');
    expect(output.text).to.contain('known-paths.md');
    expect(checks).to.deep.equal([]);
  });

  it('serves a shipped harness document from disk', async () => {
    const output = await tool.run({ uri: 'harness:///nodewavenui/overview.md' });
    expect(output.text).to.contain('# NodeWavenUI agent overview');
    expect(checks).to.deep.equal([]);
  });

  it('refuses an unknown harness document and names the valid URIs', async () => {
    const error = await errorOf(() => tool.run({ uri: 'harness:///nodewavenui/nope.md' }));
    expect(error).to.include('No harness document matches');
    expect(error).to.include('overview.md');
  });

  it('reads a workspace file through the gate', async () => {
    const output = await tool.run({ uri: `file://${root}/note.md` });
    expect(output.text).to.equal('the note text');
    expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(join(root, 'note.md')), preauthorized: false }]);
  });

  it('passes the preauthorized flag under an allow rule on the read tool', async () => {
    const deps = {
      gate: {
        check: async (
          _principal: string,
          action: string,
          target: { path?: string },
          _detail: string,
          _source?: string | null,
          preauthorized?: boolean,
        ) => {
          checks.push({ action, path: target.path ?? '', preauthorized: Boolean(preauthorized) });
        },
      },
      mcpClients: { readResource: async (uri: string) => uri },
      workspacePath: root,
      storageShares: { readKey: async () => null },
      toolRules: () => [{ resource: 'tool', principal: 'agent', actions: ['read'], effect: 'allow', enabled: true }],
      source: 'chat:1',
      chatId: 1,
      patchStore: {},
      pathRules: () => [],
    } as unknown as AgentToolDeps;
    const allowed = createReadTool(deps);
    const output = await allowed.run({ uri: `file://${root}/note.md` });
    expect(output.text).to.equal('the note text');
    expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(join(root, 'note.md')), preauthorized: true }]);
  });

  it('refuses a config file and a denied path before the gate', async () => {
    writeFileSync(join(root, '.nodewavenui-settings.json'), '{"remote-token":"secret"}');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'note.md'), 'denied');
    rules = [{ path: 'src', name: '', mode: 'deny' }];
    const configError = await errorOf(() => tool.run({ uri: `file://${root}/.nodewavenui-settings.json` }));
    const denyError = await errorOf(() => tool.run({ uri: `file://${root}/src/note.md` }));
    expect(configError).to.include('holds workspace configuration');
    expect(denyError).to.include('denies every agent access');
    expect(checks).to.deep.equal([]);
  });

  it('asks one card for a file outside the workspace that no known path covers', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'nvreadout-'));
    try {
      writeFileSync(join(outside, 'note.md'), 'outside');
      const output = await tool.run({ uri: `file://${outside}/note.md` });
      expect(output.text).to.equal('outside');
      expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(join(outside, 'note.md')), preauthorized: false }]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reads a file outside the workspace free under a known path', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'nvreadout-'));
    try {
      writeFileSync(join(outside, 'note.md'), 'outside');
      rules = [{ path: outside, name: 'Other project', mode: 'allow' }];
      const output = await tool.run({ uri: `file://${outside}/note.md` });
      expect(output.text).to.equal('outside');
      expect(checks).to.deep.equal([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('keeps the allow rule of the read tool to the files of the workspace', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'nvreadout-'));
    try {
      writeFileSync(join(outside, 'note.md'), 'outside');
      const deps = {
        gate: {
          check: async (
            _principal: string,
            action: string,
            target: { path?: string },
            _detail: string,
            _source?: string | null,
            preauthorized?: boolean,
          ) => {
            checks.push({ action, path: target.path ?? '', preauthorized: Boolean(preauthorized) });
          },
        },
        mcpClients: { readResource: async (uri: string) => uri },
        workspacePath: root,
        storageShares: { readKey: async () => null },
        toolRules: () => [{ resource: 'tool', principal: 'agent', actions: ['read'], effect: 'allow', enabled: true }],
        source: 'chat:1',
        chatId: 1,
        patchStore: {},
        pathRules: () => [],
      } as unknown as AgentToolDeps;
      await createReadTool(deps).run({ uri: `file://${outside}/note.md` });
      expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(join(outside, 'note.md')), preauthorized: false }]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('resolves an encoded climb out of the workspace before the gate', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'nvreadout-'));
    try {
      writeFileSync(join(outside, 'note.md'), 'outside');
      // The URL parser keeps a dot segment that carries an encoded slash, so the climb reaches the tool.
      const output = await tool.run({ uri: `file://${root}/src/%2e%2e%2f%2e%2e%2f${basename(outside)}%2fnote.md` });
      expect(output.text).to.equal('outside');
      expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(join(outside, 'note.md')), preauthorized: false }]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('serves a storage record of a shared storage', async () => {
    const output = await tool.run({ uri: 'storage://json-file/theme' });
    expect(output.text).to.equal('value of json-file/theme');
    expect(checks).to.deep.equal([]);
  });

  it('refuses a malformed storage URI', async () => {
    const error = await errorOf(() => tool.run({ uri: 'storage://json-file' }));
    expect(error).to.include('storage://<storageId>/<key>');
  });

  it('sends every other scheme to the MCP resource surface', async () => {
    const output = await tool.run({ uri: 'obsidian://note' });
    expect(output.text).to.equal('resource of obsidian://note');
    expect(mcpUris).to.deep.equal(['obsidian://note']);
  });

  it('reads a file by its path through the gate, with no preauthorization', async () => {
    const output = await tool.run({ action: 'read', path: 'note.md' });
    expect(output.text).to.equal('the note text');
    // A path read asks its card on every read: the allow rule of the read tool lifts a URI read alone.
    expect(checks).to.deep.equal([{ action: 'read', path: realpathSync(join(root, 'note.md')), preauthorized: false }]);
  });

  it('refuses an action it does not serve, and names the ones it serves', async () => {
    const error = await errorOf(() => tool.run({ action: 'list', path: 'note.md' }));
    expect(error).to.include('Unknown action "list" for read');
    expect(error).to.include('Available: read, lines, window, folder, grep');
  });

  /** The parameters each path action needs, and what a call without them hears. */
  const REQUIRED: ReadonlyArray<{
    readonly action: string;
    readonly args: Record<string, unknown>;
    readonly required: readonly string[];
    readonly missing: string;
  }> = [
    { action: 'lines', args: { path: 'note.md' }, required: ['path', 'startLine', 'endLine'], missing: 'startLine, endLine' },
    { action: 'window', args: {}, required: ['path'], missing: 'path' },
    { action: 'folder', args: {}, required: ['path'], missing: 'path' },
    { action: 'grep', args: { path: 'note.md' }, required: ['path', 'pattern'], missing: 'pattern' },
  ];

  for (const { action, args, missing } of REQUIRED) {
    it(`names the parameters the ${action} action needs`, async () => {
      const error = await errorOf(() => tool.run({ action, ...args }));
      expect(error).to.equal(`Action "read.${action}" requires: ${missing}.`);
    });
  }

  it('names the two ways of a read in the error of a call that carries neither', async () => {
    const error = await errorOf(() => tool.run({ action: 'read' }));
    expect(error).to.equal('Action "read.read" requires one of: path, uri.');
  });

  it('advertises the parameters each action needs as a conditional of its schema', () => {
    const conditionals = tool.inputSchema['allOf'] as readonly {
      if: { properties: { action: { const: string } } };
      then: { required?: string[]; anyOf?: unknown };
    }[];
    const byAction = new Map(conditionals.map((entry) => [entry.if.properties.action.const, entry.then]));
    for (const { action, required } of REQUIRED) {
      expect(byAction.get(action)?.required, action).to.deep.equal([...required]);
    }
    // The read action takes a path or a URI.
    expect(byAction.get('read')?.anyOf).to.deep.equal([{ required: ['path'] }, { required: ['uri'] }]);
    // The read action declares no list of its own: its conditional names a path or a URI alone.
    expect(byAction.get('read')?.required).to.equal(undefined);
    expect(conditionals).to.have.lengthOf(REQUIRED.length + 1);
  });

  describe('the lines action', () => {
    beforeEach(() => {
      writeFileSync(join(root, 'note.md'), 'one\ntwo\nthree\n');
    });

    it('returns an exact range, each line with its number', async () => {
      const output = await tool.run({ action: 'lines', path: 'note.md', startLine: 2, endLine: 3 });
      expect(output.text).to.equal('2\ttwo\n3\tthree');
    });

    it('clamps an end past the last line', async () => {
      const output = await tool.run({ action: 'lines', path: 'note.md', startLine: 2, endLine: 99 });
      expect(output.text).to.equal('2\ttwo\n3\tthree');
    });

    it('refuses a start past the last line as a stale address', async () => {
      const error = await errorOf(() => tool.run({ action: 'lines', path: 'note.md', startLine: 9, endLine: 10 }));
      expect(error).to.include('stale');
    });

    it('refuses a range whose end sits before its start', async () => {
      const error = await errorOf(() => tool.run({ action: 'lines', path: 'note.md', startLine: 3, endLine: 2 }));
      expect(error).to.include('needs startLine and endLine');
    });

    it('refuses the path of a folder and names the action that serves it', async () => {
      const error = await errorOf(() => tool.run({ action: 'lines', path: root, startLine: 1, endLine: 1 }));
      expect(error).to.include('is a folder');
      expect(error).to.include('Use action folder for it');
    });
  });

  describe('the window action', () => {
    /** Forty lines, each naming its number. */
    const lines = Array.from({ length: 40 }, (_value, index) => `line ${index + 1}`).join('\n');

    /** One window call, the note it answers before its rows or null, and the first and the last
     * numbered row it returns. */
    const WINDOWS: ReadonlyArray<{
      readonly args: Record<string, unknown>;
      readonly note: string | null;
      readonly first: string;
      readonly last: string;
    }> = [
      { args: { lineNumber: 20 }, note: null, first: '10\tline 10', last: '30\tline 30' },
      { args: { lineNumber: 20, windowSize: 4 }, note: null, first: '18\tline 18', last: '22\tline 22' },
      // A line near the end clamps the span to the file.
      { args: { lineNumber: 39 }, note: null, first: '29\tline 29', last: '40\tline 40' },
      // A search text centers the window on its first match.
      { args: { searchText: 'line 33' }, note: null, first: '23\tline 23', last: '40\tline 40' },
      // A search text that sits nowhere, and no line, centers on the first line and names the miss.
      {
        args: { searchText: 'absent' },
        note: '(the searchText sits nowhere in the file, so the window starts at its first line.)',
        first: '1\tline 1',
        last: '11\tline 11',
      },
      // A line the call names wins over a search text, found or not.
      { args: { searchText: 'line 33', lineNumber: 5 }, note: null, first: '1\tline 1', last: '15\tline 15' },
      { args: { searchText: 'absent', lineNumber: 5 }, note: null, first: '1\tline 1', last: '15\tline 15' },
    ];

    beforeEach(() => {
      writeFileSync(join(root, 'note.md'), lines);
    });

    for (const { args, note, first, last } of WINDOWS) {
      it(`centers the window of ${JSON.stringify(args)}`, async () => {
        const output = await tool.run({ action: 'window', path: 'note.md', ...args });
        const rows = output.text.split('\n');
        // The note of a window that missed its search text comes before its rows.
        if (note) {
          expect(rows.shift()).to.equal(note);
        }
        expect(rows[0]).to.equal(first);
        expect(rows.at(-1)).to.equal(last);
      });
    }

    it('refuses a line past the last line as a stale address', async () => {
      const error = await errorOf(() => tool.run({ action: 'window', path: 'note.md', lineNumber: 41 }));
      expect(error).to.include('The lineNumber 41 sits past the end');
      expect(error).to.include('which holds 40 lines');
    });
  });

  describe('a file that holds no line', () => {
    /** The line actions, and the arguments each one needs. */
    const EMPTY: ReadonlyArray<{ readonly action: string; readonly args: Record<string, unknown> }> = [
      { action: 'lines', args: { startLine: 1, endLine: 5 } },
      { action: 'window', args: {} },
    ];

    beforeEach(() => {
      writeFileSync(join(root, 'empty.txt'), '');
    });

    for (const { action, args } of EMPTY) {
      it(`answers the ${action} action with that fact, and names no stale address`, async () => {
        const output = await tool.run({ action, path: 'empty.txt', ...args });
        expect(output.text).to.equal('(the file holds no line.)');
      });
    }
  });

  describe('the folder action', () => {
    beforeEach(() => {
      mkdirSync(join(root, 'sub'));
      writeFileSync(join(root, 'sub', 'inner.md'), 'inner');
    });

    /** One glob and the rows it lists over a folder that holds note.md and sub/inner.md. */
    const LISTINGS: ReadonlyArray<{ readonly pattern: string | null; readonly rows: readonly string[] }> = [
      // Without a glob the listing reads one level, with the folder mark.
      { pattern: null, rows: ['note.md', 'sub/'] },
      { pattern: '*.md', rows: ['note.md', 'sub/inner.md'] },
      { pattern: 'sub/*.md', rows: ['sub/inner.md'] },
      { pattern: '*.ts', rows: [] },
    ];

    for (const { pattern, rows } of LISTINGS) {
      it(`lists the folder with the glob ${JSON.stringify(pattern)}`, async () => {
        const output = await tool.run({ action: 'folder', path: root, ...(pattern ? { pattern } : {}) });
        expect(output.text.split('\n')).to.deep.equal(rows.length === 0 ? ['(no file matches)'] : [...rows]);
      });
    }
  });

  describe('the pages of a read', () => {
    /** A file of 6000 lines that holds more than one page. */
    let long: string;

    beforeEach(() => {
      long = Array.from({ length: 6000 }, (_value, index) => `${String(index).padStart(4, '0')} abcdefgh\n`).join('');
      writeFileSync(join(root, 'long.txt'), long);
    });

    /** The closing line of a page before the last. The cursor is its captured group. */
    const CLOSING = new RegExp(
      '\\n\\(the read stops here\\. Pass cursor "([^"]+)" with the same call to read the next page\\.\\)$',
    );

    /** Splits one page into its text and the cursor it ends with, or null at the last page. */
    function splitPage(text: string): { text: string; cursor: string | null } {
      const match = CLOSING.exec(text);
      return match ? { text: text.slice(0, match.index), cursor: match[1] ?? null } : { text, cursor: null };
    }

    it('reads a long file by pages, and the cursor of a page reads the next one', async () => {
      const first = splitPage((await tool.run({ action: 'read', path: 'long.txt' })).text);
      expect(first.cursor).to.be.a('string').and.to.not.equal('');
      expect(first.text.length).to.be.at.most(READ_PAGE_CHARS);
      const second = splitPage((await tool.run({ action: 'read', path: 'long.txt', cursor: first.cursor ?? '' })).text);
      expect(second.cursor).to.equal(null);
      expect(`${first.text}\n${second.text}`).to.equal(long);
    });

    it('reads a short file whole, with no cursor', async () => {
      expect(splitPage((await tool.run({ action: 'read', path: 'note.md' })).text)).to.deep.equal({
        text: 'the note text',
        cursor: null,
      });
    });

    it('refuses a cursor that belongs to another call', async () => {
      const { cursor } = splitPage((await tool.run({ action: 'read', path: 'long.txt' })).text);
      const otherPath = await errorOf(() => tool.run({ action: 'read', path: 'note.md', cursor: cursor ?? '' }));
      expect(otherPath).to.include('belongs to another call');
      const otherAction = await errorOf(() =>
        tool.run({ action: 'lines', path: 'long.txt', startLine: 1, endLine: 5, cursor: cursor ?? '' }),
      );
      expect(otherAction).to.include('belongs to another call');
    });

    it('refuses a cursor that is no cursor', async () => {
      const error = await errorOf(() => tool.run({ action: 'read', path: 'long.txt', cursor: 'not-a-cursor' }));
      expect(error).to.include('is not valid');
    });

    it('refuses a cursor whose row was changed', async () => {
      const { cursor } = splitPage((await tool.run({ action: 'read', path: 'long.txt' })).text);
      const [row, print] = (cursor ?? '').split('.');
      const edited = `${Number(row) + 1}.${print}`;
      const error = await errorOf(() => tool.run({ action: 'read', path: 'long.txt', cursor: edited }));
      expect(error).to.include('belongs to another call or is damaged');
    });

    /** The text of one line of the long file. */
    const lineOf = (index: number): string => `${String(index).padStart(4, '0')} abcdefgh`;

    /** One range action that pages over the long file, the rows its pages join to, and a call of
     * the same action on another range of the same file. */
    const RANGES: ReadonlyArray<{
      readonly name: string;
      readonly args: Record<string, unknown>;
      readonly rows: readonly string[];
      readonly other: Record<string, unknown>;
    }> = [
      {
        name: 'a line range',
        args: { action: 'lines', path: 'long.txt', startLine: 1, endLine: 6000 },
        rows: Array.from({ length: 6000 }, (_value, index) => `${index + 1}\t${lineOf(index)}`),
        other: { action: 'lines', path: 'long.txt', startLine: 3000, endLine: 6000 },
      },
      {
        // The window spans 500 lines on each side of its line: the rows 500 to 5500.
        name: 'a window',
        args: { action: 'window', path: 'long.txt', lineNumber: 3000, windowSize: 5000 },
        rows: Array.from({ length: 5001 }, (_value, index) => `${index + 500}\t${lineOf(index + 499)}`),
        other: { action: 'window', path: 'long.txt', lineNumber: 100, windowSize: 20 },
      },
    ];

    for (const { name, args, rows, other } of RANGES) {
      it(`reads ${name} by pages, and the cursor of a page reads the next one`, async () => {
        const pages: string[] = [];
        let cursor: string | null = null;
        // A loop with a floor, so a cursor that never ends fails the test instead of hanging it.
        for (let count = 0; count < 10; count += 1) {
          const page = splitPage((await tool.run({ ...args, ...(cursor ? { cursor } : {}) })).text);
          expect(page.text.length).to.be.at.most(READ_PAGE_CHARS);
          pages.push(page.text);
          if (!page.cursor) {
            break;
          }
          cursor = page.cursor;
        }
        expect(pages.length).to.be.above(1);
        expect(pages.join('\n')).to.equal(rows.join('\n'));
      });

      it(`refuses the cursor of ${name} on a call of another range of the same file`, async () => {
        const { cursor } = splitPage((await tool.run(args)).text);
        const otherRange = await errorOf(() => tool.run({ ...other, cursor: cursor ?? '' }));
        expect(otherRange).to.include('belongs to another call');
      });
    }
  });
});

/** Reads the message of one throwing call. */
async function errorOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return '(no error)';
}
