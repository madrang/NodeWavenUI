/**
 * The store of the scheduled jobs of the workspace, owned by the worker core. One JSON file per
 * job lives in the workspace `jobs/` folder, plain like the task records, so a restart loses
 * nothing. The store holds the definition of each job, the state of its schedule, and the ledger
 * of its fires. The scheduler (`src/worker/job-scheduler.ts`) settles each fire through it. The
 * ledger of a job takes a fire before the record of the fire exists, so a restart never creates a
 * second record for one fire: a run that reads `fired` without a record at load is a fire the app
 * stopped on the way, and the load ends it as failed.
 */

import {
  JOB_RUN_HISTORY,
  jobNextRunAt,
  readJobRecord,
  resolveJobSchedule,
  type JobCreateInput,
  type JobRecord,
  type JobRun,
} from '../shared/jobs.js';
import {
  joinPath,
  listDirectoryNames,
  makeDirectory,
  readTextFile,
  removePath,
  writeTextFile,
} from './node-file-system.js';

/** The note of a fire the app stopped before its record existed. */
export const INTERRUPTED_FIRE = 'The app stopped before this fire created its record.';

/** Owns the scheduled jobs of the workspace. */
export class JobStore {
  private readonly root: string;
  private readonly records = new Map<string, JobRecord>();
  private readonly listeners = new Set<() => void>();
  /** Reads the work folder of a job from the folder its create names. Null until the core sets it,
   * and a create then keeps the folder as given. */
  private workPathResolver: ((input: string | null) => Promise<string | null>) | null = null;

  /**
   * @param workspacePath The absolute path of the workspace directory, the parent of `jobs/`.
   */
  constructor(workspacePath: string) {
    this.root = joinPath(workspacePath, 'jobs');
  }

  /** Sets the reader of the work folder, which resolves the folder a job names and refuses one no
   * task works in. The core calls it once the task store opens. */
  setWorkPathResolver(resolver: (input: string | null) => Promise<string | null>): void {
    this.workPathResolver = resolver;
  }

  /** Reads every stored job into memory, and ends the fires the app stopped on the way. The
   * folder appears with the first job, so its absence reads as no job. Call once at boot. */
  async load(): Promise<void> {
    await makeDirectory(this.root);
    const names = await listDirectoryNames(this.root);
    if (!names) {
      return;
    }
    for (const name of names) {
      if (!name.startsWith('job-') || !name.endsWith('.json')) {
        continue;
      }
      const text = await readTextFile(joinPath(this.root, name));
      // eslint-disable-next-line local/prefer-truthiness -- an empty job file reads as an empty string, only a failed read skips
      if (text === null) {
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        continue;
      }
      const record = readJobRecord(value);
      if (!record || record.id !== name.slice('job-'.length, -'.json'.length)) {
        continue;
      }
      let interrupted = false;
      record.runs = record.runs.map((run) => {
        if (run.state !== 'fired' || run.taskId) {
          return run;
        }
        interrupted = true;
        return { ...run, state: 'failed' as const, error: INTERRUPTED_FIRE };
      });
      if (interrupted) {
        record.lastError = INTERRUPTED_FIRE;
        await this.write(record);
      }
      this.records.set(record.id, record);
    }
  }

  /** Subscribes to every job change. The listener holds no arguments: it re-reads the list. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Reads every job, newest first. */
  list(): readonly JobRecord[] {
    return [...this.records.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  /** Reads one job. */
  get(id: string): JobRecord | null {
    return this.records.get(id) ?? null;
  }

  /** Reads the enabled jobs whose fire is due at one instant, the earliest first. */
  due(now: number): readonly JobRecord[] {
    return this.list()
      .filter((record) => record.enabled && record.nextRunAt && Date.parse(record.nextRunAt) <= now)
      .sort((left, right) => Date.parse(left.nextRunAt ?? '') - Date.parse(right.nextRunAt ?? ''));
  }

  /**
   * Creates one job. The schedule anchors at the instant of the call. A date that sits in the
   * current minute resolves to that instant, and the job holds it as a fire that is due at once.
   * The work folder resolves here, so a folder no task works in refuses at the create.
   *
   * @param input The definition of the job, the way a surface sends it.
   * @param now The instant the schedule anchors at, in milliseconds.
   * @returns The job.
   * @throws Error when the schedule is not valid, when it holds no future fire, or when the work
   * folder is one no task works in.
   */
  async create(input: JobCreateInput, now = Date.now()): Promise<JobRecord> {
    const schedule = resolveJobSchedule(input.schedule, now);
    if (!schedule) {
      throw new Error('The schedule of the job is not valid.');
    }
    // The next fire reads as strictly after the anchor, so the instant of a due date counts by hand.
    const due = schedule.kind === 'once' && Date.parse(schedule.at) === now;
    const nextRunAt = due ? now : jobNextRunAt(schedule, now);
    if (typeof nextRunAt !== 'number') {
      throw new Error('The schedule of the job holds no future fire.');
    }
    const workPath = this.workPathResolver ? await this.workPathResolver(input.workPath) : input.workPath;
    const stamp = new Date(now).toISOString();
    const record: JobRecord = {
      id: crypto.randomUUID(),
      title: input.title,
      description: input.description,
      goal: input.goal,
      goals: [...input.goals],
      plan: [...input.plan],
      category: input.category,
      maxTokens: input.maxTokens,
      maxTurns: input.maxTurns,
      timeoutMs: input.timeoutMs,
      maxAsks: input.maxAsks,
      priority: input.priority,
      schedule,
      workPath,
      enabled: true,
      nextRunAt: new Date(nextRunAt).toISOString(),
      lastRunAt: null,
      runCount: 0,
      lastError: null,
      runs: [],
      createdAt: stamp,
      updatedAt: stamp,
    };
    this.records.set(record.id, record);
    await this.write(record);
    this.emit();
    return record;
  }

  /**
   * Pauses one job, or resumes it. The pause keeps the instant of the next fire: at the next pass,
   * the scheduler applies the rule of a missed fire to it.
   *
   * @param id The job id.
   * @param enabled True resumes the job, and false pauses it.
   * @param now The instant of the change, in milliseconds.
   * @returns The job, or null when the store holds none of that id.
   */
  async setEnabled(id: string, enabled: boolean, now = Date.now()): Promise<JobRecord | null> {
    const record = this.records.get(id);
    if (!record) {
      return null;
    }
    record.enabled = enabled;
    record.updatedAt = new Date(now).toISOString();
    await this.write(record);
    this.emit();
    return record;
  }

  /**
   * Removes one job from memory and from the workspace folder. The records its fires created
   * stay as they are.
   *
   * @param id The job id.
   */
  async remove(id: string): Promise<void> {
    if (!this.records.has(id)) {
      return;
    }
    this.records.delete(id);
    await removePath(joinPath(this.root, `job-${id}.json`));
    this.emit();
  }

  /**
   * Settles one fire: the run enters the ledger of the job, and the instant of the next fire
   * moves on. A run that reads `fired` created no record yet: `attach` counts it, or `fail` ends
   * it. The store writes the ledger and the next fire together, so a restart finds both or
   * neither.
   *
   * @param id The job id.
   * @param run The run of the fire.
   * @param nextRunAt The instant of the next fire, or null when the schedule holds no future fire.
   * @param now The instant of the settlement, in milliseconds.
   * @returns The job, or null when the store holds none of that id.
   */
  async settle(id: string, run: JobRun, nextRunAt: number | null, now = Date.now()): Promise<JobRecord | null> {
    const record = this.records.get(id);
    if (!record) {
      return null;
    }
    record.runs = [...record.runs, run].slice(-JOB_RUN_HISTORY);
    record.nextRunAt = typeof nextRunAt === 'number' ? new Date(nextRunAt).toISOString() : null;
    if (run.state === 'failed') {
      record.lastError = run.error;
    }
    record.updatedAt = new Date(now).toISOString();
    await this.write(record);
    this.emit();
    return record;
  }

  /**
   * Sets the record one fire created on its run. The run must read `fired` in the ledger. The
   * fire counts on the job, and it clears the last error.
   *
   * @param id The job id.
   * @param runId The run id of the fire.
   * @param taskId The id of the record the fire created.
   * @param now The instant of the change, in milliseconds.
   */
  async attach(id: string, runId: string, taskId: string, now = Date.now()): Promise<void> {
    const record = this.records.get(id);
    const run = record?.runs.find((candidate) => candidate.id === runId);
    if (!record || !run) {
      return;
    }
    record.runs = record.runs.map((candidate) => (candidate.id === runId ? { ...candidate, taskId } : candidate));
    record.runCount += 1;
    record.lastRunAt = run.createdAt;
    record.lastError = null;
    record.updatedAt = new Date(now).toISOString();
    await this.write(record);
    this.emit();
  }

  /**
   * Ends one fire as failed: its run reads `failed` with the error, and the error becomes the last
   * error of the job.
   *
   * @param id The job id.
   * @param runId The run id of the fire.
   * @param error The reason the fire created no record.
   * @param now The instant of the change, in milliseconds.
   */
  async fail(id: string, runId: string, error: string, now = Date.now()): Promise<void> {
    const record = this.records.get(id);
    const run = record?.runs.find((candidate) => candidate.id === runId);
    if (!record || !run) {
      return;
    }
    const failed: JobRun = { ...run, state: 'failed', error };
    record.runs = record.runs.map((candidate) => (candidate.id === runId ? failed : candidate));
    record.lastError = error;
    record.updatedAt = new Date(now).toISOString();
    await this.write(record);
    this.emit();
  }

  /** Fires every listener. */
  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** Writes one job to its file. */
  private async write(record: JobRecord): Promise<void> {
    await writeTextFile(
      joinPath(this.root, `job-${record.id}.json`),
      JSON.stringify({ kind: 'job', ...record }, null, 2),
    );
  }
}
