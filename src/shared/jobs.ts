/**
 * The shared contract of the scheduled jobs. A job sits above the task records: it holds the brief
 * of one task, a schedule, and the history of its fires. Each fire creates one task record and
 * queues it, so the caps, the asks, the review, and the archive of a record stay as they are. The
 * type, the schedule math, and the read guards live here, so the renderer, the worker core, and
 * the specs read one shape. Keep this file free of platform dependencies, so that every module can
 * import it.
 */

import { isTextList, readTaskPriority } from './tasks.js';

/** The units of one interval step. */
export const JOB_INTERVAL_UNITS = ['minute', 'hour', 'day', 'week'] as const;

/** The unit of one interval step. */
export type JobIntervalUnit = (typeof JOB_INTERVAL_UNITS)[number];

/** The length of one unit of an interval, in milliseconds. */
const JOB_UNIT_MS: Readonly<Record<JobIntervalUnit, number>> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
};

/**
 * The schedule of one job, in the local time of the user. `once` runs at one instant. `interval`
 * runs at the end of every step of a fixed length, counted from the anchor, so a late fire adds no
 * drift. `daily` runs at one wall-clock time on the given weekdays, and on every day when the list
 * is empty. The weekdays follow the numbering of `Date.getDay()`: zero is Sunday.
 */
export type JobSchedule =
  { readonly kind: 'once'; readonly at: string } |
  {
    /** The unit of the step, the step size, and the instant the steps count from. */
    readonly kind: 'interval';
    readonly unit: JobIntervalUnit;
    readonly every: number;
    readonly anchorAt: string;
  } |
  { readonly kind: 'daily'; readonly time: string; readonly weekdays: readonly number[] };

/**
 * The schedule as a surface sends it. A delay names whole minutes from the moment the core reads
 * the input, so no caller computes a clock time. A date names the local time of the user. An
 * interval anchors at the moment the core reads the input.
 */
export type JobScheduleInput =
  { readonly kind: 'delay'; readonly delayMinutes: number } |
  { readonly kind: 'once'; readonly at: string } |
  { readonly kind: 'interval'; readonly unit: JobIntervalUnit; readonly every: number } |
  { readonly kind: 'daily'; readonly time: string; readonly weekdays?: readonly number[] };

/** The largest step one interval takes, in its unit. */
export const JOB_MAX_INTERVAL = 10_000;

/** The largest delay one job takes, in whole minutes: one year. */
export const JOB_MAX_DELAY_MINUTES = 525_600;

/**
 * How late a fire may run after the instant it was due. The scheduler skips a later fire and
 * records why, because the app was closed or the computer slept through the moment.
 */
export const JOB_MISFIRE_GRACE_MS = 5 * 60_000;

/** The runs one job keeps in its history. The oldest run leaves when a new one enters. */
export const JOB_RUN_HISTORY = 20;

/** The pause between two passes of the scheduler. A schedule holds no unit smaller than a minute,
 * so the pass catches every fire inside its moment. */
export const JOB_TICK_MS = 20_000;

/** How one fire ended at the scheduler. `fired` created a task record, `skipped` let the moment
 * pass, and `failed` could not create the record. */
export const JOB_RUN_STATES = ['fired', 'skipped', 'failed'] as const;

/** How one fire ended at the scheduler. */
export type JobRunState = (typeof JOB_RUN_STATES)[number];

/** Why the scheduler skipped a fire. `missed` names a fire later than the grace, and `overlap`
 * names a fire that came while the record of an earlier fire still lives. */
export const JOB_RUN_REASONS = ['missed', 'overlap'] as const;

/** Why the scheduler skipped a fire. */
export type JobRunReason = (typeof JOB_RUN_REASONS)[number];

/** One fire of one job, the way the scheduler settled it. The status of the record a fire created
 * lives on the record. */
export interface JobRun {
  /** The run id: the job id and the scheduled instant of the fire. */
  readonly id: string;
  /** The instant the fire was due. */
  readonly scheduledAt: string;
  readonly state: JobRunState;
  /** Why the scheduler skipped the fire. Null on the other states. */
  readonly reason: JobRunReason | null;
  /** The record the fire created. Null on a fire that created none. */
  readonly taskId: string | null;
  /** The error of a failed fire. Null on the other states. */
  readonly error: string | null;
  readonly createdAt: string;
}

/** The input of one job create, the shape of the core contract. The brief and the caps are the ones
 * of a task create: each fire hands them to the record it creates. The core anchors the schedule at
 * the instant it reads the input. */
export interface JobCreateInput {
  readonly title: string;
  /** The brief the session agent of each fire reads. An empty string means none. */
  readonly description: string;
  /** The completion test in prose. An empty string means none. */
  readonly goal: string;
  /** The checklist of each record, as texts. */
  readonly goals: readonly string[];
  /** The steps of the plan of each record, as texts. */
  readonly plan: readonly string[];
  /** The group of each record. An empty string means none. */
  readonly category: string;
  /** The token cap, the round cap, and the wall-clock cap in milliseconds of each record. A null cap
   * never binds. */
  readonly maxTokens: number | null;
  readonly maxTurns: number | null;
  readonly timeoutMs: number | null;
  /** The questions one running stretch of each record allows. Null means that the default of the
   * workspace applies. */
  readonly maxAsks: number | null;
  /** The place of each record in the queue, from zero to the maximum. */
  readonly priority: number;
  readonly schedule: JobScheduleInput;
  /**
   * The folder the session agent of each fire works in: the path or the name of a known path, or
   * an absolute path. The task store resolves it at each fire. Null means the workspace directory.
   */
  readonly workPath: string | null;
}

/** One scheduled job. One JSON file per job lives in the workspace `jobs/` folder. */
export interface JobRecord {
  /** The job id, a uuid string. It is also the file name. */
  readonly id: string;
  title: string;
  /** The brief the session agent of each fire reads. An empty string means none. */
  description: string;
  /** The completion test in prose. An empty string means none. */
  goal: string;
  /** The checklist of each record, as texts. */
  goals: readonly string[];
  /** The steps of the plan of each record, as texts. */
  plan: readonly string[];
  /** The group of each record. An empty string means none. */
  category: string;
  /** The token cap, the round cap, and the wall-clock cap in milliseconds of each record. A null cap
   * never binds. */
  maxTokens: number | null;
  maxTurns: number | null;
  timeoutMs: number | null;
  /** The questions one running stretch of each record allows. Null means that the default of the
   * workspace applies. */
  maxAsks: number | null;
  /** The place of each record in the queue, from zero to the maximum. */
  priority: number;
  schedule: JobSchedule;
  /** The absolute folder each fire works in. The store resolves the folder of the create, and each
   * fire checks it again. Null means the workspace directory. */
  workPath: string | null;
  /** True while the scheduler fires the job. */
  enabled: boolean;
  /** The instant the next fire is due. Null when the schedule holds no future fire. */
  nextRunAt: string | null;
  /** The instant of the last fire that created a record. Null before the first one. */
  lastRunAt: string | null;
  /** The fires that created a record. */
  runCount: number;
  /** The error of the last failed fire. Null when no fire failed, and until the next one succeeds. */
  lastError: string | null;
  /** The latest fires, the oldest first. The list holds at most `JOB_RUN_HISTORY` runs. */
  runs: readonly JobRun[];
  readonly createdAt: string;
  updatedAt: string;
}

/** Checks that a value is a whole number from one up. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** Checks that a value is a wall-clock time of day: `HH:MM`, 24 hours. */
function isClock(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** Reads one weekday list: absent reads as every day. Every entry must be a whole number from zero
 * to six. The answer carries each day once, in week order. */
function readWeekdays(value: unknown): readonly number[] | null {
  const list: unknown = value ?? [];
  if (!Array.isArray(list)) {
    return null;
  }
  const days = new Set<number>();
  for (const day of list) {
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) {
      return null;
    }
    days.add(day);
  }
  return [...days].sort((left, right) => left - right);
}

/** Reads the instant of one ISO string. Null when the string names no instant. */
function readInstant(value: unknown): number {
  if (typeof value !== 'string') {
    return NaN;
  }
  return Date.parse(value);
}

/** Checks that a value is one interval unit. */
function isJobIntervalUnit(value: unknown): value is JobIntervalUnit {
  return typeof value === 'string' && JOB_INTERVAL_UNITS.includes(value as JobIntervalUnit);
}

/**
 * Reads the schedule one stored job holds.
 *
 * @param value The value to check. It can have any type.
 * @returns The schedule, or null when one field carries a wrong type.
 */
export function readJobSchedule(value: unknown): JobSchedule | null {
  if (typeof value !== 'object' || !value) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'once') {
    const at = readInstant(candidate.at);
    if (!Number.isFinite(at)) {
      return null;
    }
    return { kind: 'once', at: new Date(at).toISOString() };
  }
  if (candidate.kind === 'interval') {
    if (!isJobIntervalUnit(candidate.unit) || !isCount(candidate.every) || candidate.every > JOB_MAX_INTERVAL) {
      return null;
    }
    const anchorAt = readInstant(candidate.anchorAt);
    if (!Number.isFinite(anchorAt)) {
      return null;
    }
    return { kind: 'interval', unit: candidate.unit, every: candidate.every, anchorAt: new Date(anchorAt).toISOString() };
  }
  if (candidate.kind === 'daily') {
    const weekdays = readWeekdays(candidate.weekdays);
    return isClock(candidate.time) && weekdays ? { kind: 'daily', time: candidate.time, weekdays } : null;
  }
  return null;
}

/**
 * Reads the schedule one create payload carries.
 *
 * @param value The value to check. It can have any type.
 * @returns The schedule input, or null when one field carries a wrong type.
 */
export function readJobScheduleInput(value: unknown): JobScheduleInput | null {
  if (typeof value !== 'object' || !value) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  switch (candidate.kind) {
    case 'delay': {
      const delayMinutes = candidate.delayMinutes;
      if (!isCount(delayMinutes) || delayMinutes > JOB_MAX_DELAY_MINUTES) {
        return null;
      }
      return { kind: 'delay', delayMinutes };
    }
    case 'once':
      return typeof candidate.at === 'string' ? { kind: 'once', at: candidate.at } : null;
    case 'interval': {
      const unit = candidate.unit;
      const every = candidate.every;
      if (!isJobIntervalUnit(unit) || !isCount(every) || every > JOB_MAX_INTERVAL) {
        return null;
      }
      return { kind: 'interval', unit, every };
    }
    case 'daily': {
      const weekdays = readWeekdays(candidate.weekdays);
      const time = candidate.time;
      if (!isClock(time) || !weekdays) {
        return null;
      }
      return weekdays.length > 0 ? { kind: 'daily', time, weekdays } : { kind: 'daily', time };
    }
    default:
      return null;
  }
}

/**
 * Reads the schedule one input names, anchored at one instant.
 *
 * @param input The schedule as a surface sends it.
 * @param now The instant the anchor counts from, in milliseconds.
 * @returns The stored schedule, or null when the input is invalid.
 */
export function resolveJobSchedule(input: JobScheduleInput, now: number): JobSchedule | null {
  switch (input.kind) {
    case 'delay': {
      if (!isCount(input.delayMinutes) || input.delayMinutes > JOB_MAX_DELAY_MINUTES) {
        return null;
      }
      return { kind: 'once', at: new Date(now + input.delayMinutes * JOB_UNIT_MS.minute).toISOString() };
    }
    case 'once': {
      // A date and time field reads whole minutes, so the current minute may sit seconds in the
      // past. A fire that close reads as due at once.
      const at = readInstant(input.at);
      if (!Number.isFinite(at)) {
        return null;
      }
      const instant = at < now && now - at < JOB_UNIT_MS.minute ? now : at;
      return { kind: 'once', at: new Date(instant).toISOString() };
    }
    case 'interval': {
      if (!isJobIntervalUnit(input.unit) || !isCount(input.every) || input.every > JOB_MAX_INTERVAL) {
        return null;
      }
      return { kind: 'interval', unit: input.unit, every: input.every, anchorAt: new Date(now).toISOString() };
    }
    case 'daily': {
      const weekdays = readWeekdays(input.weekdays);
      return isClock(input.time) && weekdays ? { kind: 'daily', time: input.time, weekdays } : null;
    }
  }
}

/**
 * Reads the instant of the next fire of one schedule: the first instant strictly after `from`.
 *
 * @param schedule The schedule of one job.
 * @param from The instant to search from, in milliseconds.
 * @returns The next instant, or null when the schedule holds no future fire.
 */
export function jobNextRunAt(schedule: JobSchedule, from: number): number | null {
  if (schedule.kind === 'once') {
    const at = readInstant(schedule.at);
    return Number.isFinite(at) && at > from ? at : null;
  }
  if (schedule.kind === 'interval') {
    // The step counts from the anchor and never from the last fire, so a late fire adds no drift.
    const anchor = readInstant(schedule.anchorAt);
    if (!Number.isFinite(anchor)) {
      return null;
    }
    const step = schedule.every * JOB_UNIT_MS[schedule.unit];
    const steps = Math.max(1, Math.floor((from - anchor) / step) + 1);
    const next = anchor + steps * step;
    return Number.isSafeInteger(next) ? next : null;
  }
  const hour = Number(schedule.time.slice(0, 2));
  const minute = Number(schedule.time.slice(3, 5));
  // A week plus one day covers every weekday, and the first day may still be due.
  for (let offset = 0; offset <= 7; offset += 1) {
    const start = new Date(from);
    const candidate = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, hour, minute, 0, 0);
    const day = candidate.getDay();
    if (candidate.getTime() > from && (schedule.weekdays.length === 0 || schedule.weekdays.includes(day))) {
      return candidate.getTime();
    }
  }
  return null;
}

/** Reads the id of one fire: the job id and the instant the fire was due. A fire that the ledger
 * already holds under this id is a repeat of one the scheduler settled. */
export function jobRunId(jobId: string, scheduledAt: number): string {
  return `${jobId}:${scheduledAt}`;
}

/** Checks that a value is one run state. */
function isJobRunState(value: unknown): value is JobRunState {
  return typeof value === 'string' && JOB_RUN_STATES.includes(value as JobRunState);
}

/** Checks that a value is one run reason. */
function isJobRunReason(value: unknown): value is JobRunReason {
  return typeof value === 'string' && JOB_RUN_REASONS.includes(value as JobRunReason);
}

/**
 * Reads one stored run.
 *
 * @param value The value to check. It can have any type.
 * @returns The run, or null when one field carries a wrong type.
 */
export function readJobRun(value: unknown): JobRun | null {
  if (typeof value !== 'object' || !value) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.id !== 'string' || candidate.id.length === 0 ||
    !Number.isFinite(readInstant(candidate.scheduledAt)) ||
    !isJobRunState(candidate.state) ||
    (candidate.reason && !isJobRunReason(candidate.reason)) ||
    (candidate.taskId && typeof candidate.taskId !== 'string') ||
    (candidate.error && typeof candidate.error !== 'string') ||
    typeof candidate.createdAt !== 'string' || candidate.createdAt.length === 0
  ) {
    return null;
  }
  return {
    id: candidate.id,
    scheduledAt: candidate.scheduledAt as string,
    state: candidate.state,
    reason: isJobRunReason(candidate.reason) ? candidate.reason : null,
    taskId: typeof candidate.taskId === 'string' ? candidate.taskId : null,
    error: typeof candidate.error === 'string' ? candidate.error : null,
    createdAt: candidate.createdAt,
  };
}

/** Reads one stored cap: a whole number above zero, or null. */
function readCap(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/** Reads one stored ask limit: a whole number from zero up, or null. */
function readAskCap(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Reads one stored job.
 *
 * @param value The value to check. It can have any type.
 * @returns The job, or null when one field carries a wrong type.
 */
export function readJobRecord(value: unknown): JobRecord | null {
  if (typeof value !== 'object' || !value) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const schedule = readJobSchedule(candidate.schedule);
  const runs: JobRun[] = [];
  if (Array.isArray(candidate.runs)) {
    for (const item of candidate.runs) {
      const run = readJobRun(item);
      if (!run) {
        return null;
      }
      runs.push(run);
    }
  }
  if (
    !schedule ||
    typeof candidate.id !== 'string' || candidate.id.length === 0 ||
    typeof candidate.title !== 'string' ||
    (candidate.description && typeof candidate.description !== 'string') ||
    (candidate.goal && typeof candidate.goal !== 'string') ||
    (candidate.goals && !isTextList(candidate.goals)) ||
    (candidate.plan && !isTextList(candidate.plan)) ||
    (candidate.category && typeof candidate.category !== 'string') ||
    (candidate.maxTokens && typeof candidate.maxTokens !== 'number') ||
    (candidate.maxTurns && typeof candidate.maxTurns !== 'number') ||
    (candidate.timeoutMs && typeof candidate.timeoutMs !== 'number') ||
    (candidate.maxAsks && typeof candidate.maxAsks !== 'number') ||
    (candidate.priority && typeof candidate.priority !== 'number') ||
    (candidate.workPath && typeof candidate.workPath !== 'string') ||
    typeof candidate.enabled !== 'boolean' ||
    (candidate.nextRunAt && !Number.isFinite(readInstant(candidate.nextRunAt))) ||
    (candidate.lastRunAt && !Number.isFinite(readInstant(candidate.lastRunAt))) ||
    (candidate.runCount && !isCount(candidate.runCount)) ||
    (candidate.lastError && typeof candidate.lastError !== 'string') ||
    typeof candidate.createdAt !== 'string' || candidate.createdAt.length === 0 ||
    typeof candidate.updatedAt !== 'string' || candidate.updatedAt.length === 0
  ) {
    return null;
  }
  return {
    id: candidate.id,
    title: candidate.title,
    description: typeof candidate.description === 'string' ? candidate.description : '',
    goal: typeof candidate.goal === 'string' ? candidate.goal : '',
    goals: isTextList(candidate.goals) ? candidate.goals : [],
    plan: isTextList(candidate.plan) ? candidate.plan : [],
    category: typeof candidate.category === 'string' ? candidate.category : '',
    maxTokens: readCap(candidate.maxTokens),
    maxTurns: readCap(candidate.maxTurns),
    timeoutMs: readCap(candidate.timeoutMs),
    maxAsks: readAskCap(candidate.maxAsks),
    priority: readTaskPriority(candidate.priority),
    schedule,
    workPath: typeof candidate.workPath === 'string' && candidate.workPath.length > 0 ? candidate.workPath : null,
    enabled: candidate.enabled,
    nextRunAt: typeof candidate.nextRunAt === 'string' ? candidate.nextRunAt : null,
    lastRunAt: typeof candidate.lastRunAt === 'string' ? candidate.lastRunAt : null,
    runCount: isCount(candidate.runCount) ? candidate.runCount : 0,
    lastError: typeof candidate.lastError === 'string' ? candidate.lastError : null,
    runs,
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
  };
}
