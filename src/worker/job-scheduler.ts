/**
 * The scheduler of the scheduled jobs, owned by the worker core. One timer wakes it every
 * `JOB_TICK_MS`, and a call to `tick` wakes it at once. Each pass takes the jobs whose fire is
 * due and settles each one. A fire later than the grace reads `skipped`, because the app was
 * closed or the computer slept through the moment. A fire that comes while the record of an
 * earlier fire of the same job still lives reads `skipped` too, so a slow run never stacks records.
 * Every other fire creates one task record and queues it. The ledger of the job takes the fire
 * before the record exists. The pass ends with the queue pump of the engine, so a record that
 * waits on a busy chat enters when its turn comes.
 */

import { taskIsLive } from '../shared/tasks.js';
import {
  JOB_MISFIRE_GRACE_MS,
  JOB_TICK_MS,
  jobNextRunAt,
  jobRunId,
  type JobRecord,
  type JobRun,
  type JobRunReason,
} from '../shared/jobs.js';
import { log } from './logger.js';
import type { JobStore } from './job-store.js';
import type { TaskStore } from './task-store.js';

/** The dependencies the scheduler works with. */
export interface JobSchedulerDeps {
  readonly jobs: JobStore;
  readonly tasks: TaskStore;
  /** Runs the queue pump of the engine, so a record a fire queued starts. */
  readonly pump: () => void;
  /** Reads the current instant in milliseconds. Absent reads the system clock. The specs replace it. */
  readonly now?: () => number;
  /** Takes the lines of the scheduler. Absent prints them through the worker logger. The specs
   * replace it, so a pass prints nothing. */
  readonly log?: (level: 'informative' | 'warning' | 'error', message: string) => void;
}

/** Fires the scheduled jobs. */
export class JobScheduler {
  private readonly deps: JobSchedulerDeps;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The pass that runs. A call that lands meanwhile asks for one more pass after it. */
  private inFlight: Promise<void> | null = null;
  private again = false;

  /**
   * @param deps The job store, the task store, the queue pump, and the clock.
   */
  constructor(deps: JobSchedulerDeps) {
    this.deps = deps;
  }

  /** Starts the timer, and runs one pass at once: the fires the app slept through settle first. */
  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => void this.tick(), JOB_TICK_MS);
    // The timer never keeps the process alive on its own.
    this.timer.unref();
    void this.tick();
  }

  /** Stops the timer. A pass that runs ends on its own. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Runs one pass to its end. A call that lands while a pass runs asks for one more pass, so a
   * job that changed under the running pass still reads at once.
   *
   * @returns The end of the last pass the call asked for.
   */
  tick(): Promise<void> {
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    const pass = this.pass().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = pass;
    return pass;
  }

  /** Runs the passes: every due fire settles, then the queue pump runs. A store that throws on one
   * job costs that job its pass, and the log names it. */
  private async pass(): Promise<void> {
    do {
      this.again = false;
      const now = this.deps.now?.() ?? Date.now();
      for (const job of this.deps.jobs.due(now)) {
        try {
          await this.fire(job, now);
        } catch (error) {
          this.note('error', `the fire of job ${job.id} failed to settle: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } while (this.again);
    this.deps.pump();
  }

  /** Prints one line of the scheduler: through the sink of the caller, or through the worker logger. */
  private note(level: 'informative' | 'warning' | 'error', message: string): void {
    if (this.deps.log) {
      this.deps.log(level, message);
      return;
    }
    log.worker.jobs[level](message);
  }

  /** Settles one due fire of one job: a skip with its reason, or one record that joins the queue. */
  private async fire(job: JobRecord, now: number): Promise<void> {
    const scheduledAt = Date.parse(job.nextRunAt ?? '');
    const scheduled = new Date(scheduledAt).toISOString();
    const createdAt = new Date(now).toISOString();
    const runId = jobRunId(job.id, scheduledAt);
    const nextRunAt = jobNextRunAt(job.schedule, now);
    // The grace covers a slow pass. A fire later than it missed its moment: the moment passes, and
    // a job of one fire ends with it.
    const reason: JobRunReason | null =
      now - scheduledAt > JOB_MISFIRE_GRACE_MS ? 'missed' : this.overlaps(job) ? 'overlap' : null;
    if (reason) {
      const run: JobRun = { id: runId, scheduledAt: scheduled, state: 'skipped', reason, taskId: null, error: null, createdAt };
      await this.deps.jobs.settle(job.id, run, nextRunAt, now);
      this.note('informative', `the fire of job ${job.id} at ${scheduled} was skipped: ${reason}`);
      return;
    }
    // The ledger takes the fire first, with the instant of the next one in the same write. A
    // restart after this line finds the fire in the ledger, so it never creates a second record.
    const run: JobRun = { id: runId, scheduledAt: scheduled, state: 'fired', reason: null, taskId: null, error: null, createdAt };
    await this.deps.jobs.settle(job.id, run, nextRunAt, now);
    try {
      const record = await this.deps.tasks.create({
        title: job.title,
        description: job.description,
        goal: job.goal,
        origin: 'user',
        originChatId: null,
        parentTaskId: null,
        blockedBy: [],
        maxTokens: job.maxTokens,
        maxTurns: job.maxTurns,
        timeoutMs: job.timeoutMs,
        maxAsks: job.maxAsks,
        priority: job.priority,
        goals: [...job.goals],
        plan: [...job.plan],
        category: job.category,
        workPath: job.workPath,
      });
      if (!record) {
        throw new Error('The task store created no record.');
      }
      const queued = await this.deps.tasks.dispatch(record.id, 'new-session', null);
      if (!queued) {
        throw new Error(`The record ${record.id} did not join the queue.`);
      }
      await this.deps.jobs.attach(job.id, runId, record.id, now);
      this.note('informative', `job ${job.id} fired: the record ${record.id} joined the queue`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.deps.jobs.fail(job.id, runId, message, now);
      this.note('warning', `the fire of job ${job.id} created no record: ${message}`);
    }
  }

  /** True while the record of the last fire of one job that created a record still lives. */
  private overlaps(job: JobRecord): boolean {
    const last = [...job.runs].reverse().find((run) => run.taskId);
    const record = last?.taskId ? this.deps.tasks.get(last.taskId) : null;
    return record ? taskIsLive(record.status) : false;
  }
}
