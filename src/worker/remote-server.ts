/**
 * The remote control server of the worker core: the phone page and its API. Every data request
 * needs a credential, either the pairing token or a session that a password login minted, and
 * the login slows down and locks out repeated wrong answers. The server answers HTTPS with a
 * self-signed certificate by default, and a setting allows bare HTTP. The pairing QR carries the
 * address and the token in the URL fragment, so no credential ever lands in a request line.
 */

import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import { createReadStream } from 'node:fs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join, normalize, resolve, sep } from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { RemoteServerConfig, WorkspaceSettingsStore } from '../storage/settings-store.js';
import { isAbsolutePath, isWorkspaceConfigPath, WORKSPACE_REMOTE_FOLDER, workspacePathSegments } from '../shared/workspace.js';
import {
  readPermissionResolvePayload,
  readTaskCreatePayload,
  readTaskUpdatePayload,
  type CoreChatPicks,
  type CoreConnectionMenu,
  type CoreSystemPrompt,
  type CoreSystemPromptSourceInfo,
  type CoreTaskCreateInput,
  type CoreTaskUpdateInput,
  type PermissionRememberScope,
} from '../shared/core-api.js';
import { BodyLimitError, readRequestBody } from '../shared/http-body.js';
import { pathAccessMode, type PathRule, type PathRuleMode } from '../shared/permissions.js';
import { BUILT_IN_THEMES_FOLDER, DEFAULT_THEME_ID, isThemeId, USER_THEMES_FOLDER } from '../shared/themes.js';
import { readSystemPromptIds } from '../shared/system-prompts.js';
import { log } from './logger.js';
import {
  decodeTextFile,
  fileDigest,
  listDirectoryNames,
  readDataFile,
  realPath,
  statPath,
  writeTextFile,
} from './node-file-system.js';

/** Generates the self-signed certificate of the remote server. */
type CertificateGenerator = (addresses: readonly string[]) => Promise<{ cert: string; key: string }>;

/** The refusal of one call of the page: the status line the page reads. A call of another shape,
 * or one the core refuses, answers with its own status, so it never reads like a server failure. */
class RemoteRefusal extends Error {
  constructor(readonly status: number, readonly text: string) {
    super(text);
  }
}

/** Builds the pairing QR code image of one address. */
type QrBuilder = (text: string) => Promise<string>;

/** One chat session in the shape the phone page reads. The id is the session file id, the id of
 * every chat route. The runtime id and the revision are the ones the `chat` events of the stream
 * name, so the page applies the changes the engine pushes. */
export interface RemoteChatSession {
  readonly id: string;
  readonly chatId: number;
  readonly revision: number;
  /** The count of the streamed pieces of the chat, the number the next piece of the stream takes. */
  readonly deltaSeq: number;
  /** True while an agent turn of the chat runs. */
  readonly running: boolean;
  readonly title: string;
  readonly createdAt: string;
  readonly entries: readonly unknown[];
  /** The system prompt the chat bound on its first send, when it sent one. */
  readonly systemPrompt?: CoreSystemPrompt;
  /** The draft task the chat waits for. Its first send dispatches the task into the chat. */
  readonly waitingTaskId?: string;
  /** The provider account and the model the chat bound on its first send, when it sent one. */
  readonly boundProviderId?: string;
  readonly boundModel?: string;
  /** The context tokens of the last request, when the provider reported usage. */
  readonly contextTokens?: number;
  /** The output tokens of the whole chat, summed over the requests the provider reported. */
  readonly outputTokens?: number;
}

/** The state the server serves: the same snapshots every surface sees. */
export interface RemoteStateProviders {
  /** The display name of the workspace. Empty keeps the app name on the page. */
  workspaceName(): string;
  permission(): { pending: readonly unknown[]; rules: readonly unknown[] };
  patches(): { patches: readonly unknown[]; tasks: readonly unknown[] };
  tasks(): { records: readonly unknown[] };
  /** Every scheduled job, with the ledger of its fires. */
  jobs(): { jobs: readonly unknown[] };
  /** Every chat of the engine in creation order: the stored sessions and the fresh chats that hold
   * no file yet. */
  chatSessions(): Promise<readonly RemoteChatSession[]>;
  /** Opens one fresh chat in the engine. Its session file lands with its first message. A task id
   * names the draft task the chat waits for. */
  createChat(taskId?: string): RemoteChatSession;
  /** Lists the system prompt sources a first send binds, in menu order. The engine reads the folder of
   * the prompt files on every call. */
  chatPromptSources(): Promise<readonly CoreSystemPromptSourceInfo[]>;
  /** The connection menu a first send picks from. No key and no address ride along. */
  chatConnections(): Promise<CoreConnectionMenu>;
  /** Answers one pending permission ask. The scope names where a remembered choice lives: the
   * workspace stores a rule, and the chat keeps the choice for the chat whose call asked. The
   * comment is the explanation of a denial, for the agent. Null carries none. */
  resolvePermission(
    id: number,
    approve: boolean,
    remember: boolean,
    scope: PermissionRememberScope,
    comment: string | null,
  ): Promise<void>;
  applyPatch(id: number): Promise<unknown>;
  denyPatch(id: number, comment: string | null): Promise<void>;
  dismissPatch(id: number): Promise<void>;
  acceptTask(id: string): Promise<unknown>;
  returnTask(id: string): Promise<unknown>;
  cancelTask(id: string): Promise<unknown>;
  /** Answers the question of a blocked task. The answer lands in its session, and the task runs on. */
  answerTask(id: string, text: string): Promise<string>;
  /** Returns a task that failed, or ended by a limit, and the children it failed to the queue, on the
   * named session. */
  retryTask(id: string, mode: 'new-session' | 'session', sessionFileId: string | null): Promise<unknown>;
  /** Creates one task record in the draft state from the create form of the phone. Answers null
   * when a parent or blocker names no record. A refused work folder throws with its reason. */
  createTask(input: CoreTaskCreateInput): Promise<unknown>;
  /** Applies the edit of one record: the fields the edit form of the phone sends. An unknown id
   * answers null. A refused work folder throws with its reason. */
  updateTask(id: string, input: CoreTaskUpdateInput): Promise<unknown>;
  /** Pauses or resumes one job. An unknown id changes nothing and answers null. */
  setJobEnabled(id: string, enabled: boolean): Promise<unknown>;
  /** Removes one job. The records its fires created stay. */
  removeJob(id: string): Promise<void>;
  /** Lands one message in the chat of the session file. The picks reach a first send: the provider,
   * the model, and the system prompt sources. A missing pick keeps the default of the workspace. */
  sendChat(fileId: string | null, text: string, picks?: CoreChatPicks): void;
  /** Sends one queued message of the chat at once, the way the Send now button of the page does.
   * An unknown session file sends nothing. */
  sendChatNow(fileId: string, index: number): Promise<void>;
  /** Stops the running turn of the chat of the session file. The streamed part stays. */
  stopChat(fileId: string): void;
  /** Closes the chat of the session file, the way the close of a tab does. An unknown id closes nothing. */
  closeChat(fileId: string): void;
}

/** One open event stream of the remote control. */
interface EventStream {
  readonly write: (chunk: string) => void;
  /** Ends the stream: stops its heartbeat and closes the response. */
  readonly end: () => void;
}

/** The login failures of one remote address, with the lockout its count triggers. */
interface AddressFailures {
  failures: number;
  lockedUntil: number;
}

/** The scrypt parameters of the password digest. */
const SCRYPT_PARAMETERS = { N: 16384, r: 8, p: 1 } as const;

/** The byte length of the pairing token and of the session ids. */
const TOKEN_BYTES = 32;

/** How long one login session stays valid. */
const SESSION_MILLISECONDS = 12 * 60 * 60 * 1000;

/** The lockout window after repeated failed logins, and the failure count that triggers it. */
const LOCKOUT_MILLISECONDS = 5 * 60 * 1000;
const LOCKOUT_FAILURES = 10;

/** The byte cap of the body of one request. A larger body answers 413. */
const REQUEST_BYTE_CAP = 1_000_000;

/** The byte cap of one file the phone page shows. A larger file answers 413. */
const FILE_BYTE_CAP = 1_000_000;

/** The byte cap of the body of one file write: the text cap with room for the JSON escapes of the
 * text (a control character escapes to six bytes) and for the envelope of the call. */
const WRITE_BODY_CAP = FILE_BYTE_CAP * 6 + 1024;

/** How much of a file text the binary check reads: a NUL byte in the head marks a binary file. */
const BINARY_HEAD_LENGTH = 8192;

/** The content types the static files of the phone page map to. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** The shape of the stored password digest record. */
interface PasswordRecord {
  readonly v: 1;
  readonly salt: string;
  readonly digest: string;
  readonly n: number;
  readonly r: number;
  readonly p: number;
}

/** One top-level file root of the phone page files tree: the workspace or a known path. The
 * access mode is the level of the agent on the root, for the indicator of its row. The id is
 * `workspace`, or `known:` with the path of the rule. */
interface FileRoot {
  readonly id: string;
  /** The name of the row: the name of the rule, else the last folder of its path. */
  readonly name: string;
  readonly directory: boolean;
  readonly mode: PathRuleMode;
  /** The path of the root: the path of its rule as it is stored, or the real path of the workspace. */
  readonly path: string;
  /** The name of the rule of the root as it is stored. Empty for the workspace and for a rule
   * without a name. The work folder field of a task writes it, else the path. */
  readonly ruleName: string;
}

/** Reads the LAN addresses the certificate lists, every non-internal IPv4 address of the host. */
function lanAddresses(): string[] {
  const addresses: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) {
        addresses.push(info.address);
      }
    }
  }
  return addresses;
}

/** Owns the remote control server of one workspace. */
export class RemoteServer {
  private readonly store: WorkspaceSettingsStore;
  private readonly workspacePath: string;
  private readonly appRoot: string;
  private readonly state: RemoteStateProviders;
  private readonly generateCertificate: CertificateGenerator;
  private readonly buildQr: QrBuilder;
  private server: Server | null = null;
  private token = '';
  private config: RemoteServerConfig | null = null;
  private readonly sessions = new Map<string, number>();
  private readonly failuresByAddress = new Map<string, AddressFailures>();
  private readonly streams = new Set<EventStream>();

  /**
   * @param store The settings store of the workspace.
   * @param workspacePath The workspace folder, where the certificate persists.
   * @param appRoot The app root, where the phone page assets sit.
   * @param state The state providers and actions of the worker core.
   * @param generateCertificate Generates the self-signed certificate (injected for testing).
   * @param buildQr Builds the pairing QR image (injected for testing).
   */
  constructor(
    store: WorkspaceSettingsStore,
    workspacePath: string,
    appRoot: string,
    state: RemoteStateProviders,
    generateCertificate: CertificateGenerator,
    buildQr: QrBuilder,
  ) {
    this.store = store;
    this.workspacePath = workspacePath;
    this.appRoot = appRoot;
    this.state = state;
    this.generateCertificate = generateCertificate;
    this.buildQr = buildQr;
  }

  /** Reads the running configuration, or null while the server stays off. */
  currentConfig(): RemoteServerConfig | null {
    return this.config;
  }

  /** Reads the LAN address the pairing address uses: the bound interface when one is picked,
   * else the first non-internal IPv4 address. */
  private lanAddress(): string {
    const bind = this.config?.bind;
    if (bind && bind !== '0.0.0.0') {
      return bind;
    }
    return lanAddresses()[0] ?? '127.0.0.1';
  }

  /** Reads the addresses the server may bind: every interface, then each LAN address, then the
   * loopback. The settings section offers the list, and a save validates its pick against it. */
  bindableAddresses(): readonly string[] {
    return [...new Set(['0.0.0.0', ...lanAddresses(), '127.0.0.1'])];
  }

  /** Reads the origin the phone connects to. */
  origin(): string {
    const config = this.config;
    const scheme = config?.allowPlainHttp ? 'http' : 'https';
    return `${scheme}://${this.lanAddress()}:${String(config?.port ?? 9777)}`;
  }

  /** Reads or creates the pairing token. */
  private async ensureToken(): Promise<string> {
    const stored = await this.store.loadRemoteToken();
    if (stored) {
      this.token = stored;
      return stored;
    }
    const token = randomBytes(TOKEN_BYTES).toString('hex');
    await this.store.saveRemoteToken(token);
    this.token = token;
    return token;
  }

  /** Reads the certificate of the workspace, or generates and stores one when the addresses changed. */
  private async certificate(): Promise<{ cert: string; key: string } | null> {
    const folder = join(this.workspacePath, WORKSPACE_REMOTE_FOLDER);
    const certPath = join(folder, 'cert.pem');
    const keyPath = join(folder, 'key.pem');
    const metaPath = join(folder, 'addresses.json');
    const addresses = lanAddresses();
    try {
      if (existsSync(certPath) && existsSync(keyPath) && existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, 'utf-8')) as { addresses?: unknown };
        if (JSON.stringify(meta.addresses) === JSON.stringify(addresses)) {
          return { cert: readFileSync(certPath, 'utf-8'), key: readFileSync(keyPath, 'utf-8') };
        }
      }
      const generated = await this.generateCertificate(addresses);
      // The folder holds the private key, so it stays closed to the other users of the host.
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(certPath, generated.cert);
      writeFileSync(keyPath, generated.key, { mode: 0o600 });
      writeFileSync(metaPath, `${JSON.stringify({ addresses }, null, 2)}\n`);
      log.worker.notice('the remote certificate was regenerated for the current addresses.');
      return generated;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.worker.warning(`the remote certificate could not be prepared: ${message}`);
      return null;
    }
  }

  /**
   * Applies one configuration and restarts the server when it runs.
   *
   * @param config The configuration to apply.
   */
  async configure(config: RemoteServerConfig): Promise<void> {
    await this.store.saveRemoteServerConfig(config);
    this.stop();
    if (config.enabled) {
      await this.start(config);
    }
  }

  /**
   * Starts the server under one configuration.
   *
   * @param config The configuration to run under.
   * @returns The origin the phone connects to, or null when the server could not start.
   */
  async start(config: RemoteServerConfig): Promise<string | null> {
    if (this.server) {
      return this.origin();
    }
    await this.ensureToken();
    const handler = (request: IncomingMessage, response: ServerResponse): void => {
      void this.handle(request, response).catch((error: unknown) => {
        if (error instanceof BodyLimitError && !response.destroyed) {
          // The unread rest of the body rides the socket after the refusal; the destroy on the
          // flush closes it.
          log.worker.warning(`the remote request "${request.url}" was refused: ${error.text}`);
          response.once('finish', () => {
            request.destroy();
          });
          response.writeHead(error.status, { 'content-type': 'text/plain' });
          response.end(error.text);
          return;
        }
        if (error instanceof RemoteRefusal && !response.destroyed) {
          response.writeHead(error.status, { 'content-type': 'text/plain' });
          response.end(error.text);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        log.worker.warning(`the remote request "${request.url}" failed: ${message}`);
        if (!response.headersSent) {
          response.writeHead(500, { 'content-type': 'text/plain' });
        }
        response.end('The remote request failed.');
      });
    };
    let server: Server;
    if (config.allowPlainHttp) {
      server = createHttpServer(handler);
    } else {
      const certificate = await this.certificate();
      if (!certificate) {
        log.worker.error('the remote server needs a certificate. Allow plain HTTP or check the workspace folder.');
        return null;
      }
      server = createHttpsServer({ cert: certificate.cert, key: certificate.key }, handler);
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.bind, () => {
        resolve();
      });
    });
    this.server = server;
    this.config = config;
    log.worker.notice(`the remote control answers on ${this.origin()}`);
    return this.origin();
  }

  /** Stops the server, ends every event stream, and drops every login session. */
  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
    this.config = null;
    this.sessions.clear();
    for (const stream of this.streams) {
      stream.end();
    }
    this.streams.clear();
  }

  /** Pushes one event to every open stream of the phone pages. */
  broadcast(channel: string, payload: unknown): void {
    const frame = `event: ${channel}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const stream of this.streams) {
      stream.write(frame);
    }
  }

  /** Pushes the theme of the workspace to every open stream of the phone pages. The core calls this
   * when a surface saves the theme record. */
  broadcastTheme(): void {
    void this.currentTheme().then((theme) => this.broadcast('theme', { theme }));
  }

  /** Builds the pairing QR image of the current address and token. */
  async pairingQr(): Promise<string> {
    return this.buildQr(`${this.origin()}/#token=${this.token}`);
  }

  /** Renews the pairing token. Every open phone page re-pairs with the new token. */
  async renewToken(): Promise<string> {
    const token = randomBytes(TOKEN_BYTES).toString('hex');
    await this.store.saveRemoteToken(token);
    this.token = token;
    return token;
  }

  /** Reads the pairing token for the settings pane. */
  readToken(): string {
    return this.token;
  }

  /**
   * Sets the remote password. The record holds a digest with a fresh salt, never the password.
   *
   * @param password The password to set.
   */
  async setPassword(password: string): Promise<void> {
    const salt = randomBytes(16);
    const digest = scryptSync(password, salt, 32, SCRYPT_PARAMETERS);
    const record: PasswordRecord = {
      v: 1,
      salt: salt.toString('hex'),
      digest: digest.toString('hex'),
      n: SCRYPT_PARAMETERS.N,
      r: SCRYPT_PARAMETERS.r,
      p: SCRYPT_PARAMETERS.p,
    };
    await this.store.saveRemoteAuth(JSON.stringify(record));
  }

  /** Removes the remote password. The token stays the only credential. */
  async clearPassword(): Promise<void> {
    await this.store.saveRemoteAuth('');
  }

  /** Checks one request credential. True when the token or a live session matches. */
  private authorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return false;
    }
    const presented = header.slice('Bearer '.length);
    if (presented.length === this.token.length && timingSafeEqual(Buffer.from(presented), Buffer.from(this.token))) {
      return true;
    }
    const expiry = this.sessions.get(presented);
    if (expiry && expiry > Date.now()) {
      return true;
    }
    return false;
  }

  /** Answers one login attempt with a session id, a token confirmation, or a failure. The lockout
   * counts per remote address, so one guessing address locks itself out alone. */
  private async login(body: unknown, address: string): Promise<{ ok: boolean; session?: string }> {
    const now = Date.now();
    const failures = this.failuresByAddress.get(address) ?? { failures: 0, lockedUntil: 0 };
    if (now < failures.lockedUntil) {
      return { ok: false };
    }
    const candidate = body as { token?: unknown; password?: unknown } | null;
    if (typeof candidate?.token === 'string') {
      const presented = Buffer.from(candidate.token);
      if (candidate.token.length === this.token.length && timingSafeEqual(presented, Buffer.from(this.token))) {
        return { ok: true, session: this.token };
      }
    }
    if (typeof candidate?.password === 'string') {
      // The growing delay of the wrong answers slows every guess down, logged in or not.
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(failures.failures * 200, 2000));
      });
      const raw = await this.store.loadRemoteAuth();
      if (raw) {
        try {
          const record = JSON.parse(raw) as PasswordRecord;
          const digest = scryptSync(candidate.password, Buffer.from(record.salt, 'hex'), 32, {
            N: record.n,
            r: record.r,
            p: record.p,
          });
          const stored = Buffer.from(record.digest, 'hex');
          if (digest.length === stored.length && timingSafeEqual(digest, stored)) {
            this.failuresByAddress.delete(address);
            const session = randomBytes(TOKEN_BYTES).toString('hex');
            this.sweepSessions(now);
            this.sessions.set(session, now + SESSION_MILLISECONDS);
            return { ok: true, session };
          }
        } catch {
          // A damaged record refuses every password.
        }
      }
    }
    failures.failures += 1;
    if (failures.failures >= LOCKOUT_FAILURES) {
      failures.lockedUntil = now + LOCKOUT_MILLISECONDS;
      failures.failures = 0;
      log.worker.warning(`the remote login from ${address} locked out for repeated wrong credentials.`);
    }
    this.failuresByAddress.set(address, failures);
    return { ok: false };
  }

  /** Drops the expired login sessions, so the map holds only the live ones. */
  private sweepSessions(now: number): void {
    for (const [session, expiry] of this.sessions) {
      if (expiry <= now) {
        this.sessions.delete(session);
      }
    }
  }

  /** Reads the body of one request as parsed JSON, under a size cap. An empty body reads as null. */
  private async readBody(request: IncomingMessage, limitBytes = REQUEST_BYTE_CAP): Promise<unknown> {
    const text = await readRequestBody(request, limitBytes);
    return text.length === 0 ? null : JSON.parse(text);
  }

  /** Reads the theme the phone page shows: the stored choice while its file sits in one of the two
   * themes folders of the app root, else the default, the way the registry of the pages resolves it.
   * A failed read answers the default too, because the theme is no reason to fail a state answer. */
  private async currentTheme(): Promise<string> {
    try {
      const stored = await this.store.loadThemePreference();
      const folders = [USER_THEMES_FOLDER, BUILT_IN_THEMES_FOLDER];
      if (isThemeId(stored) && folders.some((folder) => existsSync(join(this.appRoot, folder, `${stored}.css`)))) {
        return stored;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.worker.warning(`the theme of the workspace could not be read, the phone page keeps the default theme: ${message}`);
    }
    return DEFAULT_THEME_ID;
  }

  /** Serves one static file of the phone page. The `text`, `chat-cards`, `pick-list`, `rail-cards`,
   * `libs`, and `themes` folders of the renderer build join the page folder, with the json-viewer
   * element module, so the phone carries the text stack, the chat cards, the rail cards, Prism,
   * and the theme files like the app. The icon set joins the same way: the rail, the file tab, and
   * the page name their glyphs. The system prompt module of the shared build joins the same way,
   * with the harness document module it reads: the setup card shapes its prompt selectors with
   * the helpers of the app. */
  private serveStatic(urlPath: string, response: ServerResponse): boolean {
    const relative = urlPath === '/' ? 'index.html' : urlPath.slice(1);
    const base = join(this.appRoot, 'dist', 'renderer', 'remote');
    const shared =
      relative.startsWith('text/') ||
      relative.startsWith('chat-cards/') ||
      // The pick list of the work folder fields of the task forms comes from the renderer build.
      relative.startsWith('pick-list/') ||
      // The cards of the rail panels come from the renderer build: their module and their sheet.
      relative.startsWith('rail-cards/') ||
      relative.startsWith('libs/') ||
      relative.startsWith('themes/') ||
      // The permission card of the chats and of the approval tab comes from the element of the app.
      relative === 'json-viewer-element.js' ||
      relative === 'permission-request-element.js' ||
      // The icon set of the app draws the section icons, the file badges, and the toolbar glyphs.
      relative === 'icons.js' ||
      relative === 'icons.css';
    const core =
      relative === 'shared/system-prompts.js' ||
      relative === 'shared/harness-docs.js' ||
      // The chat mirror reads the events of the stream with the guard of the contract, and the
      // permission card parses the commands of its cards. The modules they read ride along.
      relative === 'shared/core-api.js' ||
      relative === 'shared/records.js' ||
      relative === 'shared/jobs.js' ||
      relative === 'shared/shell-command.js' ||
      // The edit form of a task reads the status list and the cap minimums of the task contract.
      relative === 'shared/tasks.js' ||
      relative === 'shared/permissions.js' ||
      relative === 'shared/workspace.js';
    // A theme file of the user folder of the app root replaces the built-in file of its name, the way
    // the registry of the app resolves the two folders. The root moves up to the app root for that
    // file alone, and the spelling of the request must stay inside the user folder.
    const userTheme = relative.startsWith('themes/') ? normalize(join(this.appRoot, relative)) : '';
    const fromUserFolder = userTheme.startsWith(`${join(this.appRoot, USER_THEMES_FOLDER)}${sep}`) && existsSync(userTheme);
    const root = fromUserFolder ? this.appRoot : core ? join(this.appRoot, 'dist') : shared ? join(this.appRoot, 'dist', 'renderer') : base;
    const resolved = normalize(join(root, relative));
    // `normalize` writes the separator of the platform, so the containment check reads it too.
    if (!resolved.startsWith(`${root}${sep}`) || !existsSync(resolved)) {
      return false;
    }
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(resolved)] ?? 'application/octet-stream',
      'content-security-policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'",
      'x-content-type-options': 'nosniff',
    });
    createReadStream(resolved).pipe(response);
    return true;
  }

  /** Lists the top-level file roots for the phone page: Workspace first, followed by the configured
   * known paths from settings. Duplicate targets and rules that point to the workspace root skip.
   * The modes read the real paths, and a relative rule hangs under the real workspace root, the
   * way the agent tools match them. The id of a known path is `known:` with the path of its rule,
   * so it keeps its meaning while the rule lives, whatever the order of the list. */
  private async listFileRoots(): Promise<FileRoot[]> {
    const rules = await this.store.loadPathRules();
    const workspace = await realPath(this.workspacePath);
    const roots: FileRoot[] = [
      {
        id: 'workspace',
        name: 'Workspace',
        directory: true,
        mode: pathAccessMode(rules, workspace, workspace),
        path: workspace,
        ruleName: '',
      },
    ];
    const workspaceKey = workspacePathSegments(workspace).join('/');
    const seen = new Set<string>([workspaceKey]);
    for (const rule of rules) {
      const target = this.targetOfRule(rule);
      const real = await realPath(target);
      const key = workspacePathSegments(real).join('/');
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const name = rule.name.trim() || rule.path.split(/[\\/]/).filter(Boolean).at(-1) || rule.path;
      const info = await statPath(real);
      roots.push({
        id: `known:${rule.path}`,
        name,
        directory: info ? info.directory : true,
        mode: pathAccessMode(rules, real, workspace),
        path: rule.path,
        ruleName: rule.name.trim(),
      });
    }
    return roots;
  }

  /** Reads the absolute path one rule names: an absolute rule path as it stands, a relative one
   * under the workspace root. */
  private targetOfRule(rule: PathRule): string {
    return isAbsolutePath(rule.path) ? rule.path : resolve(this.workspacePath, rule.path);
  }

  /** Resolves one file root id to its absolute path, or null. `workspace` names the workspace
   * root. `known:` with the path of a rule names that rule, so the id of a rule that left the
   * list resolves to nothing. */
  private async resolveFileRoot(rootId: string): Promise<string | null> {
    if (!rootId || rootId === 'workspace') {
      return this.workspacePath;
    }
    if (!rootId.startsWith('known:')) {
      return null;
    }
    const path = rootId.slice('known:'.length);
    const rules = await this.store.loadPathRules();
    const rule = rules.find((candidate) => candidate.path === path);
    return rule ? this.targetOfRule(rule) : null;
  }

  /** Reads the real path of one root-relative path for the file routes of the phone page, or
   * null when the path refuses. The request path splits on the slash and a `..` folds, so no segment
   * climbs out of the root folder. A symlink takes the spelling of its target, so no link leads
   * out either. The config files of the workspace refuse on both spellings: the marker, the settings
   * file that holds the provider keys, and the remote certificate folder that holds the private key. */
  private async insidePath(segments: readonly string[], rootPath = this.workspacePath): Promise<string | null> {
    const root = await realPath(rootPath);
    const workspaceRoot = rootPath === this.workspacePath ? root : await realPath(this.workspacePath);
    const inside = (candidate: string): boolean => candidate === root || candidate.startsWith(`${root}${sep}`);
    const target = resolve(root, ...segments);
    const real = await realPath(target);
    if (
      !inside(target) ||
      !inside(real) ||
      isWorkspaceConfigPath(target, workspaceRoot) ||
      isWorkspaceConfigPath(real, workspaceRoot)
    ) {
      return null;
    }
    return real;
  }

  /** Lists one folder for the files tree of the phone page: the folders first, then
   * the files, each by name. A config file or a link out of the folder stays out. Null when the folder
   * cannot be read. The folder itself already passed `insidePath`. */
  private async listWorkspaceFolder(
    segments: readonly string[],
    folder: string,
    rootPath = this.workspacePath,
  ): Promise<{ readonly name: string; readonly directory: boolean }[] | null> {
    const names = await listDirectoryNames(folder);
    if (!names) {
      return null;
    }
    const entries: { name: string; directory: boolean }[] = [];
    for (const name of names) {
      const child = await this.insidePath([...segments, name], rootPath);
      const info = child ? await statPath(child) : null;
      if (child && info) {
        entries.push({ name, directory: info.directory });
      }
    }
    entries.sort((left, right) =>
      left.directory === right.directory ? left.name.localeCompare(right.name) : left.directory ? -1 : 1,
    );
    return entries;
  }

  /** Answers one plain text body with one status. */
  private answerText(response: ServerResponse, status: number, text: string): void {
    response.writeHead(status, { 'content-type': 'text/plain' });
    response.end(text);
  }

  /** Handles one request of the phone page or its API. */
  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://remote.local');
    const path = url.pathname;
    if (request.method === 'GET' && !path.startsWith('/api/')) {
      if (this.serveStatic(path, response)) {
        return;
      }
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('Not found.');
      return;
    }
    if (request.method === 'POST' && path === '/api/auth') {
      const answer = await this.login(await this.readBody(request), request.socket.remoteAddress ?? '');
      response.writeHead(answer.ok ? 200 : 401, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer));
      return;
    }
    if (!this.authorized(request)) {
      response.writeHead(401, { 'content-type': 'text/plain' });
      response.end('A credential is needed.');
      return;
    }
    if (request.method === 'GET' && path === '/api/state') {
      // The folder of the prompt files reads before the head of the response, so a read error answers 500.
      const prompts = await this.state.chatPromptSources();
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          name: this.state.workspaceName(),
          prompts,
          theme: await this.currentTheme(),
          permission: this.state.permission(),
          patches: this.state.patches(),
          tasks: this.state.tasks(),
          jobs: this.state.jobs(),
        }),
      );
      return;
    }
    if (request.method === 'GET' && path === '/api/chat/sessions') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(await this.state.chatSessions()));
      return;
    }
    if (request.method === 'GET' && path === '/api/chat/connections') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(await this.state.chatConnections()));
      return;
    }
    if (request.method === 'GET' && path === '/api/files/roots') {
      this.answerJson(response, { roots: await this.listFileRoots() });
      return;
    }
    if (request.method === 'GET' && path === '/api/files/list') {
      const rootPath = await this.resolveFileRoot(url.searchParams.get('root') || 'workspace');
      const segments = workspacePathSegments(url.searchParams.get('path') || '');
      const folder = rootPath ? await this.insidePath(segments, rootPath) : null;
      // A refused folder answers 403; a folder that only cannot be read lists as null.
      if (!rootPath || !folder) {
        this.answerText(response, 403, 'The folder is outside the allowed root or holds workspace configuration.');
        return;
      }
      this.answerJson(response, { entries: await this.listWorkspaceFolder(segments, folder, rootPath) });
      return;
    }
    if (request.method === 'GET' && path === '/api/files/read') {
      const rootPath = await this.resolveFileRoot(url.searchParams.get('root') || 'workspace');
      const segments = workspacePathSegments(url.searchParams.get('path') || '');
      const file = rootPath ? await this.insidePath(segments, rootPath) : null;
      const info = file ? await statPath(file) : null;
      if (!rootPath || !file) {
        this.answerText(response, 403, 'The file is outside the allowed root or holds workspace configuration.');
        return;
      }
      if (!info || info.directory) {
        this.answerText(response, 404, 'Not found.');
        return;
      }
      if (info.size > FILE_BYTE_CAP) {
        this.answerText(response, 413, 'The file is too large to show.');
        return;
      }
      const data = await readDataFile(file);
      if (!data) {
        this.answerText(response, 404, 'Not found.');
        return;
      }
      const text = decodeTextFile(data);
      const relative = segments.length > 0 ? segments.join('/') : basename(file);
      // A NUL byte in the head marks a binary file. A byte sequence outside UTF-8 marks one too,
      // so a file in another encoding never reads as text with replacement characters.
      if (typeof text !== 'string' || text.slice(0, BINARY_HEAD_LENGTH).includes('\0')) {
        this.answerJson(response, { path: relative, binary: true });
        return;
      }
      // The digest of the bytes names the version the client read. The write of the client carries it back.
      this.answerJson(response, { path: relative, text, digest: fileDigest(data) });
      return;
    }
    if (request.method === 'GET' && path === '/api/events') {
      // The folder of the prompt files reads before the head of the response, so a read error answers 500.
      const prompts = await this.state.chatPromptSources();
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      response.write('retry: 3000\n\n');
      response.write(`event: state\ndata: ${JSON.stringify({
        name: this.state.workspaceName(),
        prompts,
        theme: await this.currentTheme(),
        permission: this.state.permission(),
        patches: this.state.patches(),
        tasks: this.state.tasks(),
        jobs: this.state.jobs(),
      })}\n\n`);
      const heartbeat = setInterval(() => {
        response.write(':heartbeat\n\n');
      }, 20_000);
      const stream: EventStream = {
        write: (chunk) => {
          response.write(chunk);
        },
        end: () => {
          clearInterval(heartbeat);
          response.end();
        },
      };
      this.streams.add(stream);
      request.on('close', () => {
        stream.end();
        this.streams.delete(stream);
      });
      return;
    }
    if (request.method === 'POST') {
      // The body of a file write holds the whole text of the file, so its cap sits above the cap of the other calls.
      const body = await this.readBody(request, path === '/api/files/write' ? WRITE_BODY_CAP : REQUEST_BYTE_CAP);
      const call = (body ?? {}) as Record<string, unknown>;
      const numericId = (callName: string): number => {
        if (typeof call.id !== 'number') {
          throw new RemoteRefusal(400, `The ${callName} needs a numeric id.`);
        }
        return call.id;
      };
      const textId = (callName: string): string => {
        if (typeof call.id !== 'string' || call.id.length === 0) {
          throw new RemoteRefusal(400, `The ${callName} needs a text id.`);
        }
        return call.id;
      };
      // The picks of a first send ride as strings. A value of another shape, or an empty one, stays out.
      const stringPicks = (names: readonly string[]): Record<string, string> => {
        const picks: Record<string, string> = {};
        for (const name of names) {
          const value = call[name];
          if (typeof value === 'string' && value) {
            picks[name] = value;
          }
        }
        return picks;
      };
      if (path === '/api/files/write') {
        if (typeof call.text !== 'string') {
          this.answerText(response, 400, 'The file write call needs a text.');
          return;
        }
        if (typeof call.digest !== 'string') {
          this.answerText(response, 400, 'The file write call needs the digest of the file the client read.');
          return;
        }
        const rootId = typeof call.root === 'string' && call.root ? call.root : 'workspace';
        const filePath = typeof call.path === 'string' ? call.path : '';
        const rootPath = await this.resolveFileRoot(rootId);
        const segments = workspacePathSegments(filePath);
        const file = rootPath ? await this.insidePath(segments, rootPath) : null;
        if (!rootPath || !file) {
          this.answerText(response, 403, 'The file is outside the allowed root or holds workspace configuration.');
          return;
        }
        const info = await statPath(file);
        if (!info || info.directory) {
          this.answerText(response, 404, 'Not found.');
          return;
        }
        if (Buffer.byteLength(call.text, 'utf-8') > FILE_BYTE_CAP) {
          this.answerText(response, 413, 'The file is too large to save.');
          return;
        }
        // The write replaces the whole file. A file that changed since the client read it refuses,
        // so the buffer of a stale tab never covers a newer text.
        const current = await readDataFile(file);
        if (!current || fileDigest(current) !== call.digest) {
          this.answerText(response, 409, 'The file changed since the tab read it. Read it again before you save.');
          return;
        }
        await writeTextFile(file, call.text);
        this.answerJson(response, { ok: true, digest: fileDigest(Buffer.from(call.text, 'utf-8')) });
        return;
      }
      if (path === '/api/permission/resolve') {
        // The card of the page sends the shape of the core call, so the guard of the contract reads
        // it: the scope of a remembered choice rides along.
        const resolve = readPermissionResolvePayload(call);
        if (!resolve) {
          this.answerText(response, 400, 'The resolve call needs a numeric id, an approve flag, and a remember flag.');
          return;
        }
        await this.state.resolvePermission(resolve.id, resolve.approve, resolve.remember, resolve.scope ?? 'workspace', resolve.comment ?? null);
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/patch/apply') {
        this.answerJson(response, { state: await this.state.applyPatch(numericId('apply call')) });
        return;
      }
      if (path === '/api/patch/deny') {
        await this.state.denyPatch(numericId('deny call'), typeof call.comment === 'string' ? call.comment : null);
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/patch/dismiss') {
        await this.state.dismissPatch(numericId('dismiss call'));
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/task/accept' || path === '/api/task/return' || path === '/api/task/cancel') {
        const id = textId('settle call');
        if (path === '/api/task/accept') {
          await this.state.acceptTask(id);
        } else if (path === '/api/task/return') {
          await this.state.returnTask(id);
        } else {
          await this.state.cancelTask(id);
        }
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/task/answer') {
        // The answer of the operator goes to the engine, which hands it to the session of the task.
        if (typeof call.id !== 'string' || call.id.length === 0 || typeof call.answer !== 'string' || call.answer.length === 0) {
          throw new RemoteRefusal(400, 'The answer call needs a task id and an answer.');
        }
        await this.state.answerTask(call.id, call.answer);
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/task/retry') {
        if (typeof call.id !== 'string' || call.id.length === 0 || (call.mode !== 'session' && call.mode !== 'new-session')) {
          throw new RemoteRefusal(400, 'The retry call needs a task id and a dispatch mode.');
        }
        // The phone retries a task on the session the call names. The engine returns the task and
        // the children it failed to the queue.
        await this.state.retryTask(call.id, call.mode, typeof call.sessionFileId === 'string' ? call.sessionFileId : null);
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/job/enabled') {
        if (typeof call.id !== 'string' || call.id.length === 0 || typeof call.enabled !== 'boolean') {
          this.answerText(response, 400, 'The job enabled call needs a job id and a boolean.');
          return;
        }
        this.answerJson(response, { job: await this.state.setJobEnabled(call.id, call.enabled) });
        return;
      }
      if (path === '/api/job/remove') {
        if (typeof call.id !== 'string' || call.id.length === 0) {
          this.answerText(response, 400, 'The job remove call needs a job id.');
          return;
        }
        await this.state.removeJob(call.id);
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/task/create') {
        // The create form of the phone sends the shape of the core call, so the guard of the
        // contract reads it. A refusal of the client answers 400, not a server failure.
        const input = readTaskCreatePayload(call.input);
        if (!input || input.title.trim().length === 0) {
          this.answerText(response, 400, 'The task create call needs a task input with a title.');
          return;
        }
        let task: unknown;
        try {
          task = await this.state.createTask(input);
        } catch (error) {
          // The core refuses a work folder it cannot read. The reason reaches the field of the form.
          this.answerText(response, 400, error instanceof Error ? error.message : String(error));
          return;
        }
        if (!task) {
          this.answerText(response, 400, 'The task references an unknown parent or blocker.');
          return;
        }
        this.answerJson(response, { task });
        return;
      }
      if (path === '/api/task/update') {
        // The edit form of a task sends the shape of the core call, so the guard of the contract
        // reads it. A refusal of the client answers 400, not a server failure.
        const update = readTaskUpdatePayload(call);
        if (!update) {
          this.answerText(response, 400, 'The task update call needs a task id and an input.');
          return;
        }
        let task: unknown;
        try {
          task = await this.state.updateTask(update.id, update.input);
        } catch (error) {
          // The core refuses a work folder it cannot read. The reason reaches the field of the form.
          this.answerText(response, 400, error instanceof Error ? error.message : String(error));
          return;
        }
        if (!task) {
          this.answerText(response, 404, 'Not found.');
          return;
        }
        this.answerJson(response, { task });
        return;
      }
      if (path === '/api/chat/create') {
        // The core refuses a task that is missing or is no draft. The reason reaches the page.
        let chat: unknown;
        try {
          chat = this.state.createChat(typeof call.taskId === 'string' ? call.taskId : undefined);
        } catch (error) {
          throw new RemoteRefusal(400, error instanceof Error ? error.message : String(error));
        }
        this.answerJson(response, chat);
        return;
      }
      if (path === '/api/chat/send') {
        const text = call.text;
        // An empty text sends on a chat that waits for a task: the brief of the task is its message.
        if (typeof text !== 'string') {
          throw new RemoteRefusal(400, 'The send call needs a text.');
        }
        // The picks reach a first send. A missing one keeps the default of the workspace.
        // The system prompt pick is the list of the source ids: an empty list is the none pick, and a
        // list that holds no string reads as no pick.
        const systemPromptIds = readSystemPromptIds(call.systemPromptIds);
        this.state.sendChat(
          typeof call.fileId === 'string' ? call.fileId : null,
          text,
          { ...stringPicks(['providerId', 'model']), ...(systemPromptIds ? { systemPromptIds } : {}) },
        );
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/chat/send-now') {
        // The entry index is the index of the entry in the session the page rendered.
        if (typeof call.fileId !== 'string' || call.fileId.length === 0 || typeof call.index !== 'number') {
          throw new RemoteRefusal(400, 'The send-now call needs a session file id and an entry index.');
        }
        await this.state.sendChatNow(call.fileId, call.index);
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/chat/stop') {
        if (typeof call.fileId !== 'string' || call.fileId.length === 0) {
          this.answerText(response, 400, 'The stop call needs a session file id.');
          return;
        }
        this.state.stopChat(call.fileId);
        this.answerJson(response, { ok: true });
        return;
      }
      if (path === '/api/chat/close') {
        const fileId = call.fileId;
        if (typeof fileId !== 'string' || fileId.length === 0) {
          throw new RemoteRefusal(400, 'The close call needs a session file id.');
        }
        this.state.closeChat(fileId);
        this.answerJson(response, { ok: true });
        return;
      }
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('Not found.');
  }

  /** Answers one JSON body. */
  private answerJson(response: ServerResponse, body: unknown): void {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  }
}
