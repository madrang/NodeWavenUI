/**
 * The file tools of the chat agent, over the patch pipeline. `write` proposes changes to the
 * content of a file, and `files` proposes the file management: a creation, a copy, a deletion, or
 * a move. Reads live in the `read` tool (`agent-tools.ts`), which runs the read actions this module
 * exports. Reads answer from the file as this chat's pending patches leave it: the live text with
 * the rolling patch applied, so a write reads back as if it landed. A later write builds on the
 * same virtual view, so consecutive changes stack while the review waits. A file the chat proposes
 * to delete or to move away sits absent in that view, and a moved or copied file reads at its new
 * path. A file no review created yet answers `delete` and `move` through the record that creates
 * it: `delete` withdraws the record, and `move` changes where the record creates the file.
 * Writes never touch the fs of the worker: every action builds one patch proposal in the
 * patch store, and the user review owns the write. The read-first gate refuses a change of an
 * existing file the agent never read in the same chat: it stops agent mistakes, and it never
 * reaches the user. Reads and writes stay in separate tools, so no tool mixes the two. The naming
 * surface of the work lives in the `name` action of the `tasks` tool.
 */

import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { AgentTool, AgentToolOutput } from './agent-tools.js';
import { patchCounts, patchWaitsForReview, type PatchProposeOptions, type PatchRecord } from './patch-store.js';
import { matchPathRule, type PathRule } from '../shared/permissions.js';
import { isWorkspaceConfigPath } from '../shared/workspace.js';
import { applyPatch } from 'diff';
import { joinPath, listDirectoryNames, readTextFile, realPath, statPath } from './node-file-system.js';
import { cursorPrint, decodeCursor, nextCursorLine, pageOf, type ReadCursor, type ReadCursorCall, type ReadPage } from './read-cursor.js';
import { matchesGlob } from '../shared/glob.js';

/** The patch store surface the file tools need: the store of the worker core. */
export interface PatchProposeStore {
  propose(
    chatId: number,
    sessionFileId: string | null,
    path: string,
    oldText: string,
    proposedText: string,
    options?: PatchProposeOptions,
  ): Promise<PatchRecord>;
  /** Reads every patch record, so the file tools lay the pending ones over the live files. */
  listPatches(): readonly PatchRecord[];
  /** Ends one waiting record without a notice, so the chat withdraws a proposal before its review. */
  dismiss(id: number): Promise<void>;
  /** Moves the creation of one waiting record to another path. Answers null when the record moves
   * a file or waits for no review. */
  relocate(id: number, destination: string, proposedText: string): Promise<PatchRecord | null>;
}

/** The dependencies the file tools need. */
export interface FileToolDeps {
  /** The permission check of the workspace. Reads run through it. */
  readonly check: AgentToolDepsCheck;
  /** The absolute path of the workspace directory: the base of the workspace-relative known paths,
   * and the folder the config guard reads. */
  readonly workspacePath: string;
  /** The absolute path of the working folder of the chat: a relative path joins it. The work path
   * of the task the chat runs, else the workspace directory. */
  readonly workPath: string;
  /** The numeric id of the chat whose turn runs the tool, for the read gate and the patch records. */
  readonly chatId: number;
  /** The session file id of that chat, the identity that survives restores, so the overlay and
   * the rolling patch keep their chat across a page restart. */
  readonly sessionFileId: string | null;
  /** The source the permission checks attribute their requests to. */
  readonly source: string;
  /** The patch store that holds every proposal. */
  readonly store: PatchProposeStore;
  /** Reads the known paths of the workspace, which grant or refuse access per path. */
  readonly pathRules: () => readonly PathRule[];
}

/** The permission check shape the tools need, kept local so the interface of agent-tools stays closed. */
export interface AgentToolDepsCheck {
  check(principal: 'agent', action: string, target: { kind: 'file'; path: string }, detail: string, source?: string | null): Promise<void>;
}

/** What one agent read needs to decide the access of a path: the workspace root, the known paths,
 * the permission pipeline, and the source its requests attribute to. Every read action of the
 * `read` tool runs through the gate. */
export type ReadGateDeps = Pick<FileToolDeps, 'check' | 'workspacePath' | 'pathRules' | 'source'>;

/** What one agent write needs to decide the access of a path: the workspace root and the known
 * paths. The `write` tool and the `files` tool share the gate. */
export type WriteGateDeps = Pick<FileToolDeps, 'workspacePath' | 'pathRules'>;

/** The paths each chat read through the read tool. One change of an existing path needs its read first. */
const readPaths = new Map<number, Set<string>>();

/** Reads the read set of one chat, creating it on first use. */
function readsOf(chatId: number): Set<string> {
  let set = readPaths.get(chatId);
  if (!set) {
    set = new Set();
    readPaths.set(chatId, set);
  }
  return set;
}

/** Reads one required string argument. */
function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`The argument "${name}" needs a non-empty string.`);
  }
  return value;
}

/** The real spelling of one workspace root, read once per tool set. */
const realRoots = new WeakMap<Pick<ReadGateDeps, 'workspacePath'>, Promise<string>>();

/**
 * Reads the workspace root through its real path. A root that sits under a symlink then matches
 * the paths the tools resolve. The first call reads it, and the tool set keeps the answer.
 *
 * @param deps The read gate dependencies, which name the workspace root.
 * @returns The real path of the root, or the root as given when its real path does not read.
 */
function realRoot(deps: Pick<ReadGateDeps, 'workspacePath'>): Promise<string> {
  let root = realRoots.get(deps);
  if (!root) {
    root = realPath(deps.workspacePath);
    realRoots.set(deps, root);
  }
  return root;
}

/**
 * True when one resolved path is the workspace root or sits under it.
 *
 * @param deps The read gate dependencies, which name the workspace root.
 * @param path The resolved absolute path.
 * @returns True inside the workspace.
 */
export async function inWorkspace(deps: Pick<ReadGateDeps, 'workspacePath'>, path: string): Promise<boolean> {
  const relativePath = relative(await realRoot(deps), path);
  return relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
}

/**
 * Resolves one path argument to the absolute path the tools check and read: a relative one joins
 * the working folder, `.` and `..` fold, and a symlink takes the spelling of its target. Thus the
 * path the rules match is the path the fs reads, and `..` never carries a path out of an allowed
 * folder under its name.
 *
 * @param raw The path argument of the tool call.
 * @param workPath The absolute path of the working folder of the chat.
 * @returns The resolved absolute path.
 */
export async function resolveWorkspacePath(raw: string, workPath: string): Promise<string> {
  return realPath(resolve(workPath, raw));
}

/** True when text holds a null byte, so it reads as binary rather than text. */
function looksBinary(text: string): boolean {
  return text.includes('\u0000');
}

/**
 * Runs the read permission of one path for every read action of the `read` tool. A known path
 * decides alone: deny refuses, allow and ask-write read free, ask keeps the request card. A config
 * file without a rule refuses at once. Every other path without a rule asks through the pipeline.
 *
 * @param deps The read gate dependencies.
 * @param path The resolved absolute path of the file or folder.
 * @param detail The detail the request card shows.
 */
export async function checkRead(deps: ReadGateDeps, path: string, detail: string): Promise<void> {
  const root = await realRoot(deps);
  const rule = matchPathRule(deps.pathRules(), path, root);
  if (rule?.mode === 'deny') {
    throw new Error(
      `The known path "${rule.path}" denies every agent access. Do not reach the path another way. ` +
        'Ask the operator to change the known path if the task needs it.',
    );
  }
  if (rule?.mode === 'allow' || rule?.mode === 'ask-write') {
    return;
  }
  if (!rule && isWorkspaceConfigPath(path, root)) {
    throw new Error(`The path ${path} holds workspace configuration, so the agent reads it never. Add a known path rule to open it.`);
  }
  await deps.check.check('agent', 'read', { kind: 'file', path }, detail, deps.source);
}

/**
 * Runs the write permission of one path for the `write` tool and the `files` tool. A known deny
 * path refuses at once, and a config file without a rule refuses too. Every other path proposes
 * straight: the patch review is the write permission, and no approval card blocks the turn.
 *
 * @param deps The write gate dependencies.
 * @param path The resolved absolute path the change names.
 */
export async function checkWrite(deps: WriteGateDeps, path: string): Promise<void> {
  const root = await realRoot(deps);
  const rule = matchPathRule(deps.pathRules(), path, root);
  if (rule?.mode === 'deny') {
    throw new Error(
      `The known path "${rule.path}" denies every agent write. Do not reach the path another way. ` +
        'Ask the operator to change the known path if the task needs it.',
    );
  }
  if (!rule && isWorkspaceConfigPath(path, root)) {
    throw new Error(`The path ${path} holds workspace configuration, so the agent never changes it. Add a known path rule to open it.`);
  }
}

/**
 * Runs the read-first gate of one path: a change of an existing file builds on a read of that
 * file in the same chat. A path that holds nothing on disk needs no read.
 *
 * @param deps The tool dependencies, which name the chat.
 * @param path The resolved absolute path of the file on disk.
 */
async function checkReadFirst(deps: Pick<FileToolDeps, 'chatId'>, path: string): Promise<void> {
  if ((await statPath(path)) && !readsOf(deps.chatId).has(path)) {
    throw new Error(
      `The chat never read ${path}. Read it with the read tool first, so the change builds on the real content. A new file needs no read.`,
    );
  }
}

/** True when one path refuses the agent without a request card: a deny rule, or a config file
 * without a rule. The grep walk skips these paths instead of failing the whole scan. */
async function pathRefused(deps: ReadGateDeps, path: string): Promise<boolean> {
  const root = await realRoot(deps);
  const rule = matchPathRule(deps.pathRules(), path, root);
  return rule?.mode === 'deny' || (!rule && isWorkspaceConfigPath(path, root));
}

/** The records of this chat that still wait for the review, newest first: the ones the virtual
 * view is built from. */
function waitingRecords(deps: FileToolDeps): readonly PatchRecord[] {
  return deps.store
    .listPatches()
    .filter((record) => patchWaitsForReview(record.state))
    .filter((record) => patchBelongsToChat(record, deps.chatId, deps.sessionFileId));
}

/** True when one record empties the path it names: the chat proposes to delete the file or to
 * move it away. */
function vacates(record: PatchRecord): boolean {
  return record.change === 'delete' || record.change === 'move';
}

/**
 * Reads the record that empties one path in the virtual view, or null when the path stands. The
 * file of that path sits absent for this chat until the review settles.
 */
function vacatedBy(deps: FileToolDeps, path: string): PatchRecord | null {
  return waitingRecords(deps).find((record) => record.path === path && vacates(record)) ?? null;
}

/** Reads the refusal of a path that a waiting record of the chat empties. The file sits on disk
 * until the review applies, so nothing new lands there: no creation, and no arrival of a copy or a
 * move. */
function closedPathError(record: PatchRecord, path: string): Error {
  const change = record.change === 'move' ? `moves this file to ${record.target}` : 'deletes this file';
  const way = record.change === 'move' ? '' : ' To change the content of the file now, write it with the write tool.';
  return new Error(
    `Patch ${record.id} ${change} and waits for review, so nothing lands at ${path} until that review applies.` + way,
  );
}

/**
 * Reads the waiting record of this chat that holds one path of the virtual view: the record keyed
 * on the path, or the move record whose destination it is, newest first.
 */
function recordAt(deps: FileToolDeps, path: string): PatchRecord | null {
  return (
    waitingRecords(deps)
      .filter((record) => record.path === path || (record.change === 'move' && record.target === path))
      .at(0) ?? null
  );
}

/** The folder part of one absolute path, without its separator. */
function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}

/** The name part of one absolute path. */
function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** True when one pending record belongs to this chat. The session file id survives restores;
 * the runtime chat id does not. A chat without one matches on the runtime id, which holds until
 * the next restore, and a record without one matches the same way. */
function patchBelongsToChat(record: PatchRecord, chatId: number, sessionFileId: string | null): boolean {
  if (sessionFileId) {
    return record.sessionFileId === sessionFileId;
  }
  return record.chatId === chatId;
}

/**
 * Reads the names one folder holds in the virtual view: the disk names, without the files the chat
 * proposes to delete or to move away, and with the files it proposes to create there or to move
 * into it.
 */
function virtualNamesIn(deps: FileToolDeps, folder: string, names: readonly string[]): readonly string[] {
  const base = folder.replace(/[\\/]+$/, '');
  const gone = new Set<string>();
  const added = new Set<string>();
  for (const record of waitingRecords(deps)) {
    if (folderOf(record.path) === base) {
      (vacates(record) ? gone : added).add(nameOf(record.path));
    }
    // The destination of a move lists in the folder the file moves into.
    if (record.change === 'move' && record.target && folderOf(record.target) === base) {
      added.add(nameOf(record.target));
    }
  }
  return [...new Set([...names.filter((name) => !gone.has(name)), ...added])];
}

/**
 * Reads one file as the agent sees it: the live text with the pending patch of this chat applied,
 * so a write reads back as if it landed. A file the chat proposes to delete or to move away sits
 * absent. The destination of a pending move holds the content of the file it moves from. The patch
 * applies with the same fuzz band the review uses, so a file that drifted answers with the
 * conflict the review will show.
 *
 * @param deps The tool dependencies, which name the chat and the patch store.
 * @param path The absolute path in the virtual view.
 * @returns The virtual text, or null when the file sits absent with no pending patch.
 * @throws Error when the pending patch no longer matches the live file.
 */
async function readVirtualText(deps: FileToolDeps, path: string): Promise<string | null> {
  if (vacatedBy(deps, path)) {
    return null;
  }
  const record = recordAt(deps, path);
  // The text of a moved file anchors on the file it moves from.
  const anchor = record?.change === 'move' ? record.path : path;
  const live = await readTextFile(anchor);
  if (!record) {
    return live;
  }
  const merged = applyPatch(live ?? '', record.patch, { fuzzFactor: 2 });
  // An empty string is a valid overlay of an empty result; only a non-string answer conflicts.
  if (typeof merged !== 'string') {
    throw new Error(`The pending patch for ${path} no longer matches the live file. The review will show the conflict.`);
  }
  return merged;
}

/** Sorts two names the way a listing shows them. */
function compare(left: string, right: string): number {
  return left.localeCompare(right);
}

/** Reads one whole-number argument of at least 1, or null when the call carries none. */
function wholeArg(args: Record<string, unknown>, name: string): number | null {
  const value = args[name];
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

/** Checks one path before a read action reads its content: it must be a file, and it passes the
 * read gate. */
async function checkFileForRead(deps: FileToolDeps, path: string): Promise<void> {
  if ((await statPath(path))?.directory) {
    throw new Error(`The path ${path} is a folder. Use action folder for it.`);
  }
  await checkRead(deps, path, `file ${path}`);
}

/** Reads the virtual text of one file for a read action, and names a file that sits absent because
 * a pending patch empties its path. */
async function virtualTextOf(deps: FileToolDeps, path: string): Promise<string> {
  const text = await readVirtualText(deps, path);
  if (typeof text === 'string') {
    return text;
  }
  const vacated = vacatedBy(deps, path);
  if (vacated) {
    const where = vacated.change === 'move' ? `it moves the file to ${vacated.target}.` : 'it deletes the file.';
    throw new Error(`The file ${path} sits absent while patch ${vacated.id} waits for review: ${where}`);
  }
  throw new Error(`The file ${path} does not read. It may not exist.`);
}

/**
 * Reads the cursor argument of one read call. The cursor of a page belongs to the call that
 * produced it: its print covers the action, the path, the glob, the line range, and the row, so a
 * cursor of another call, or a damaged one, refuses.
 *
 * @param args The arguments of the call.
 * @param call The action and the path of the call, with the fields its cursor binds.
 * @returns The cursor, or null when the call carries none.
 */
function cursorOf(args: Record<string, unknown>, call: ReadCursorCall): ReadCursor | null {
  const text = args['cursor'];
  if (typeof text !== 'string' || text.length === 0) {
    return null;
  }
  const decoded = decodeCursor(text);
  if (!decoded) {
    throw new Error('The cursor is not valid. Read again without it.');
  }
  const cursor: ReadCursor = { ...call, row: decoded.row };
  if (decoded.print !== cursorPrint(cursor)) {
    throw new Error(
      'The cursor belongs to another call or is damaged. Pass it with the same action, path, pattern, and range, or read again without it.',
    );
  }
  return cursor;
}

/** Joins one page, and ends a page before the last with the cursor of the next. A cursor past the
 * end of the rows reads as its own line. */
function endPage(page: ReadPage): string {
  if (page.rows.length === 0) {
    return '(nothing follows the cursor. The read is at its end.)';
  }
  const text = page.rows.join('\n');
  return page.next ? `${text}\n${nextCursorLine(page.next)}` : text;
}

/** Numbers one slice of the lines of a file, the way the line actions return them. The numbers
 * are the 1-based line numbers of the file. */
function numberedLines(lines: readonly string[], first: number, last: number): string[] {
  return lines.slice(first - 1, last).map((line, index) => `${first + index}\t${line}`);
}

/** Counts the lines of one file. A line that a newline ends is a line, and the final newline of a
 * file starts none: the empty piece it leaves behind is not a line, so an empty file holds none. */
function lineCountOf(lines: readonly string[]): number {
  return lines.at(-1) === '' ? lines.length - 1 : lines.length;
}

/** The answer of a line action on a file that holds no line. */
const NO_LINE = '(the file holds no line.)';

/** The first line of a window whose search text sits nowhere in the file. */
const SEARCH_MISSED = '(the searchText sits nowhere in the file, so the window starts at its first line.)';

/**
 * Refuses a line address that sits past the last line of one file. The line the call names is
 * stale, so the agent reads the file again.
 *
 * @param path The absolute path of the file.
 * @param name The argument that names the line.
 * @param line The line the argument names.
 * @param count The lines the file holds.
 */
function checkLineAddress(path: string, name: string, line: number, count: number): void {
  if (line > count) {
    throw new Error(
      `The ${name} ${line} sits past the end of ${path}, which holds ${count} lines. ` +
        'The address is stale: read the file again.',
    );
  }
}

/**
 * Runs the read action on one file: the whole virtual text, by pages. The call records the path
 * for the read-first gate.
 */
export async function runFileRead(deps: FileToolDeps, path: string, args: Record<string, unknown>): Promise<string> {
  await checkFileForRead(deps, path);
  const text = await virtualTextOf(deps, path);
  readsOf(deps.chatId).add(path);
  return endPage(pageOf(text.split('\n'), { action: 'read', path }, cursorOf(args, { action: 'read', path })));
}

/**
 * Runs the lines action: an exact line range of one file, each line numbered. The end of the range
 * clamps to the last line. A start past the end refuses: the address is stale.
 */
export async function runFileLines(deps: FileToolDeps, path: string, args: Record<string, unknown>): Promise<string> {
  const start = wholeArg(args, 'startLine');
  const end = wholeArg(args, 'endLine');
  if (!start || !end || end < start) {
    throw new Error('Action "read.lines" needs startLine and endLine as whole numbers with 1 <= startLine <= endLine.');
  }
  await checkFileForRead(deps, path);
  const text = await virtualTextOf(deps, path);
  readsOf(deps.chatId).add(path);
  const lines = text.split('\n');
  const count = lineCountOf(lines);
  // An empty file holds no line to address, and no read changes that: the call answers its state.
  if (count === 0) {
    return NO_LINE;
  }
  checkLineAddress(path, 'startLine', start, count);
  const rows = numberedLines(lines, start, Math.min(end, count));
  // The cursor of a page binds the range the page cuts, so it continues that range alone.
  const resume: ReadCursorCall = { action: 'lines', path, startLine: start, endLine: end };
  return endPage(pageOf(rows, resume, cursorOf(args, resume)));
}

/**
 * Runs the window action: a range of lines around a center. The center is the line the call names,
 * else the first match of the search text, else the first line. A search text that sits nowhere
 * centers the window on the first line, and the answer says so before its rows. The span clamps to
 * the file, and a center past the last line refuses: the address is stale. The cursor of a page
 * binds the lines of the window, so it continues that window alone.
 */
export async function runFileWindow(deps: FileToolDeps, path: string, args: Record<string, unknown>): Promise<string> {
  await checkFileForRead(deps, path);
  const text = await virtualTextOf(deps, path);
  readsOf(deps.chatId).add(path);
  const lines = text.split('\n');
  const search = typeof args['searchText'] === 'string' ? args['searchText'] : '';
  const found = search ? text.indexOf(search) : -1;
  // The rows alone would read as the neighborhood of a match. A line the call names wins over the
  // search text, so it names the miss.
  const missed = !wholeArg(args, 'lineNumber') && search.length > 0 && found === -1;
  const center = wholeArg(args, 'lineNumber') ?? (found === -1 ? 1 : text.slice(0, found).split('\n').length);
  const half = Math.floor((wholeArg(args, 'windowSize') ?? 20) / 2);
  const count = lineCountOf(lines);
  if (count === 0) {
    return NO_LINE;
  }
  checkLineAddress(path, 'lineNumber', center, count);
  const first = Math.max(1, center - half);
  const last = Math.min(count, center + half);
  const rows = numberedLines(lines, first, last);
  const resume: ReadCursorCall = { action: 'window', path, startLine: first, endLine: last };
  const page = endPage(pageOf(rows, resume, cursorOf(args, resume)));
  return missed ? `${SEARCH_MISSED}\n${page}` : page;
}

/**
 * Runs the folder action: the entries of one folder, one level, with the folder mark. A glob
 * pattern widens the listing to the files of the whole subtree that match it.
 */
export async function runFolder(deps: FileToolDeps, path: string, args: Record<string, unknown>): Promise<string> {
  const pattern = typeof args['pattern'] === 'string' && args['pattern'].length > 0 ? args['pattern'] : '';
  await checkRead(deps, path, `folder ${path}`);
  const rows = pattern ? await globRows(deps, path, pattern) : await levelRows(deps, path);
  if (rows.length === 0) {
    return pattern ? '(no file matches)' : '(the folder holds nothing)';
  }
  return endPage(pageOf(rows, { action: 'folder', path, pattern }, cursorOf(args, { action: 'folder', path, pattern })));
}

/** Lists one folder level as the folder action shows it. A file of a pending patch has no entry on
 * disk yet, so it carries no folder mark. A folder that sits only in the virtual view, the
 * destination folder of a pending move, lists the files the chat moved into it. */
async function levelRows(deps: FileToolDeps, path: string): Promise<string[]> {
  const names = await listDirectoryNames(path);
  const added = virtualNamesIn(deps, path, names ?? []);
  if (!names && added.length === 0) {
    throw new Error(`The folder ${path} does not read. It may not exist.`);
  }
  const rows: string[] = [];
  for (const name of [...added].sort(compare)) {
    const stat = await statPath(joinPath(path.replace(/[\\/]+$/, ''), name));
    rows.push(stat?.directory ? `${name}/` : name);
  }
  return rows;
}

/**
 * Lists the files of one folder subtree that match one glob, by their path under the folder. The
 * walk reads the virtual view, skips the paths the rules refuse, and enters each real folder once,
 * so a symlink cycle ends.
 */
async function globRows(deps: FileToolDeps, folder: string, pattern: string): Promise<string[]> {
  const base = folder.replace(/[\\/]+$/, '');
  const rows: string[] = [];
  const entered = new Set<string>([await realPath(folder)]);
  const walk = async (directory: string): Promise<void> => {
    const names = await listDirectoryNames(directory);
    if (!names) {
      return;
    }
    for (const name of [...virtualNamesIn(deps, directory, names)].sort(compare)) {
      const entry = await realPath(joinPath(directory.replace(/[\\/]+$/, ''), name));
      if (await pathRefused(deps, entry) || vacatedBy(deps, entry)) {
        continue;
      }
      if ((await statPath(entry))?.directory) {
        if (!entered.has(entry)) {
          entered.add(entry);
          await walk(entry);
        }
        continue;
      }
      if (matchesGlob(relative(base, joinPath(directory, name)).split(sep).join('/'), pattern)) {
        rows.push(relative(base, joinPath(directory, name)).split(sep).join('/'));
      }
    }
  };
  await walk(folder);
  return rows.sort(compare);
}

/** The actions of the `files` tool. */
type FilesAction = 'create' | 'delete' | 'move' | 'copy';

const FILES_ACTIONS: readonly FilesAction[] = ['create', 'delete', 'move', 'copy'];

/** The parameters each action of the `files` tool needs beside `path`. The same list builds the
 * conditionals of the schema and guards the dispatch. */
const FILES_REQUIRED: Readonly<Record<FilesAction, readonly string[]>> = {
  create: [],
  delete: [],
  move: ['destination'],
  copy: ['destination'],
};

/** Checks that a value is one action of the `files` tool. */
function isFilesAction(value: unknown): value is FilesAction {
  return FILES_ACTIONS.some((action) => action === value);
}

/** What one file a `files` action changes: the path it has in the virtual view, the file on disk
 * its text anchors on, and the waiting record that holds it. */
interface SourceFile {
  /** The path the call named, in the virtual view. */
  readonly location: string;
  /** The file on disk the patch anchors on: the source of a pending move. */
  readonly anchor: string;
  /** True when a file sits at the anchor on disk. */
  readonly exists: boolean;
  /** The waiting record of the chat at that path, or null. */
  readonly record: PatchRecord | null;
}

/**
 * Reads what a `files` action changes. A folder refuses. A path the chat proposes to delete or to
 * move away sits empty, so it refuses. A path that holds nothing on disk and nothing in the virtual
 * view refuses too.
 */
async function sourceOf(deps: FileToolDeps, path: string): Promise<SourceFile> {
  const carry = vacatedBy(deps, path);
  if (carry) {
    const where = carry.change === 'move' ? `moves this file to ${carry.target}` : 'deletes this file';
    throw new Error(`Patch ${carry.id} ${where} and waits for review, so nothing sits at ${path} for this action.`);
  }
  const record = recordAt(deps, path);
  const anchor = record?.change === 'move' ? record.path : path;
  const stat = await statPath(anchor);
  if (stat?.directory) {
    throw new Error(`The path ${path} is a folder, and the files tool serves files only.`);
  }
  if (!stat && !record) {
    throw new Error(`The file ${path} does not exist.`);
  }
  return { location: path, anchor, exists: Boolean(stat), record };
}

/** The waiting record of a file that no review created yet: the file sits absent on disk, and the
 * chat proposes to create it. A `files` action on that file changes the record in place and opens
 * no record of its own. Null for a file that sits on disk, and for a move record. */
function creationRecordOf(source: SourceFile): PatchRecord | null {
  return source.exists || source.record?.change === 'move' ? null : source.record;
}

/** Refuses a new path whose parent is a file, since no file can sit under a file. */
async function checkParentFolder(path: string): Promise<void> {
  const parent = dirname(path);
  const stat = await statPath(parent);
  if (stat && !stat.directory) {
    throw new Error(`The path ${parent} is a file, so no file can sit under it.`);
  }
}

/**
 * Reads the destination of one move or copy. A bare name renames the file in place, and it takes
 * the extension of the source when it carries none. A trailing slash moves the file into that
 * folder under its own name. Any other destination is the exact target. The write gate and the
 * parent check run on it, an occupied destination refuses, and a destination that a waiting record
 * of the chat empties refuses too: the file sits on disk until that review applies.
 */
async function destinationOf(deps: FileToolDeps, source: SourceFile, raw: string): Promise<string> {
  const name = nameOf(source.location);
  let target = raw;
  if (!raw.includes('/') && !raw.includes('\\')) {
    target = joinPath(folderOf(source.location), extname(raw) ? raw : `${raw}${extname(name)}`);
  } else if (raw.endsWith('/') || raw.endsWith('\\')) {
    target = joinPath(resolve(deps.workPath, raw), name);
  }
  const destination = await resolveWorkspacePath(target, deps.workPath);
  await checkWrite(deps, destination);
  await checkParentFolder(destination);
  // A path a waiting record empties stays closed until its review applies: the file sits on disk
  // still, and the review would land the arrival on it.
  const carried = vacatedBy(deps, destination);
  if (carried) {
    throw closedPathError(carried, destination);
  }
  if (destination === source.anchor || (await statPath(destination)) || recordAt(deps, destination)) {
    throw new Error(
      `The destination ${destination} exists already, so the action refuses to overwrite it. Propose a delete of that file first, or choose another destination.`,
    );
  }
  return destination;
}

/** Reads the proposal reply of one `files` action. */
function proposalReply(record: PatchRecord, change: string): string {
  return (
    `Patch ${record.id} ${record.state === 'pending' ? 'waits' : 'updated'} for review: ${change}. ` +
    'The user reviews it in the Events feed. Nothing lands on disk until then, and the reads of this chat answer as if it did.'
  );
}

/** Builds the `files` tool: the file management surface. Every action proposes one patch, nothing lands. */
function createFilesTool(deps: FileToolDeps): AgentTool {
  return {
    name: 'files',
    description:
      'Creates, deletes, moves, and copies files. Every `files` action proposes one patch that waits for the user review, so nothing lands on disk until the user approves: the review is the write permission, and no approval card blocks the turn.\n\n' +
      '## Actions\n' +
      '- `create` proposes a new empty file at `path`. A path that already exists refuses. Put text in the file with the write tool.\n' +
      '- `delete` proposes the deletion of the file at `path`. The record keeps the whole text, so the review shows what leaves.\n' +
      '- `move` proposes a move or a rename of the file at `path` to `destination`.\n' +
      '- `copy` proposes a copy of the file at `path` to `destination`. The record holds the copied text: the file as this chat reads it, pending changes included.\n\n' +
      'A relative path joins the working folder of the chat and an absolute path serves as given. The actions serve files: a folder refuses, and `delete` and `copy` serve text files only. A path that already exists refuses `create`, and a path the chat proposes to delete or to move away stays closed to `create` and as a destination until that review applies. A file that no review created yet answers `delete` and `move` through the proposal that creates it: `delete` withdraws that proposal, and `move` changes where it creates the file. Each opens no patch of its own. The chat must read an existing file before it changes the file, a known deny path refuses every action on both paths, and the workspace config files refuse until a known path rule opens them.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...FILES_ACTIONS],
          description: 'The change to propose.',
        },
        path: {
          type: 'string',
          description: 'The file path, absolute or workspace-relative: the new file of create, and the source file of the other actions.',
        },
        destination: {
          type: 'string',
          description:
            'The destination of move and copy, absolute or workspace-relative. A bare name renames the file in place, ' +
            'and it takes the extension of the source when it carries none. A trailing slash moves the file into that ' +
            'folder under its own name. Any other destination is the exact target. An existing destination refuses.',
        },
      },
      required: ['action', 'path'],
      additionalProperties: false,
      // The parameters each action needs, as JSON Schema conditionals.
      allOf: FILES_ACTIONS.filter((action) => FILES_REQUIRED[action].length > 0).map((action) => ({
        if: { properties: { action: { const: action } }, required: ['action'] },
        then: { required: [...FILES_REQUIRED[action]] },
      })),
    },
    run: async (args): Promise<AgentToolOutput> => {
      const action = args['action'];
      if (!isFilesAction(action)) {
        throw new Error(`Unknown action "${String(action)}" for files. Available: ${FILES_ACTIONS.join(', ')}.`);
      }
      const missing = FILES_REQUIRED[action].filter((name) => typeof args[name] !== 'string' || args[name].length === 0);
      if (missing.length > 0) {
        throw new Error(`Action "files.${action}" requires: ${missing.join(', ')}.`);
      }
      const rawPath = requireString(args, 'path');
      const path = await resolveWorkspacePath(rawPath, deps.workPath);
      await checkWrite(deps, path);
      // The actions serve files, so a folder refuses before any gate asks for its read.
      if ((await statPath(path))?.directory) {
        throw new Error(`The path ${path} is a folder, and the files tool serves files only.`);
      }
      if (action === 'create') {
        // A path a waiting record empties stays closed until its review applies, and the write tool
        // alone changes the content of that file.
        const carried = vacatedBy(deps, path);
        if (carried) {
          throw closedPathError(carried, path);
        }
        // A creation never changes an existing file, so an occupied path refuses before the
        // read-first gate asks for a read the action would not use.
        if ((await statPath(path)) || recordAt(deps, path)) {
          throw new Error(`The path ${path} exists already, so create refuses it. Change the file with the write tool instead.`);
        }
        await checkParentFolder(path);
        const record = await deps.store.propose(deps.chatId, deps.sessionFileId, path, '', '', { change: 'create' });
        return { text: proposalReply(record, `create ${rawPath} as an empty file`) };
      }
      await checkReadFirst(deps, path);
      const source = await sourceOf(deps, path);
      if (action === 'delete') {
        // No review created the file yet, so the deletion withdraws the proposal that creates it.
        // A deletion of its own would ask the user to approve that nothing leaves.
        const creation = creationRecordOf(source);
        if (creation) {
          await deps.store.dismiss(creation.id);
          return {
            text:
              `Patch ${creation.id} no longer waits for review: the chat withdraws the proposal that creates ${rawPath}. ` +
              'Nothing lands on disk, and the reads of this chat answer as if nothing was proposed.',
          };
        }
        const diskText = source.exists ? await readTextFile(source.anchor) : null;
        if (source.exists && typeof diskText !== 'string') {
          throw new Error(`The file ${source.anchor} does not read.`);
        }
        // The removal diff keeps the whole text of the file, so the record needs a text file.
        if (looksBinary(diskText ?? '')) {
          throw new Error('Binary file deletion is not implemented. The files tool serves text files only.');
        }
        const record = await deps.store.propose(deps.chatId, deps.sessionFileId, source.anchor, diskText ?? '', '', {
          change: 'delete',
        });
        return { text: proposalReply(record, `delete ${rawPath}`) };
      }
      const rawDestination = requireString(args, 'destination');
      const destination = await destinationOf(deps, source, rawDestination);
      if (action === 'move') {
        // No review created the file yet, so the move changes where the proposal creates the file,
        // and the diff of the record follows it to the new path.
        const creation = creationRecordOf(source);
        if (creation) {
          const proposed = (await readVirtualText(deps, source.location)) ?? '';
          const record = await deps.store.relocate(creation.id, destination, proposed);
          if (!record) {
            throw new Error(
              `Patch ${creation.id} waits for its review no more, so the move proposes a change of its own. Read the folder again.`,
            );
          }
          return { text: proposalReply(record, `move ${rawPath} to ${rawDestination}, where the patch creates the file`) };
        }
        const live = await readTextFile(source.anchor);
        if (typeof live !== 'string') {
          throw new Error(`The file ${source.anchor} does not read.`);
        }
        // The move carries the edits the chat proposed on the file already.
        const proposed = (await readVirtualText(deps, source.location)) ?? '';
        const record = await deps.store.propose(deps.chatId, deps.sessionFileId, source.anchor, live, proposed, {
          change: 'move',
          target: destination,
        });
        return { text: proposalReply(record, `move ${rawPath} to ${rawDestination}`) };
      }
      const text = await readVirtualText(deps, source.location);
      if (typeof text !== 'string') {
        throw new Error(`The file ${path} does not read.`);
      }
      // The copy holds the text of the source as diff lines, so it needs a text file.
      if (looksBinary(text)) {
        throw new Error('Binary file copy is not implemented. The files tool serves text files only.');
      }
      const record = await deps.store.propose(deps.chatId, deps.sessionFileId, destination, '', text, {
        change: 'copy',
        target: source.anchor,
      });
      return { text: proposalReply(record, `copy ${rawPath} to ${rawDestination}`) };
    },
  };
}

/**
 * Runs the grep action: a regular expression over every file of one file or folder subtree,
 * capped by `maxResults`. A file the chat proposes to delete or to move away stays out of the scan,
 * and a proposed or moved file scans with its pending content.
 */
export async function runFileGrep(
  deps: FileToolDeps,
  path: string,
  patternText: string,
  args: Record<string, unknown>,
): Promise<string> {
  let pattern: RegExp;
  try {
    pattern = new RegExp(patternText);
  } catch (error) {
    throw new Error(`The pattern does not compile: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  await checkRead(deps, path, `grep ${path}`);
  const cap = typeof args['maxResults'] === 'number' && args['maxResults'] >= 1 ? Math.floor(args['maxResults']) : 200;
  const rows: string[] = [];
  let truncated = false;
  /** Scans one file of the virtual view: its pending content, or nothing when it sits absent. */
  const scanFile = async (entry: string): Promise<void> => {
    let text: string | null;
    try {
      text = await readVirtualText(deps, entry);
    } catch {
      // A pending patch that no longer matches its file stays out of the scan; the read
      // action reports the conflict when the agent targets the file.
      return;
    }
    if (typeof text !== 'string' || looksBinary(text)) {
      return;
    }
    for (let index = 0; index < text.length && !truncated; index += 1) {
      const lineEnd = text.indexOf('\n', index);
      const line = text.slice(index, lineEnd === -1 ? text.length : lineEnd);
      if (pattern.test(line)) {
        const lineIndex = text.slice(0, index).split('\n').length;
        rows.push(`${entry}:${lineIndex}:${line}`);
        if (rows.length >= cap) {
          truncated = true;
        }
      }
      if (lineEnd === -1) {
        break;
      }
      index = lineEnd;
    }
  };
  // A folder path scans its subtree. Any other path is one file: one on disk, or one the chat
  // proposed.
  if ((await statPath(path))?.directory) {
    // The folders the scan entered, by real path. A symlink cycle resolves an entry back to one
    // of them, so the scan skips the entry and ends.
    const entered = new Set<string>([path]);
    const walk = async (directory: string): Promise<void> => {
      if (truncated) {
        return;
      }
      const names = await listDirectoryNames(directory);
      if (!names) {
        return;
      }
      for (const name of [...virtualNamesIn(deps, directory, names)].sort(compare)) {
        if (truncated) {
          return;
        }
        // The entry resolves the way a read resolves, so a symlinked name takes the rule of its
        // target: a denied folder refuses through a link too.
        const entry = await realPath(joinPath(directory, name));
        if (await pathRefused(deps, entry) || vacatedBy(deps, entry)) {
          continue;
        }
        if ((await statPath(entry))?.directory) {
          if (!entered.has(entry)) {
            entered.add(entry);
            await walk(entry);
          }
          continue;
        }
        await scanFile(entry);
      }
    };
    await walk(path);
  } else {
    await scanFile(await realPath(path));
  }
  if (rows.length === 0) {
    return 'No match.';
  }
  return rows.join('\n') + (truncated ? `\n(truncated at ${cap} matches)` : '');
}

/** Builds the `write` tool: the content surface. Every action proposes one patch, nothing writes. */
function createWriteTool(deps: FileToolDeps): AgentTool {
  return {
    name: 'write',
    description:
      'Proposes file changes as unified diff patches that wait for the user review, so nothing lands on disk until the user approves: the review is the write permission, and no approval card blocks the turn. action write proposes the whole file text, action replace changes one exact text passage, and action insert adds text before or after a line. A relative path joins the working folder of the chat and an absolute path serves as given. One chat works one rolling patch per task and file: a later write on the same waiting file refreshes its patch, and every change builds on the file as the pending patch leaves it, so consecutive writes stack. A write on an existing file the chat never read refuses, a known deny path refuses every write, and the workspace config files refuse until a known path rule opens them. Binary files answer with a not-implemented denial.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['write', 'replace', 'insert'], default: 'write', description: 'The change to propose.' },
        path: { type: 'string', description: 'The file path, absolute or workspace-relative.' },
        text: { type: 'string', description: 'The whole proposed file text. Action write only.' },
        oldText: { type: 'string', description: 'The exact passage to change. Action replace only.' },
        newText: { type: 'string', description: 'The replacement passage. Action replace only.' },
        all: { type: 'boolean', default: false, description: 'Replace every occurrence instead of exactly one. Action replace only.' },
        line: { type: 'integer', description: 'The 1-based line the insert anchors at. Action insert only.' },
        before: { type: 'boolean', default: false, description: 'Insert before the anchor line instead of after it. Action insert only.' },
      },
      required: ['action', 'path'],
      additionalProperties: false,
    },
    run: async (args): Promise<AgentToolOutput> => {
      const action = args['action'] === 'replace' || args['action'] === 'insert' ? args['action'] : 'write';
      const rawPath = requireString(args, 'path');
      const path = await resolveWorkspacePath(rawPath, deps.workPath);
      await checkWrite(deps, path);
      // A write on the destination of a pending move writes the moved file, so it anchors on the
      // path the file moves from. A write on the path a move carries away would fill that path
      // again while its record holds the move, so it waits for the review. A write after a
      // pending deletion rolls that record back to an edit.
      const carried = vacatedBy(deps, path);
      if (carried?.change === 'move') {
        throw new Error(
          `Patch ${carried.id} moves this file to ${carried.target} and waits for review. Write the file at that path, or wait for the review.`,
        );
      }
      const moved = recordAt(deps, path);
      const anchor = moved?.change === 'move' && moved.target === path ? moved.path : path;
      await checkReadFirst(deps, anchor);
      const exists = Boolean(await statPath(anchor));
      const diskText = exists ? await readTextFile(anchor) : null;
      if (typeof diskText !== 'string' && exists) {
        throw new Error(`The file ${anchor} does not read.`);
      }
      // The change builds on the virtual view — the live file with this chat's pending patch —
      // but the stored diff anchors on the live text, so the review applies to the real file.
      const base = (await readVirtualText(deps, path)) ?? '';
      if (looksBinary(base) || (action === 'write' && typeof args['text'] === 'string' && looksBinary(args['text']))) {
        throw new Error('Binary file editing is not implemented. The write tool serves text files only.');
      }
      let proposed: string;
      if (action === 'replace') {
        proposed = proposeReplace(base, args, path);
      } else if (action === 'insert') {
        proposed = proposeInsert(base, args);
      } else {
        proposed = proposeWhole(base, args);
      }
      if (proposed === base) {
        return { text: `No change for ${path}: the proposed text matches the file.` };
      }
      const record = await deps.store.propose(
        deps.chatId,
        deps.sessionFileId,
        anchor,
        diskText ?? '',
        proposed,
        moved?.change === 'move' && moved.target === path ? { change: 'move', target: moved.target } : undefined,
      );
      const counts = patchCounts(record.patch);
      return {
        text: `Patch ${record.id} ${record.state === 'pending' ? 'waits' : 'updated'} for review: ${rawPath} (+${counts.added} -${counts.removed}). The user reviews it in the Events feed. Continue the task: a later write on the same file joins the same patch.`,
      };
    },
  };
}

/** Reads the proposed text of the whole-file action. */
function proposeWhole(base: string, args: Record<string, unknown>): string {
  if (typeof args['text'] !== 'string') {
    throw new Error('The action write needs a text string.');
  }
  return args['text'];
}

/** Reads the proposed text of the replace action, with the occurrence guard. */
function proposeReplace(base: string, args: Record<string, unknown>, path: string): string {
  const oldText = requireString(args, 'oldText');
  const newText = requireString(args, 'newText');
  const count = base.split(oldText).length - 1;
  if (count === 0) {
    throw new Error(`The oldText passage sits nowhere in ${path}. Read the file again and copy the passage exactly.`);
  }
  if (args['all']) {
    return base.split(oldText).join(newText);
  }
  if (count > 1) {
    throw new Error(`The oldText passage sits ${count} times in ${path}. Copy more context so it sits once, or pass all true.`);
  }
  return base.replace(oldText, newText);
}

/** Reads the proposed text of the insert action. */
function proposeInsert(base: string, args: Record<string, unknown>): string {
  if (typeof args['text'] !== 'string' || args['text'].length === 0) {
    throw new Error('The action insert needs a text string.');
  }
  if (typeof args['line'] !== 'number' || !Number.isInteger(args['line']) || args['line'] < 1) {
    throw new Error('The action insert needs a line integer of at least 1.');
  }
  const lines = base.split('\n');
  const anchor = Math.min(args['line'], lines.length);
  const at = args['before'] ? anchor - 1 : anchor;
  lines.splice(at, 0, ...args['text'].split('\n'));
  return lines.join('\n');
}

/** Builds the file tools: the file management surface and the content surface. The read actions
 * this module exports serve the `read` tool. */
export function createFileTools(deps: FileToolDeps): readonly AgentTool[] {
  return [createFilesTool(deps), createWriteTool(deps)];
}
