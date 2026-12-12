/**
 * The patch records of the write tool and the task records that group them, owned by the worker
 * core. Every agent write becomes one patch proposal that waits for the user review, and the
 * records persist in the workspace `patches/` folder until they apply, so a restart loses
 * nothing. One chat works one rolling patch per task and file: a later write refreshes the
 * pending record, and a review closes it, so the next write opens a fresh patch under the same
 * task. The renderers reach the store through the core contract; the wire shapes sit in
 * `src/shared/core-api.ts` and mirror these records. A record carries one change beside its diff
 * text: an edit of the content, the creation of a file, a copy, a deletion, or a move.
 */

import { dirname } from 'node:path';
import { applyPatch, createPatch, createTwoFilesPatch } from 'diff';
import {
  joinPath,
  listDirectoryNames,
  makeDirectory,
  readTextFile,
  removePath,
  renamePath,
  statPath,
  writeTextFile,
} from './node-file-system.js';

/** The states of one patch record. */
export type PatchState = 'pending' | 'applied' | 'denied' | 'dismissed' | 'conflicted';

/** The change one patch record carries beside its diff text. */
export type PatchChange = 'edit' | 'create' | 'copy' | 'delete' | 'move';

/** One patch proposal of the write tool or of a `files` action. */
export interface PatchRecord {
  readonly id: number;
  /** The absolute path of the file the patch changes: the file an edit, a creation, or a deletion
   * names, and the source of a move. The path of a creation changes when the chat moves the file
   * before its review. */
  path: string;
  /** The chat whose agent proposed the patch. A runtime id: it changes across restores. */
  readonly chatId: number;
  /** The session file id of the chat that proposed the patch. It survives restores, so the
   * rolling record keeps its chat across a restart. Null on old records. */
  readonly sessionFileId: string | null;
  /** The task the patch belongs to, or null when the agent named no task. */
  readonly taskId: number | null;
  /** The unified diff text. A move names its two paths in the header lines. */
  patch: string;
  /** The change the patch carries. A move reads its destination in `target`. */
  change: PatchChange;
  /** The second path of the change: the destination of a move, the source of a copy. Null otherwise. */
  target: string | null;
  state: PatchState;
  /** The comment of a return or a denied review, when the user wrote one. */
  comment: string | null;
  readonly createdAt: string;
  resolvedAt: string | null;
}

/** One task the agent names with the task tool. Its title groups the patch events and renames the chat tab. */
export interface TaskRecord {
  readonly id: number;
  /** The chat that owns the task. A runtime id, for display: it changes across restores. */
  readonly chatId: number;
  /** The session file id of the chat that owns the task. It survives restores, so the open task of
   * a chat matches through it alone. Null on old records, which never match again. */
  readonly sessionFileId: string | null;
  title: string;
  description: string | null;
  readonly createdAt: string;
  /** Set when the task closed: by a new task, or by the approve choice of the user. */
  closedAt: string | null;
}

/** One notice the store holds for the agent of one chat: a denial or a return with its comment. */
export interface PatchNotice {
  readonly chatId: number;
  readonly text: string;
}

/** The change one proposal carries beside its diff text. */
export interface PatchProposeOptions {
  /** The change. A missing value reads as an edit, unless the call lands on the destination of a
   * waiting move: that call writes the moved file, and the record keeps the move. */
  readonly change?: PatchChange;
  /** The second path of the change: the destination of a move, the source of a copy. */
  readonly target?: string | null;
}

/** Reads one record shape guard: every field keeps its type, or the record drops. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

/** Checks that a value is one patch state. */
function isPatchState(value: unknown): value is PatchState {
  return value === 'pending' || value === 'applied' || value === 'denied' || value === 'dismissed' || value === 'conflicted';
}

/** Checks that a value is one patch change. */
function isPatchChange(value: unknown): value is PatchChange {
  return value === 'edit' || value === 'create' || value === 'copy' || value === 'delete' || value === 'move';
}

/** Reads the patch states that still wait for the user. */
export function patchWaitsForReview(state: PatchState): boolean {
  return state === 'pending' || state === 'conflicted';
}

/** Counts the line additions and removals of one patch text. */
export function patchCounts(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      added += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      removed += 1;
    }
  }
  return { added, removed };
}

/** True when one record belongs to the chat of a propose call. The session file id is the
 * stable identity: it survives restores, while the runtime chat id does not. A caller without
 * one, and a record without one, match on the runtime id, which holds until the next restore. */
function patchBelongsToChat(record: PatchRecord, chatId: number, sessionFileId: string | null): boolean {
  if (sessionFileId) {
    return record.sessionFileId === sessionFileId;
  }
  return record.chatId === chatId;
}

/** Owns the patch and task records of the workspace. */
export class PatchStore {
  private readonly workspacePath: string;
  private readonly root: string;
  private readonly patches = new Map<number, PatchRecord>();
  private readonly tasks = new Map<number, TaskRecord>();
  private nextId = 1;
  /** The apply chain: one apply at a time, so two surfaces cannot interleave their read-merge-write. */
  private applying: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly noticeListeners = new Set<(notice: PatchNotice) => void>();

  /**
   * @param workspacePath The absolute path of the workspace directory, the parent of `patches/`.
   */
  constructor(workspacePath: string) {
    this.workspacePath = workspacePath;
    this.root = joinPath(workspacePath, 'patches');
  }

  /** Reads every stored record into memory. Call once at boot, before any tool runs. */
  async load(): Promise<void> {
    await makeDirectory(this.root);
    const names = await listDirectoryNames(this.root);
    if (!names) {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) {
        continue;
      }
      const text = await readTextFile(joinPath(this.root, name));
      if (typeof text !== 'string') {
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        continue;
      }
      if (!isRecord(value)) {
        continue;
      }
      if (value['kind'] === 'patch') {
        const record = this.readPatchShape(value);
        if (record) {
          this.patches.set(record.id, record);
        }
      }
      if (value['kind'] === 'task') {
        const task = this.readTaskShape(value);
        if (task) {
          this.tasks.set(task.id, task);
        }
      }
    }
    const ids = [...this.patches.keys(), ...this.tasks.keys()];
    this.nextId = Math.max(0, ...ids) + 1;
  }

  /** Reads one stored patch record, or null on an invalid shape. A record without a change is a
   * content edit, the shape of every record stored before the changes existed. */
  private readPatchShape(record: Record<string, unknown>): PatchRecord | null {
    const { id, path, chatId, sessionFileId, taskId, patch, change, target, state, comment, createdAt, resolvedAt } =
      record;
    if (
      typeof id !== 'number' || typeof path !== 'string' || typeof chatId !== 'number' ||
      // An empty or absent session file id reads as null, the legacy record shape.
      (sessionFileId && typeof sessionFileId !== 'string') ||
      (taskId && typeof taskId !== 'number') || typeof patch !== 'string' ||
      (change && !isPatchChange(change)) || (target && typeof target !== 'string') || !isPatchState(state) ||
      (comment && typeof comment !== 'string') || typeof createdAt !== 'string' ||
      (resolvedAt && typeof resolvedAt !== 'string')
    ) {
      return null;
    }
    // A move without a destination changes no path, so it reads as an edit.
    const kind: PatchChange = isPatchChange(change) ? change : 'edit';
    const source = typeof target === 'string' && target.length > 0 ? target : null;
    return {
      id,
      path,
      chatId,
      sessionFileId: typeof sessionFileId === 'string' && sessionFileId.length > 0 ? sessionFileId : null,
      taskId: typeof taskId === 'number' ? taskId : null,
      patch,
      change: kind === 'move' && !source ? 'edit' : kind,
      target: kind === 'move' || kind === 'copy' ? source : null,
      state,
      comment: typeof comment === 'string' ? comment : null,
      createdAt,
      resolvedAt: typeof resolvedAt === 'string' ? resolvedAt : null,
    };
  }

  /** Reads one stored task record, or null on an invalid shape. */
  private readTaskShape(record: Record<string, unknown>): TaskRecord | null {
    const { id, chatId, sessionFileId, title, description, createdAt, closedAt } = record;
    if (
      typeof id !== 'number' || typeof chatId !== 'number' || typeof title !== 'string' ||
      // An empty or absent session file id reads as null, the legacy record shape.
      (sessionFileId && typeof sessionFileId !== 'string') ||
      (description && typeof description !== 'string') || typeof createdAt !== 'string' ||
      (closedAt && typeof closedAt !== 'string')
    ) {
      return null;
    }
    return {
      id,
      chatId,
      sessionFileId: typeof sessionFileId === 'string' && sessionFileId.length > 0 ? sessionFileId : null,
      title,
      description: typeof description === 'string' ? description : null,
      createdAt,
      closedAt: typeof closedAt === 'string' ? closedAt : null,
    };
  }

  /** Subscribes to every record change. The listener holds no arguments: it re-reads the lists. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Subscribes to the notices for the agents: denials and returns with their comments. */
  onNotice(listener: (notice: PatchNotice) => void): () => void {
    this.noticeListeners.add(listener);
    return () => {
      this.noticeListeners.delete(listener);
    };
  }

  /** Fires every record listener. */
  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** Fires one notice listener set. */
  private emitNotice(notice: PatchNotice): void {
    for (const listener of this.noticeListeners) {
      listener(notice);
    }
  }

  /** Reads every patch record, newest first. */
  listPatches(): readonly PatchRecord[] {
    return [...this.patches.values()].sort((left, right) => right.id - left.id);
  }

  /** Reads one patch record. */
  patch(id: number): PatchRecord | null {
    return this.patches.get(id) ?? null;
  }

  /** Reads every task record, newest first. */
  listTasks(): readonly TaskRecord[] {
    return [...this.tasks.values()].sort((left, right) => right.id - left.id);
  }

  /** Reads the open task of one chat through its session file id: the newest task without a close
   * time, or null. The runtime chat id names no task, so a chat of a new run takes no old one. A
   * null id reads as none. */
  openTask(sessionFileId: string | null): TaskRecord | null {
    if (!sessionFileId) {
      return null;
    }
    let newest: TaskRecord | null = null;
    for (const task of this.tasks.values()) {
      if (task.sessionFileId !== sessionFileId || task.closedAt) {
        continue;
      }
      if (!newest || task.id > newest.id) {
        newest = task;
      }
    }
    return newest;
  }

  /** Reads the title of the open task of one chat, for the chat tab. */
  openTaskTitle(sessionFileId: string | null): string | null {
    return this.openTask(sessionFileId)?.title ?? null;
  }

  /**
   * Amends the open task of one chat, or starts a new one. A new task closes the open task first,
   * so its rolling patches end with it.
   *
   * @param chatId The chat that owns the task. A runtime id, for display.
   * @param sessionFileId The session file id of the chat, the identity that survives restores.
   * @param title The new title. An amend call keeps the old title when it omits one.
   * @param description The new description. An amend call keeps the old one when it omits one.
   * @param amend True to change the open task, false to start a new one.
   * @returns The task record.
   */
  async setTask(
    chatId: number,
    sessionFileId: string | null,
    title: string | null,
    description: string | null,
    amend: boolean,
  ): Promise<TaskRecord> {
    const open = this.openTask(sessionFileId);
    if (amend && open) {
      if (title) {
        open.title = title;
      }
      if (description) {
        open.description = description;
      }
      await this.writeTask(open);
      this.emit();
      return open;
    }
    const now = new Date().toISOString();
    if (open) {
      open.closedAt = now;
      await this.writeTask(open);
    }
    const task: TaskRecord = {
      id: this.nextId,
      chatId,
      sessionFileId,
      title: title ?? 'Untitled task',
      description,
      createdAt: now,
      closedAt: null,
    };
    this.nextId += 1;
    this.tasks.set(task.id, task);
    await this.writeTask(task);
    this.emit();
    return task;
  }

  /** Closes the open task of one chat through its session file id, when the approve choice forces
   * a new task. A null id closes nothing. */
  async closeTask(sessionFileId: string | null): Promise<void> {
    const open = this.openTask(sessionFileId);
    if (!open) {
      return;
    }
    open.closedAt = new Date().toISOString();
    await this.writeTask(open);
    this.emit();
  }

  /**
   * Upserts the rolling patch of one chat and file. A pending record for the same chat and path
   * refreshes in place, so the review sees the whole task as one change. Any other state closes
   * that record first, and the write opens a fresh one under the open task. A call on the
   * destination of a waiting move lands on that move: its record stays keyed on the source.
   *
   * @param chatId The chat whose agent writes. A runtime id, for routing and display.
   * @param sessionFileId The session file id of the chat, the identity that survives restores.
   * @param path The absolute path of the file: the one the change names, or the destination of a move.
   * @param oldText The live file text the patch builds on: the text of the file the record names.
   * @param proposedText The text the agent proposes.
   * @param options The change the proposal carries. A missing change reads as an edit.
   * @returns The patch record.
   */
  async propose(
    chatId: number,
    sessionFileId: string | null,
    path: string,
    oldText: string,
    proposedText: string,
    options: PatchProposeOptions = {},
  ): Promise<PatchRecord> {
    const open = this.openTask(sessionFileId);
    const rolling = [...this.patches.values()]
      .filter((record) => patchWaitsForReview(record.state))
      .filter((record) => patchBelongsToChat(record, chatId, sessionFileId))
      .filter((record) => record.path === path || (record.change === 'move' && record.target === path))
      .sort((left, right) => right.id - left.id)
      .at(0) ?? null;
    const moved = rolling?.change === 'move' && rolling.target === path ? rolling : null;
    let change: PatchChange = options.change ?? (moved ? 'move' : 'edit');
    let target = change === 'move' || change === 'copy' ? (options.target ?? (moved ? moved.target : null)) : null;
    // A move without a destination changes no path, so it reads as an edit.
    if (change === 'move' && !target) {
      change = 'edit';
      target = null;
    }
    // The record stays keyed on the path it opened for: the source of a move.
    const source = rolling?.path ?? path;
    const patch = change === 'move' && target ?
      createTwoFilesPatch(this.displayPath(source), this.displayPath(target), oldText, proposedText) :
      createPatch(this.displayPath(source), oldText, proposedText);
    if (rolling) {
      rolling.patch = patch;
      rolling.change = change;
      rolling.target = target;
      await this.writePatch(rolling);
      this.emit();
      return rolling;
    }
    const record: PatchRecord = {
      id: this.nextId,
      path: source,
      chatId,
      sessionFileId,
      taskId: open?.id ?? null,
      patch,
      change,
      target,
      state: 'pending',
      comment: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };
    this.nextId += 1;
    this.patches.set(record.id, record);
    await this.writePatch(record);
    this.emit();
    return record;
  }

  /**
   * Moves the creation of one waiting record to another path. The record builds on a file that
   * sits absent on disk, so its review creates the file where the record points: the record keeps
   * its id, its change, and its text, and its diff names the new path. A move record never
   * relocates, because the file it moves sits on disk.
   *
   * @param id The patch record id.
   * @param destination The absolute path the review creates the file at.
   * @param proposedText The text the record proposes. The record builds on an empty text.
   * @returns The record, or null when no waiting record of a created file holds the id.
   */
  async relocate(id: number, destination: string, proposedText: string): Promise<PatchRecord | null> {
    const record = this.patches.get(id);
    if (!record || !patchWaitsForReview(record.state) || record.change === 'move') {
      return null;
    }
    record.path = destination;
    record.patch = createPatch(this.displayPath(destination), '', proposedText);
    await this.writePatch(record);
    this.emit();
    return record;
  }

  /** Reads the workspace-relative path one patch header and the review show. */
  private displayPath(path: string): string {
    const root = this.workspacePath.replace(/[\\/]+$/, '');
    return path === root ? '.' : path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  }

  /**
   * Applies one patch on the apply chain, so two surfaces cannot interleave their read-merge-write
   * of the same file: re-reads the live file, applies with the offset search and a small fuzz
   * band, and writes through the worker fs. A full mismatch moves the record to the conflict
   * state instead of guessing. A deletion and a move apply their own fs change once the live file
   * matches the diff.
   *
   * @param id The patch record id.
   * @returns The state after the attempt.
   */
  apply(id: number): Promise<PatchState> {
    const run = this.applying.then(() => this.applyOne(id));
    // A failed apply releases the chain; its error reaches only the caller it belongs to.
    this.applying = run.catch(() => undefined);
    return run;
  }

  /** Runs one apply alone. */
  private async applyOne(id: number): Promise<PatchState> {
    const record = this.patches.get(id);
    if (!record || !patchWaitsForReview(record.state)) {
      return record?.state ?? 'pending';
    }
    if (record.change === 'delete') {
      return this.applyDelete(record);
    }
    if (record.change === 'move') {
      return this.applyMove(record);
    }
    // A creation patch builds on an absent file, so a missing path reads as empty text.
    const present = await statPath(record.path);
    // A file the proposal means to create stays absent until the apply. One that appeared since
    // would take the new text in front of its own, so the creation conflicts instead.
    if (present && (record.change === 'create' || record.change === 'copy')) {
      return this.markConflicted(record, 'The file appeared since the proposal, so the creation no longer applies.');
    }
    const live = present ? await readTextFile(record.path) : '';
    if (typeof live !== 'string') {
      return this.markConflicted(record, 'The file no longer reads.');
    }
    const merged = applyPatch(live, record.patch, { fuzzFactor: 2 });
    if (typeof merged !== 'string') {
      return this.markConflicted(record, 'The file drifted under the patch, so it no longer applies.');
    }
    // A file that sits absent gets its missing parent folders, whatever change the record carries:
    // a write that opens a new file lands the way a creation or a copy does, and a write after a
    // creation or a copy rolls the record back to an edit.
    if (!present) {
      await makeDirectory(dirname(record.path));
    }
    await writeTextFile(record.path, merged);
    return this.settleApplied(record);
  }

  /** Runs the apply of one deletion: the live text must match the removal diff, then the file leaves.
   * A file that is already gone meets the outcome the user approved. */
  private async applyDelete(record: PatchRecord): Promise<PatchState> {
    const present = await statPath(record.path);
    if (!present) {
      return this.settleApplied(record);
    }
    const live = await readTextFile(record.path);
    if (typeof live !== 'string') {
      return this.markConflicted(record, 'The file no longer reads.');
    }
    const merged = applyPatch(live, record.patch, { fuzzFactor: 2 });
    if (merged !== '') {
      return this.markConflicted(record, 'The file drifted under the patch, so it no longer applies.');
    }
    await removePath(record.path);
    return this.settleApplied(record);
  }

  /** Runs the apply of one move: the source must read and match its diff, the destination must stay
   * free, and the file renames. A rename keeps the file mode. The move carries edits when its diff
   * holds hunks, and they land on the renamed file. */
  private async applyMove(record: PatchRecord): Promise<PatchState> {
    const destination = record.target ?? record.path;
    const live = await readTextFile(record.path);
    if (typeof live !== 'string') {
      return this.markConflicted(record, 'The file no longer reads.');
    }
    if (await statPath(destination)) {
      return this.markConflicted(record, `The destination ${destination} exists, so the move would overwrite it.`);
    }
    const merged = applyPatch(live, record.patch, { fuzzFactor: 2 });
    if (typeof merged !== 'string') {
      return this.markConflicted(record, 'The file drifted under the patch, so it no longer applies.');
    }
    await makeDirectory(dirname(destination));
    await renamePath(record.path, destination);
    if (merged !== live) {
      await writeTextFile(destination, merged);
    }
    return this.settleApplied(record);
  }

  /** Closes one record as applied. */
  private async settleApplied(record: PatchRecord): Promise<PatchState> {
    record.state = 'applied';
    record.resolvedAt = new Date().toISOString();
    await this.writePatch(record);
    this.emit();
    return record.state;
  }

  /** Moves one record to the conflict state and notes the reason as its comment. */
  private async markConflicted(record: PatchRecord, reason: string): Promise<PatchState> {
    record.state = 'conflicted';
    record.comment = reason;
    record.resolvedAt = new Date().toISOString();
    await this.writePatch(record);
    this.emit();
    return record.state;
  }

  /**
   * Marks one patch denied. The denial notice leaves for the agent of its chat at once, and a
   * written comment rides with it.
   *
   * @param id The patch record id.
   * @param comment The comment of the user, when one was written.
   */
  async deny(id: number, comment: string | null = null): Promise<void> {
    const record = this.patches.get(id);
    if (!record || !patchWaitsForReview(record.state)) {
      return;
    }
    record.state = 'denied';
    record.comment = comment;
    record.resolvedAt = new Date().toISOString();
    await this.writePatch(record);
    this.emit();
    const subject = this.subjectOf(record);
    this.emitNotice({
      chatId: record.chatId,
      text: comment ?
        `[patch review] The user denied ${subject} with a comment:\n${comment}\nRe-read the file and propose a changed patch.` :
        `[patch review] The user denied ${subject}. The file stayed unchanged. Propose a different change or move on.`,
    });
  }

  /** Names the change of one record the way a denial reads it. */
  private subjectOf(record: PatchRecord): string {
    if (record.change === 'delete') {
      return `the deletion of ${record.path}`;
    }
    if (record.change === 'move' && record.target) {
      return `the move of ${record.path} to ${record.target}`;
    }
    if (record.change === 'copy') {
      return `the copy of ${record.target ?? record.path} to ${record.path}`;
    }
    if (record.change === 'create') {
      return `the creation of ${record.path}`;
    }
    return `the patch for ${record.path}`;
  }

  /**
   * Marks one patch dismissed: denied without any notice, so the agent of its chat hears nothing.
   *
   * @param id The patch record id.
   */
  async dismiss(id: number): Promise<void> {
    const record = this.patches.get(id);
    if (!record || !patchWaitsForReview(record.state)) {
      return;
    }
    record.state = 'dismissed';
    record.resolvedAt = new Date().toISOString();
    await this.writePatch(record);
    this.emit();
  }

  /**
   * Deletes every resolved patch record, from memory and from the workspace folder, and drops
   * the closed tasks no remaining record names. Records that wait for review stay.
   */
  async clearResolved(): Promise<void> {
    const removed: number[] = [];
    for (const record of this.patches.values()) {
      if (!patchWaitsForReview(record.state)) {
        removed.push(record.id);
      }
    }
    for (const id of removed) {
      this.patches.delete(id);
      await removePath(joinPath(this.root, `patch-${id}.json`));
    }
    const stillReferenced = new Set(
      [...this.patches.values()].map((record) => record.taskId).filter((taskId): taskId is number => typeof taskId === 'number'),
    );
    for (const task of this.tasks.values()) {
      if (task.closedAt && !stillReferenced.has(task.id)) {
        this.tasks.delete(task.id);
        await removePath(joinPath(this.root, `task-${task.id}.json`));
      }
    }
    this.emit();
  }

  /**
   * Deletes one patch record, whatever its state, from memory and from the workspace folder. A
   * waiting record leaves without a notice: the review drops, the file never changes.
   *
   * @param id The patch record id.
   */
  async deletePatch(id: number): Promise<void> {
    const record = this.patches.get(id);
    if (!record) {
      return;
    }
    this.patches.delete(id);
    await removePath(joinPath(this.root, `patch-${id}.json`));
    this.emit();
  }

  /** Writes one patch record to its file. */
  private async writePatch(record: PatchRecord): Promise<void> {
    await writeTextFile(
      joinPath(this.root, `patch-${record.id}.json`),
      JSON.stringify({ kind: 'patch', ...record }, null, 2),
    );
  }

  /** Writes one task record to its file. */
  private async writeTask(task: TaskRecord): Promise<void> {
    await writeTextFile(
      joinPath(this.root, `task-${task.id}.json`),
      JSON.stringify({ kind: 'task', ...task }, null, 2),
    );
  }
}
