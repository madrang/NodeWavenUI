/**
 * Specs for the remote control server: the file routes of the phone page keep the workspace config
 * files and the links out of the workspace folder closed, fold a `..` into the folder, hide both
 * from the tree, cap the file size, and answer 404 for a missing file or a folder. The state
 * snapshot carries the jobs, the job routes reach the state providers, and the task update route
 * reads the edit through the guard of the contract.
 */

import { expect } from 'chai';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

describe('the remote control server', () => {
  let root: string;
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
    server = new RemoteServer(
      new WorkspaceSettingsStore(new MemoryBackend()),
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

  it('reads one text file by its relative path, and an empty file as empty text.', async () => {
    const response = await send('/api/files/read?path=src%2Fmain.ts');
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({ path: 'src/main.ts', text: 'export const answer = 42;\n' });
    const empty = await send('/api/files/read?path=empty.txt');
    expect(empty.status).to.equal(200);
    expect(await empty.json()).to.deep.equal({ path: 'empty.txt', text: '' });
  });

  it('answers a binary file without its bytes.', async () => {
    const response = await send('/api/files/read?path=image.bin');
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({ path: 'image.bin', binary: true });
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

  it('carries the jobs in the state snapshot.', async () => {
    const response = await send('/api/state');
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.include({ jobs: { jobs: [{ id: 'job-1', title: 'Cleanup' }] } });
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
});
