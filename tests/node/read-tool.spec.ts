/**
 * Specs for the read tool: the harness scheme serves the folder listing, the live known-paths
 * document, and the shipped documents; the file scheme shares the read gate of the files tool, so
 * a known path or the config guard decides before the gate, and outside the workspace only a
 * known path reads free; the storage scheme serves shared records; every other scheme reaches the
 * MCP resource surface. The tool runs in the worker core, so it reads the files and the harness
 * documents from disk.
 */

import { expect } from 'chai';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadTool, type AgentToolDeps } from '../../dist/worker/agent-tools.js';
import { KNOWN_PATHS_URI, setHarnessDocLoader } from '../../dist/shared/harness-docs.js';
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
          checks.push({ action, path: target.path ?? target.kind, preauthorized: preauthorized === true });
        },
      },
      mcpClients: {
        readResource: async (uri: string) => {
          mcpUris.push(uri);
          return `resource of ${uri}`;
        },
      },
      workspacePath: root,
      storageShares: {
        readKey: async (storageId: string, key: string) => `value of ${storageId}/${key}`,
      },
      toolRules: () => [],
      source: 'chat:1',
      chatId: 1,
      patchStore: { propose: async () => {
        throw new Error('not used');
      } },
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
          checks.push({ action, path: target.path ?? '', preauthorized: preauthorized === true });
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
            checks.push({ action, path: target.path ?? '', preauthorized: preauthorized === true });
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
