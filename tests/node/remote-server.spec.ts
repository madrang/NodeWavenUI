/**
 * Specs for the remote control server: the file routes of the phone page keep the workspace config
 * files and the links out of the workspace folder closed, fold a `..` into the folder, hide both
 * from the tree, cap the file size, and answer 404 for a missing file or a folder. A read carries
 * the digest of the bytes of the file, and a write that carries another digest answers 409. The
 * state snapshot carries the jobs, the job routes reach the state providers, and the task update
 * route reads the edit through the guard of the contract. A call of another shape, and a chat
 * create the core refuses, answer 400. The state snapshot carries the theme of
 * the workspace, the `themes/` route serves a user theme file over the built-in file of its name,
 * and a saved choice reaches the event stream as a `theme` event.
 */

import { expect } from 'chai';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RemoteServer, type RemoteStateProviders } from '../../dist/worker/remote-server.js';
import { WorkspaceSettingsStore } from '../../dist/storage/settings-store.js';
import type { StorageBackend } from '../../dist/storage/storage.js';
import {
  WORKSPACE_MARKER_FILE,
  WORKSPACE_REMOTE_FOLDER,
  WORKSPACE_SETTINGS_FILE,
} from '../../dist/shared/workspace.js';

/** One in-memory settings backend. */
class MemoryBackend implements StorageBackend {
  readonly id = 'memory';
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  async keys(): Promise<readonly string[]> {
    return [...this.values.keys()];
  }
}

/** The state providers of the test, with the record of the actions they received. */
interface RecordingProviders extends RemoteStateProviders {
  readonly calls: string[];
}

/** Builds the state providers of the test: the snapshots answer fixed values, and the actions record their calls. */
function recordingProviders(): RecordingProviders {
  const calls: string[] = [];
  const record = (call: string): void => {
    calls.push(call);
  };
  return {
    calls,
    workspaceName: () => 'Spec workspace',
    permission: () => ({ pending: [], rules: [] }),
    patches: () => ({ patches: [], tasks: [] }),
    tasks: () => ({ records: [] }),
    jobs: () => ({ jobs: [{ id: 'job-1', title: 'Cleanup' }] }),
    chatSessions: async () => [],
    createChat: () => {
      throw new Error('The spec creates no chat.');
    },
    chatPromptSources: async () => [],
    chatConnections: async () => ({ accounts: [], defaultProviderId: null, defaultModel: null }),
    resolvePermission: async (id, approve, remember, scope, comment) => {
      record(`permission ${String(id)} ${String(approve)} ${String(remember)} ${scope} ${comment ?? '-'}`);
    },
    applyPatch: async () => {
      throw new Error('The spec applies no patch.');
    },
    denyPatch: async () => {
      record('patch deny');
    },
    dismissPatch: async () => {
      record('patch dismiss');
    },
    acceptTask: async () => ({}),
    returnTask: async () => ({}),
    cancelTask: async () => ({}),
    answerTask: async () => '',
    retryTask: async () => ({}),
    createTask: async (input) => {
      record(`task create ${JSON.stringify(input)}`);
      if (input.workPath === '/nowhere') {
        throw new Error('The folder cannot be read.');
      }
      if (input.parentTaskId === 'missing-parent') {
        return null;
      }
      return { id: 'task-new', status: 'draft', ...input };
    },
    updateTask: async (id, input) => {
      record(`task update ${id} ${JSON.stringify(input)}`);
      // Two ids of the spec name the refusals of the core: a work folder it cannot read, and an unknown record.
      if (id === 'task-refused') {
        throw new Error('The folder cannot be read.');
      }
      return id === 'task-missing' ? null : { id, ...input };
    },
    setJobEnabled: async (id, enabled) => {
      record(`job enabled ${id} ${String(enabled)}`);
      return { id, enabled };
    },
    removeJob: async (id) => {
      record(`job remove ${id}`);
    },
    sendChat: () => {
      record('chat send');
    },
    sendChatNow: async () => {
      record('chat send now');
    },
    stopChat: (fileId) => {
      record(`chat stop ${fileId}`);
    },
    closeChat: () => {
      record('chat close');
    },
  };
}

/** Reads a free port of the host: one server listens on port zero, reads the port it took, and closes. */
async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => {
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve();
    });
  });
  return port;
}

/** Reads the frames of one event stream of the server in order. The reader of the answer waits for
 * the next frame of the named event, and a stream that ends first throws. */
function eventReader(response: Response): (name: string) => Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('The event stream carries no body.');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  return async (name: string) => {
    for (;;) {
      let boundary = buffer.indexOf('\n\n');
      while (boundary < 0) {
        const { done, value } = await reader.read();
        if (done) {
          throw new Error(`The event stream ended before the "${name}" event.`);
        }
        buffer += decoder.decode(value, { stream: true });
        boundary = buffer.indexOf('\n\n');
      }
      // A frame that lacks a line reads it as empty, so the check below turns it away.
      const [event = '', data = ''] = buffer.slice(0, boundary).split('\n');
      buffer = buffer.slice(boundary + 2);
      if (event === `event: ${name}`) {
        return JSON.parse(data.slice('data: '.length));
      }
    }
  };
}

describe('the remote control server', () => {
  let root: string;
  let settingsStore: WorkspaceSettingsStore;
  let server: RemoteServer;
  let origin: string;
  let token: string;
  let state: RecordingProviders;
  /** The folders outside the workspace that the links of the test point into. */
  const outsideRoots: string[] = [];

  /** Sends one request with the pairing token. */
  function send(path: string, init?: RequestInit): Promise<Response> {
    return fetch(`${origin}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, connection: 'close', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
    });
  }

  /** Reads the SHA-256 digest of file bytes as lowercase hex. */
  function digestOf(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
  }

  /** Reads one file and answers the digest of its bytes, the way the file tab of the phone page
   * reads before a save. */
  async function readDigest(query: string): Promise<string> {
    const answer = (await (await send(`/api/files/read?${query}`)).json()) as { digest?: string };
    if (!answer.digest) {
      throw new Error(`The read of "${query}" carries no digest.`);
    }
    return answer.digest;
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nvremote-'));
    // The files of the workspace: a source file in a folder, a readme, an empty file, a binary file,
    // the three config paths, and two links out of the folder.
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'main.ts'), 'export const answer = 42;\n');
    writeFileSync(join(root, 'readme.md'), '# Readme\n');
    writeFileSync(join(root, 'empty.txt'), '');
    writeFileSync(join(root, 'image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(root, WORKSPACE_MARKER_FILE), '{}\n');
    writeFileSync(join(root, WORKSPACE_SETTINGS_FILE), '{}\n');
    mkdirSync(join(root, WORKSPACE_REMOTE_FOLDER));
    writeFileSync(join(root, WORKSPACE_REMOTE_FOLDER, 'key.pem'), 'private key\n');
    const outside = mkdtempSync(join(tmpdir(), 'nvremote-outside-'));
    outsideRoots.push(outside);
    writeFileSync(join(outside, 'secret.txt'), 'the secret of the sibling folder\n');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
    symlinkSync(outside, join(root, 'link-folder'));
    state = recordingProviders();
    settingsStore = new WorkspaceSettingsStore(new MemoryBackend());
    server = new RemoteServer(
      settingsStore,
      root,
      root,
      state,
      async () => {
        throw new Error('The spec serves plain HTTP.');
      },
      async () => '',
    );
    origin = (await server.start({ enabled: true, port: await freePort(), bind: '127.0.0.1', allowPlainHttp: true })) ?? '';
    token = server.readToken();
  });

  afterEach(() => {
    server.stop();
    rmSync(root, { recursive: true, force: true });
    for (const outside of outsideRoots.splice(0)) {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('lists the root of the workspace with the folders first, and keeps the config files and the links out.', async () => {
    const response = await send('/api/files/list');
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({
      entries: [
        { name: 'src', directory: true },
        { name: 'empty.txt', directory: false },
        { name: 'image.bin', directory: false },
        { name: 'readme.md', directory: false },
      ],
    });
  });

  it('lists one folder of the workspace by its relative path.', async () => {
    const response = await send('/api/files/list?path=src');
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({ entries: [{ name: 'main.ts', directory: false }] });
  });

  it('answers a null listing for a folder inside the workspace that cannot be read, and 403 for a refused one.', async () => {
    const missing = await send('/api/files/list?path=missing-folder');
    expect(missing.status).to.equal(200);
    expect(await missing.json()).to.deep.equal({ entries: null });
    const refused = await send(`/api/files/list?path=${WORKSPACE_REMOTE_FOLDER}`);
    expect(refused.status).to.equal(403);
    const link = await send('/api/files/list?path=link-folder');
    expect(link.status).to.equal(403);
  });

  it('folds a `..` into the workspace folder, so no segment climbs out.', async () => {
    const folded = await send('/api/files/list?path=src/../src');
    expect(folded.status).to.equal(200);
    expect(await folded.json()).to.deep.equal({ entries: [{ name: 'main.ts', directory: false }] });
    // The sibling folder of the test sits outside the workspace. Its name under a `..` resolves
    // under the workspace root, where nothing sits.
    const outsideName = outsideRoots[0]?.split('/').at(-1) ?? '';
    const climbed = await send(`/api/files/read?path=../${outsideName}/secret.txt`);
    expect(climbed.status).to.equal(404);
    expect(await climbed.text()).to.not.include('sibling folder');
  });

  it('refuses the three config paths of the workspace on every spelling.', async () => {
    for (const path of [WORKSPACE_MARKER_FILE, WORKSPACE_SETTINGS_FILE, `${WORKSPACE_REMOTE_FOLDER}/key.pem`, `src/../${WORKSPACE_SETTINGS_FILE}`]) {
      const response = await send(`/api/files/read?path=${encodeURIComponent(path)}`);
      expect(response.status, path).to.equal(403);
    }
  });

  it('refuses a link that leads out of the workspace folder.', async () => {
    const response = await send('/api/files/read?path=link.txt');
    expect(response.status).to.equal(403);
    expect(await response.text()).to.not.include('sibling folder');
  });

  it('answers 404 for a missing file and for a folder.', async () => {
    expect((await send('/api/files/read?path=nope.txt')).status).to.equal(404);
    expect((await send('/api/files/read?path=src')).status).to.equal(404);
  });

  it('reads one text file by its relative path with the digest of its bytes, and an empty file as empty text.', async () => {
    const response = await send('/api/files/read?path=src%2Fmain.ts');
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({
      path: 'src/main.ts',
      text: 'export const answer = 42;\n',
      digest: digestOf(Buffer.from('export const answer = 42;\n')),
    });
    const empty = await send('/api/files/read?path=empty.txt');
    expect(empty.status).to.equal(200);
    expect(await empty.json()).to.deep.equal({ path: 'empty.txt', text: '', digest: digestOf(new Uint8Array()) });
  });

  it('answers a binary file without its bytes.', async () => {
    const response = await send('/api/files/read?path=image.bin');
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({ path: 'image.bin', binary: true });
  });

  it('answers a file outside UTF-8 as binary without its bytes, and keeps a byte order mark in the text.', async () => {
    // The last word of the file is Latin-1: 0xe9 stands for one accented letter, which is no UTF-8.
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    writeFileSync(join(root, 'latin.txt'), latin);
    const response = await send('/api/files/read?path=latin.txt');
    expect(response.status).to.equal(200);
    // A text answer would carry replacement characters, and a save of that text would cover the file with them.
    expect(await response.json()).to.deep.equal({ path: 'latin.txt', binary: true });
    const bom = Buffer.from([0xef, 0xbb, 0xbf, 0x74, 0x65, 0x78, 0x74]);
    writeFileSync(join(root, 'bom.txt'), bom);
    const withBom = await send('/api/files/read?path=bom.txt');
    expect(await withBom.json()).to.deep.equal({ path: 'bom.txt', text: '\uFEFFtext', digest: digestOf(bom) });
  });

  it('refuses a file over the byte cap.', async () => {
    writeFileSync(join(root, 'large.txt'), 'a'.repeat(1_000_001));
    const response = await send('/api/files/read?path=large.txt');
    expect(response.status).to.equal(413);
  });

  it('needs a credential on the file routes.', async () => {
    const response = await fetch(`${origin}/api/files/list`);
    expect(response.status).to.equal(401);
  });

  it('lists Workspace first followed by configured known paths, and serves files under them.', async () => {
    const outside = outsideRoots[0]!;
    await settingsStore.savePathRules([
      { path: '.', name: 'Root', mode: 'allow' },
      { path: outside, name: 'External', mode: 'allow' },
      { path: 'src', name: '', mode: 'ask-write' },
    ]);
    const rootsResponse = await send('/api/files/roots');
    expect(rootsResponse.status).to.equal(200);
    // Every root carries the access mode of the agent on it: the rule of the root, or the ask of a path without a rule.
    // The id of a known path is `known:` with the path of its rule.
    // Every root carries its path and the name of its rule as they are stored, for the work folder field of a task.
    expect(await rootsResponse.json()).to.deep.equal({
      roots: [
        {
          id: 'workspace',
          name: 'Workspace',
          directory: true,
          mode: 'allow',
          path: realpathSync(root),
          ruleName: '',
        },
        {
          id: `known:${outside}`,
          name: 'External',
          directory: true,
          mode: 'allow',
          path: outside,
          ruleName: 'External',
        },
        { id: 'known:src', name: 'src', directory: true, mode: 'ask-write', path: 'src', ruleName: '' },
      ],
    });
    const external = `root=${encodeURIComponent(`known:${outside}`)}`;
    const listExternal = await send(`/api/files/list?${external}`);
    expect(listExternal.status).to.equal(200);
    expect(await listExternal.json()).to.deep.equal({
      entries: [{ name: 'secret.txt', directory: false }],
    });
    const readExternal = await send(`/api/files/read?${external}&path=secret.txt`);
    expect(readExternal.status).to.equal(200);
    expect(await readExternal.json()).to.deep.equal({
      path: 'secret.txt',
      text: 'the secret of the sibling folder\n',
      digest: digestOf(Buffer.from('the secret of the sibling folder\n')),
    });
    const unknownRoot = await send('/api/files/list?root=known%3A99');
    expect(unknownRoot.status).to.equal(403);
  });

  it('keeps the id of a known path through a reorder of the rules, and refuses the id of a rule that left the list.', async () => {
    const outside = outsideRoots[0]!;
    const external = `root=${encodeURIComponent(`known:${outside}`)}`;
    await settingsStore.savePathRules([
      { path: outside, name: 'External', mode: 'allow' },
      { path: 'src', name: '', mode: 'allow' },
    ]);
    await settingsStore.savePathRules([
      { path: 'src', name: '', mode: 'allow' },
      { path: outside, name: 'Renamed', mode: 'deny' },
    ]);
    // A reorder and a new name change nothing for the id: the folder of the rule answers under it.
    const reordered = await send(`/api/files/list?${external}`);
    expect(reordered.status).to.equal(200);
    expect((await (await send('/api/files/roots')).json()).roots).to.deep.include({
      id: `known:${outside}`,
      name: 'Renamed',
      directory: true,
      mode: 'deny',
      path: outside,
      ruleName: 'Renamed',
    });
    await settingsStore.savePathRules([{ path: 'src', name: '', mode: 'allow' }]);
    // A tab that names a removed rule reaches no other folder: its id resolves to nothing.
    expect((await send(`/api/files/list?${external}`)).status).to.equal(403);
    expect((await send(`/api/files/read?${external}&path=secret.txt`)).status).to.equal(403);
    const writeRemoved = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ root: `known:${outside}`, path: 'secret.txt', text: 'nope', digest: 'any' }),
    });
    expect(writeRemoved.status).to.equal(403);
  });

  it('skips a rule that spells the workspace root through a link, the way the roots compare by their real paths.', async () => {
    const outside = outsideRoots[0]!;
    const link = join(outside, 'workspace-link');
    symlinkSync(root, link);
    await settingsStore.savePathRules([
      { path: link, name: 'Linked', mode: 'allow' },
      { path: outside, name: 'External', mode: 'allow' },
    ]);
    const roots = (await (await send('/api/files/roots')).json()).roots as { id: string }[];
    expect(roots.map((entry) => entry.id)).to.deep.equal(['workspace', `known:${outside}`]);
  });

  it('names the access mode of a root without a rule as ask.', async () => {
    await settingsStore.savePathRules([{ path: 'src', name: '', mode: 'deny' }]);
    const roots = (await (await send('/api/files/roots')).json()).roots as { mode: string }[];
    // The workspace root holds no root rule, so it asks. The folder rule denies its own root.
    expect(roots.map((entry) => entry.mode)).to.deep.equal(['ask', 'deny']);
  });

  it('serves the icon module, its sheet, the pick list, and the rail cards of the renderer build to the page, and no other file of that build.', async () => {
    // The app root of the spec holds no build, so the assets of the test are stubs.
    const renderer = join(root, 'dist', 'renderer');
    mkdirSync(join(renderer, 'remote'), { recursive: true });
    // The pick list of the work folder fields and the cards of the rail panels join the page from
    // their own folders of the build.
    mkdirSync(join(renderer, 'pick-list'), { recursive: true });
    mkdirSync(join(renderer, 'rail-cards'), { recursive: true });
    for (const file of [
      'icons.js',
      'icons.css',
      'main.html',
      'pick-list/pick-list.js',
      'pick-list/styles.css',
      'rail-cards/card.js',
      'rail-cards/styles.css',
    ]) {
      writeFileSync(join(renderer, file), 'stub');
    }
    for (const [file, type] of [
      ['icons.js', 'text/javascript'],
      ['icons.css', 'text/css'],
      ['pick-list/pick-list.js', 'text/javascript'],
      ['pick-list/styles.css', 'text/css'],
      ['rail-cards/card.js', 'text/javascript'],
      ['rail-cards/styles.css', 'text/css'],
    ]) {
      const response = await fetch(`${origin}/${file}`);
      expect(response.status, file).to.equal(200);
      expect(response.headers.get('content-type'), file).to.include(type);
    }
    // The workspace page never serves to the phone.
    expect((await fetch(`${origin}/main.html`)).status).to.equal(404);
  });

  it('writes a file that kept its digest under the workspace or a known path, and refuses a stale digest, config paths, links, missing files, and a large text.', async () => {
    const outside = outsideRoots[0]!;
    await settingsStore.savePathRules([{ path: outside, name: 'External', mode: 'allow' }]);
    const external = `root=${encodeURIComponent(`known:${outside}`)}`;
    const updated = Buffer.from('# Updated\n');
    // The write carries the digest of the bytes on disk, the way the file tab of the phone page does.
    const writeWorkspace = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ path: 'readme.md', text: '# Updated\n', digest: await readDigest('path=readme.md') }),
    });
    expect(writeWorkspace.status).to.equal(200);
    // The answer names the bytes the save wrote, so a second save passes its own check.
    expect(await writeWorkspace.json()).to.deep.equal({ ok: true, digest: digestOf(updated) });
    expect(await (await send('/api/files/read?path=readme.md')).json()).to.deep.equal({
      path: 'readme.md',
      text: '# Updated\n',
      digest: digestOf(updated),
    });
    const secret = Buffer.from('updated secret\n');
    const writeKnown = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({
        root: `known:${outside}`,
        path: 'secret.txt',
        text: 'updated secret\n',
        digest: await readDigest(`${external}&path=secret.txt`),
      }),
    });
    expect(writeKnown.status).to.equal(200);
    expect(await (await send(`/api/files/read?${external}&path=secret.txt`)).json()).to.deep.equal({
      path: 'secret.txt',
      text: 'updated secret\n',
      digest: digestOf(secret),
    });
    // A file that changed since the client read it refuses the write, and keeps its newer text.
    const stale = await readDigest('path=src%2Fmain.ts');
    writeFileSync(join(root, 'src', 'main.ts'), 'export const answer = 43;\n');
    const refuseStale = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ path: 'src/main.ts', text: 'export const answer = 0;\n', digest: stale }),
    });
    expect(refuseStale.status).to.equal(409);
    expect(readFileSync(join(root, 'src', 'main.ts'), 'utf-8')).to.equal('export const answer = 43;\n');
    const refuseNoDigest = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ path: 'readme.md', text: '# No digest\n' }),
    });
    expect(refuseNoDigest.status).to.equal(400);
    expect(readFileSync(join(root, 'readme.md'), 'utf-8')).to.equal('# Updated\n');
    // The digest check comes before these refusals, so each call carries a digest of any text.
    const refuseConfig = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ path: WORKSPACE_SETTINGS_FILE, text: '{}', digest: 'none' }),
    });
    expect(refuseConfig.status).to.equal(403);
    const refuseLink = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ path: 'link.txt', text: 'nope', digest: 'none' }),
    });
    expect(refuseLink.status).to.equal(403);
    const refuseMissing = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ path: 'new-file.txt', text: 'nope', digest: 'none' }),
    });
    expect(refuseMissing.status).to.equal(404);
    const refuseBadBody = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ path: 'readme.md' }),
    });
    expect(refuseBadBody.status).to.equal(400);
    // The body of a write holds the whole text, so a text over the cap reaches the route, and the
    // route names the cause.
    const refuseLarge = await send('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ path: 'readme.md', text: 'a'.repeat(1_000_001), digest: 'none' }),
    });
    expect(refuseLarge.status).to.equal(413);
    expect(await refuseLarge.text()).to.equal('The file is too large to save.');
  });

  it('carries the jobs in the state snapshot.', async () => {
    const response = await send('/api/state');
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.include({ jobs: { jobs: [{ id: 'job-1', title: 'Cleanup' }] } });
  });

  it('names the theme of the workspace in the state snapshot, and serves the theme files on the themes route.', async () => {
    // The app root of the spec holds no build, so the themes of the test are stubs in the two folders.
    const builtIn = join(root, 'dist', 'renderer', 'themes');
    const user = join(root, 'themes');
    mkdirSync(builtIn, { recursive: true });
    mkdirSync(user);
    writeFileSync(join(builtIn, 'light-gray.css'), 'built-in light-gray');
    writeFileSync(join(builtIn, 'dark-gray.css'), 'built-in dark-gray');
    // A file of the user folder replaces the built-in file of its name, the way the registry of the
    // pages resolves the two folders.
    writeFileSync(join(user, 'dark-gray.css'), 'user dark-gray');
    writeFileSync(join(user, 'sunset.css'), 'user sunset');
    // No stored choice names the default theme.
    expect((await (await send('/api/state')).json()).theme).to.equal('dark-gray');
    for (const [id, text] of [
      ['light-gray', 'built-in light-gray'],
      ['sunset', 'user sunset'],
      ['dark-gray', 'user dark-gray'],
    ] as const) {
      await settingsStore.saveThemePreference(id);
      expect((await (await send('/api/state')).json()).theme, id).to.equal(id);
      const sheet = await fetch(`${origin}/themes/${id}.css`);
      expect(sheet.status, id).to.equal(200);
      expect(sheet.headers.get('content-type'), id).to.include('text/css');
      expect(await sheet.text(), id).to.equal(text);
    }
    // A stored id whose file sits in neither folder, or one that carries a separator, names the default.
    for (const id of ['no-such-theme', '../src/main']) {
      await settingsStore.saveThemePreference(id);
      expect((await (await send('/api/state')).json()).theme, id).to.equal('dark-gray');
    }
  });

  it('names the theme in the first frame of the event stream, and pushes a saved choice as a theme event.', async () => {
    const builtIn = join(root, 'dist', 'renderer', 'themes');
    mkdirSync(builtIn, { recursive: true });
    writeFileSync(join(builtIn, 'light-gray.css'), 'built-in light-gray');
    const controller = new AbortController();
    try {
      const response = await fetch(`${origin}/api/events`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
      expect(response.status).to.equal(200);
      const next = eventReader(response);
      expect(await next('state')).to.deep.include({ theme: 'dark-gray' });
      // The core pushes the theme when a surface saves the theme record.
      await settingsStore.saveThemePreference('light-gray');
      server.broadcastTheme();
      expect(await next('theme')).to.deep.equal({ theme: 'light-gray' });
    } finally {
      controller.abort();
    }
  });

  it('hands the job routes to the state providers.', async () => {
    const enabled = await send('/api/job/enabled', { method: 'POST', body: JSON.stringify({ id: 'job-1', enabled: false }) });
    expect(enabled.status).to.equal(200);
    expect(await enabled.json()).to.deep.equal({ job: { id: 'job-1', enabled: false } });
    const removed = await send('/api/job/remove', { method: 'POST', body: JSON.stringify({ id: 'job-1' }) });
    expect(removed.status).to.equal(200);
    expect(state.calls).to.deep.equal(['job enabled job-1 false', 'job remove job-1']);
  });

  it('creates one task record through the guard of the contract and returns it.', async () => {
    const response = await send('/api/task/create', {
      method: 'POST',
      body: JSON.stringify({
        input: {
          title: 'Write tests',
          description: 'Cover remote task creation.',
          goal: 'npm test passes',
          origin: 'user',
          blockedBy: [],
          priority: 99,
          maxAsks: 0,
          goals: ['Add route spec'],
          category: 'remote',
          extra: true,
        },
      }),
    });
    expect(response.status).to.equal(200);
    const body = (await response.json()) as { task: Record<string, unknown> };
    expect(body.task.id).to.equal('task-new');
    expect(body.task.title).to.equal('Write tests');
    expect(body.task.priority).to.equal(10);
    expect(body.task.maxAsks).to.equal(0);
    expect(body.task.extra).to.equal(undefined);
    expect(state.calls).to.have.lengthOf(1);
  });

  it('refuses a task create with missing input, blank title, unknown parent, or refused work folder.', async () => {
    const missing = await send('/api/task/create', { method: 'POST', body: JSON.stringify({}) });
    expect(missing.status).to.equal(400);
    const blank = await send('/api/task/create', {
      method: 'POST',
      body: JSON.stringify({ input: { title: '   ', description: '', goal: '', origin: 'user', blockedBy: [] } }),
    });
    expect(blank.status).to.equal(400);
    const unknownParent = await send('/api/task/create', {
      method: 'POST',
      body: JSON.stringify({
        input: { title: 'Child', description: '', goal: '', origin: 'user', parentTaskId: 'missing-parent', blockedBy: [] },
      }),
    });
    expect(unknownParent.status).to.equal(400);
    const refused = await send('/api/task/create', {
      method: 'POST',
      body: JSON.stringify({
        input: { title: 'Outside', description: '', goal: '', origin: 'user', blockedBy: [], workPath: '/nowhere' },
      }),
    });
    expect(refused.status).to.equal(400);
    expect(await refused.text()).to.equal('The folder cannot be read.');
  });

  it('hands the edit of a task to the state providers, read through the guard of the contract.', async () => {
    const response = await send('/api/task/update', {
      method: 'POST',
      body: JSON.stringify({ id: 'task-1', input: { title: 'Renamed', priority: 99, maxAsks: 0, status: 'done', extra: true } }),
    });
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({
      task: { id: 'task-1', title: 'Renamed', status: 'done', priority: 10, maxAsks: 0 },
    });
    // The priority caps at the maximum of the contract, and a field the contract does not know drops out.
    expect(state.calls).to.deep.equal(['task update task-1 {"title":"Renamed","status":"done","priority":10,"maxAsks":0}']);
  });

  it('refuses the edit of a task that names no input, before the provider runs.', async () => {
    const response = await send('/api/task/update', { method: 'POST', body: JSON.stringify({ id: 'task-1' }) });
    expect(response.status).to.equal(400);
    expect(state.calls).to.deep.equal([]);
  });

  it('answers 400 with the reason of a refusal of the core, and 404 for an unknown record.', async () => {
    const refused = await send('/api/task/update', {
      method: 'POST',
      body: JSON.stringify({ id: 'task-refused', input: { workPath: '/nowhere' } }),
    });
    expect(refused.status).to.equal(400);
    expect(await refused.text()).to.equal('The folder cannot be read.');
    const missing = await send('/api/task/update', { method: 'POST', body: JSON.stringify({ id: 'task-missing', input: { title: 'Renamed' } }) });
    expect(missing.status).to.equal(404);
  });

  it('carries the scope of a remembered choice of one permission answer to the gate, and refuses a half answer.', async () => {
    const response = await send('/api/permission/resolve', {
      method: 'POST',
      body: JSON.stringify({ id: 7, approve: true, remember: true, scope: 'chat' }),
    });
    expect(response.status).to.equal(200);
    expect(state.calls).to.deep.equal(['permission 7 true true chat -']);
    const half = await send('/api/permission/resolve', { method: 'POST', body: JSON.stringify({ id: 7, approve: true }) });
    expect(half.status).to.equal(400);
  });

  it('carries the explanation of a denial to the gate as trimmed text, and refuses one of another shape.', async () => {
    const response = await send('/api/permission/resolve', {
      method: 'POST',
      body: JSON.stringify({ id: 8, approve: false, remember: false, comment: '  Not in this folder.  ' }),
    });
    expect(response.status).to.equal(200);
    expect(state.calls).to.deep.equal(['permission 8 false false workspace Not in this folder.']);
    const shaped = await send('/api/permission/resolve', {
      method: 'POST',
      body: JSON.stringify({ id: 8, approve: false, remember: false, comment: { text: 'no' } }),
    });
    expect(shaped.status).to.equal(400);
    expect(state.calls).to.have.lengthOf(1);
  });

  it('hands the stop of a chat turn to the state providers.', async () => {
    const response = await send('/api/chat/stop', { method: 'POST', body: JSON.stringify({ fileId: 'chat-file-1' }) });
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({ ok: true });
    expect(state.calls).to.deep.equal(['chat stop chat-file-1']);
  });

  it('refuses a job enabled call without a boolean or without an id, before the provider runs.', async () => {
    const enabled = await send('/api/job/enabled', { method: 'POST', body: JSON.stringify({ id: 'job-1', enabled: 'yes' }) });
    expect(enabled.status).to.equal(400);
    const missing = await send('/api/job/enabled', { method: 'POST', body: JSON.stringify({ enabled: true }) });
    expect(missing.status).to.equal(400);
    expect(state.calls).to.deep.equal([]);
  });

  it('refuses a job remove call without an id, before the provider runs.', async () => {
    const response = await send('/api/job/remove', { method: 'POST', body: JSON.stringify({}) });
    expect(response.status).to.equal(400);
    expect(state.calls).to.deep.equal([]);
  });

  it('refuses a stop call without a session file id, before the provider runs.', async () => {
    const response = await send('/api/chat/stop', { method: 'POST', body: JSON.stringify({}) });
    expect(response.status).to.equal(400);
    expect(state.calls).to.deep.equal([]);
  });

  it('answers 400 with the reason of a chat create the core refuses, so the refusal never reads like a server failure.', async () => {
    state.createChat = () => {
      throw new Error('The task task-done is missing or is no draft, so no chat can wait for it.');
    };
    const response = await send('/api/chat/create', { method: 'POST', body: JSON.stringify({ taskId: 'task-done' }) });
    expect(response.status).to.equal(400);
    expect(await response.text()).to.equal('The task task-done is missing or is no draft, so no chat can wait for it.');
  });

  it('answers 400 to a call of another shape, before the provider runs.', async () => {
    const shaped: readonly (readonly [string, string])[] = [
      ['/api/patch/apply', '{}'],
      ['/api/patch/deny', JSON.stringify({ id: 'patch-1' })],
      ['/api/patch/dismiss', '{}'],
      ['/api/task/accept', JSON.stringify({ id: 7 })],
      ['/api/task/return', '{}'],
      ['/api/task/cancel', '{}'],
      ['/api/task/answer', JSON.stringify({ id: 'task-1' })],
      ['/api/task/retry', JSON.stringify({ id: 'task-1', mode: 'later' })],
      ['/api/chat/send', '{}'],
      ['/api/chat/send-now', JSON.stringify({ fileId: 'chat-file-1' })],
      ['/api/chat/close', '{}'],
    ];
    for (const [path, body] of shaped) {
      const response = await send(path, { method: 'POST', body });
      expect(response.status, `${path} ${body}`).to.equal(400);
    }
    expect(state.calls).to.deep.equal([]);
  });
});
