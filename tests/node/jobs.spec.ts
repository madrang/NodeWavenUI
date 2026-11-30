/**
 * Specs for the job contract: the next fire of each schedule kind, the anchor of a delay and of an
 * interval, the run id, the read guards of the schedule input and of the stored job, and the
 * payload readers of the core contract.
 */

import { expect } from 'chai';
import {
  JOB_MAX_DELAY_MINUTES,
  JOB_MAX_INTERVAL,
  jobNextRunAt,
  jobRunId,
  readJobRecord,
  readJobScheduleInput,
  resolveJobSchedule,
  type JobSchedule,
} from '../../dist/shared/jobs.js';
import { readJobCreatePayload, readJobEnabledPayload } from '../../dist/shared/core-api.js';
import { TASK_PRIORITY_DEFAULT } from '../../dist/shared/tasks.js';

/** An instant of the first of May 2026, in UTC. */
const at = (clock: string): number => Date.parse(`2026-05-01T${clock}:00.000Z`);

/** An instant of May 2026, in the local time of the machine that runs the specs. */
const local = (day: number, hour: number, minute = 0): number => new Date(2026, 4, day, hour, minute).getTime();

describe('the job schedule math', () => {
  it('reads the one instant of a once schedule, and none once it passed', () => {
    const schedule: JobSchedule = { kind: 'once', at: '2026-05-01T09:00:00.000Z' };
    expect(jobNextRunAt(schedule, at('08:00'))).to.equal(at('09:00'));
    expect(jobNextRunAt(schedule, at('09:00'))).to.equal(null);
    expect(jobNextRunAt(schedule, at('10:00'))).to.equal(null);
  });

  it('counts an interval from its anchor, so a late fire adds no drift', () => {
    const schedule: JobSchedule = { kind: 'interval', unit: 'minute', every: 10, anchorAt: new Date(at('11:46')).toISOString() };
    // The first fire comes ten minutes after the anchor, and not at the next wall-clock tick.
    expect(jobNextRunAt(schedule, at('11:46'))).to.equal(at('11:56'));
    expect(jobNextRunAt(schedule, at('11:50'))).to.equal(at('11:56'));
    // A fire that ran late leaves the next one on the grid of the anchor.
    expect(jobNextRunAt(schedule, at('11:59'))).to.equal(at('12:06'));
    expect(jobNextRunAt(schedule, at('12:06'))).to.equal(at('12:16'));
  });

  it('reads the units of an interval', () => {
    const anchorAt = new Date(at('00:00')).toISOString();
    expect(jobNextRunAt({ kind: 'interval', unit: 'hour', every: 2, anchorAt }, at('00:00'))).to.equal(at('02:00'));
    expect(jobNextRunAt({ kind: 'interval', unit: 'day', every: 1, anchorAt }, at('00:00'))).to.equal(at('23:00') + 3_600_000);
    expect(jobNextRunAt({ kind: 'interval', unit: 'week', every: 1, anchorAt }, at('00:00'))).to.equal(at('00:00') + 7 * 86_400_000);
  });

  it('reads the next local time of day of a daily schedule, on its weekdays only', () => {
    const schedule: JobSchedule = { kind: 'daily', time: '09:30', weekdays: [] };
    expect(jobNextRunAt(schedule, local(1, 8))).to.equal(local(1, 9, 30));
    // The time passed today: tomorrow.
    expect(jobNextRunAt(schedule, local(1, 10))).to.equal(local(2, 9, 30));
    expect(jobNextRunAt(schedule, local(1, 9, 30))).to.equal(local(2, 9, 30));
    // The first of May 2026 is a Friday. A job of the Mondays waits for the fourth.
    const mondays: JobSchedule = { kind: 'daily', time: '09:30', weekdays: [1] };
    expect(jobNextRunAt(mondays, local(1, 8))).to.equal(local(4, 9, 30));
    expect(jobNextRunAt(mondays, local(4, 9, 30))).to.equal(local(11, 9, 30));
  });
});

describe('the job schedule input', () => {
  it('anchors a delay and an interval at the instant of the call', () => {
    const now = at('11:46');
    expect(resolveJobSchedule({ kind: 'delay', delayMinutes: 8 }, now)).to.deep.equal({
      kind: 'once',
      at: '2026-05-01T11:54:00.000Z',
    });
    expect(resolveJobSchedule({ kind: 'interval', unit: 'hour', every: 2 }, now)).to.deep.equal({
      kind: 'interval',
      unit: 'hour',
      every: 2,
      anchorAt: '2026-05-01T11:46:00.000Z',
    });
    expect(resolveJobSchedule({ kind: 'delay', delayMinutes: 0 }, now)).to.equal(null);
    expect(resolveJobSchedule({ kind: 'delay', delayMinutes: 1.5 }, now)).to.equal(null);
    expect(resolveJobSchedule({ kind: 'delay', delayMinutes: JOB_MAX_DELAY_MINUTES + 1 }, now)).to.equal(null);
    expect(resolveJobSchedule({ kind: 'interval', unit: 'day', every: JOB_MAX_INTERVAL + 1 }, now)).to.equal(null);
  });

  it('reads a local date and time as one instant', () => {
    const resolved = resolveJobSchedule({ kind: 'once', at: '2026-05-04T09:30' }, at('00:00'));
    expect(resolved).to.deep.equal({ kind: 'once', at: new Date(local(4, 9, 30)).toISOString() });
    expect(resolveJobSchedule({ kind: 'once', at: 'not a date' }, at('00:00'))).to.equal(null);
  });

  it('reads a date that sits less than a minute in the past as due at once', () => {
    // A date field reads whole minutes, so the current minute may sit seconds in the past.
    const now = local(4, 9, 30) + 40_000;
    expect(resolveJobSchedule({ kind: 'once', at: '2026-05-04T09:30' }, now)).to.deep.equal({
      kind: 'once',
      at: new Date(now).toISOString(),
    });
    // A date a full minute past names no future fire.
    expect(resolveJobSchedule({ kind: 'once', at: '2026-05-04T09:30' }, local(4, 9, 31) + 1)).to.deep.equal({
      kind: 'once',
      at: new Date(local(4, 9, 30)).toISOString(),
    });
  });

  it('reads a schedule input and refuses a wrong shape', () => {
    expect(readJobScheduleInput({ kind: 'delay', delayMinutes: 3 })).to.deep.equal({ kind: 'delay', delayMinutes: 3 });
    expect(readJobScheduleInput({ kind: 'delay', delayMinutes: 0 })).to.equal(null);
    expect(readJobScheduleInput({ kind: 'delay' })).to.equal(null);
    expect(readJobScheduleInput({ kind: 'interval', unit: 'day', every: 2 })).to.deep.equal({
      kind: 'interval',
      unit: 'day',
      every: 2,
    });
    expect(readJobScheduleInput({ kind: 'interval', unit: 'year', every: 2 })).to.equal(null);
    // A daily schedule without weekdays reads as every day.
    expect(readJobScheduleInput({ kind: 'daily', time: '09:00' })).to.deep.equal({ kind: 'daily', time: '09:00' });
    // A weekday list reads sorted, and each day once.
    expect(readJobScheduleInput({ kind: 'daily', time: '09:00', weekdays: [3, 1, 3] })).to.deep.equal({
      kind: 'daily',
      time: '09:00',
      weekdays: [1, 3],
    });
    expect(readJobScheduleInput({ kind: 'daily', time: '25:00' })).to.equal(null);
    expect(readJobScheduleInput({ kind: 'daily', time: '09:00', weekdays: [1, 7] })).to.equal(null);
    expect(readJobScheduleInput({ kind: 'cron', cron: '* * * * *' })).to.equal(null);
    expect(readJobScheduleInput('every day')).to.equal(null);
  });

  it('names a fire by its job and the instant it was due', () => {
    expect(jobRunId('job-1', at('09:00'))).to.equal(`job-1:${at('09:00')}`);
  });
});

describe('the stored job', () => {
  const stored = {
    id: 'job-1',
    title: 'Cleanup',
    schedule: { kind: 'daily', time: '09:00', weekdays: [] },
    enabled: true,
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
  };

  it('reads the defaults of an earlier shape', () => {
    expect(readJobRecord(stored)).to.deep.include({
      description: '',
      goal: '',
      goals: [],
      plan: [],
      category: '',
      workPath: null,
      nextRunAt: null,
      lastRunAt: null,
      runCount: 0,
      lastError: null,
      runs: [],
    });
  });

  it('refuses a damaged job', () => {
    expect(readJobRecord({ ...stored, schedule: { kind: 'once' } })).to.equal(null);
    expect(readJobRecord({ ...stored, schedule: { kind: 'interval', unit: 'minute', every: 0, anchorAt: stored.createdAt } })).to.equal(null);
    expect(readJobRecord({ ...stored, enabled: 'yes' })).to.equal(null);
    expect(readJobRecord({ ...stored, title: 7 })).to.equal(null);
    expect(readJobRecord({ ...stored, nextRunAt: 'soon' })).to.equal(null);
    expect(readJobRecord({ ...stored, runs: [{ id: 'job-1:1', scheduledAt: 'soon', state: 'fired' }] })).to.equal(null);
    expect(readJobRecord({ ...stored, runs: [{ id: 'job-1:1', scheduledAt: stored.createdAt, state: 'waiting' }] })).to.equal(null);
    expect(readJobRecord(null)).to.equal(null);
  });

  it('reads a run and its optional fields', () => {
    const job = readJobRecord({
      ...stored,
      runs: [
        { id: 'job-1:1', scheduledAt: stored.createdAt, state: 'skipped', reason: 'overlap', createdAt: stored.createdAt },
        { id: 'job-1:2', scheduledAt: stored.createdAt, state: 'fired', taskId: 'task-1', createdAt: stored.createdAt },
      ],
    });
    expect(job?.runs[0]).to.deep.equal({
      id: 'job-1:1',
      scheduledAt: stored.createdAt,
      state: 'skipped',
      reason: 'overlap',
      taskId: null,
      error: null,
      createdAt: stored.createdAt,
    });
    expect(job?.runs[1]).to.include({ state: 'fired', reason: null, taskId: 'task-1', error: null });
  });
});

describe('the job payload readers', () => {
  it('reads a create input, the way the worker hands the `input` field to it', () => {
    // The reader takes the inner input, like `readTaskCreatePayload`, and the worker passes `payload.input`.
    const input = readJobCreatePayload({
      title: '  Cleanup ',
      description: 'Clean the build folders.',
      schedule: { kind: 'delay', delayMinutes: 2 },
      goals: ['The build passes'],
      workPath: '   ',
      maxAsks: 0,
      timeoutMs: 90_000,
      priority: 8,
    });
    expect(input).to.deep.equal({
      title: 'Cleanup',
      description: 'Clean the build folders.',
      goal: '',
      schedule: { kind: 'delay', delayMinutes: 2 },
      maxTokens: null,
      maxTurns: null,
      timeoutMs: 90_000,
      maxAsks: 0,
      priority: 8,
      plan: [],
      goals: ['The build passes'],
      category: '',
      workPath: null,
    });
    // The caps and the priority an input leaves out read as no cap and as the default place.
    expect(readJobCreatePayload({ title: 'Cleanup', schedule: { kind: 'delay', delayMinutes: 2 } })).to.deep.include({
      maxTokens: null,
      maxAsks: null,
      priority: TASK_PRIORITY_DEFAULT,
    });
    expect(readJobCreatePayload({ title: '   ', schedule: { kind: 'delay', delayMinutes: 2 } })).to.equal(null);
    expect(readJobCreatePayload({ title: 'Cleanup', schedule: { kind: 'delay', delayMinutes: 0 } })).to.equal(null);
    expect(readJobCreatePayload({ title: 'Cleanup' })).to.equal(null);
    // A payload wrapper reads no input: the worker hands the reader the `input` field.
    expect(readJobCreatePayload({ input: { title: 'Cleanup', schedule: { kind: 'delay', delayMinutes: 2 } } })).to.equal(null);
    expect(readJobCreatePayload(null)).to.equal(null);
  });

  it('reads the enabled flag of one job', () => {
    expect(readJobEnabledPayload({ id: 'job-1', enabled: false })).to.deep.equal({ id: 'job-1', enabled: false });
    expect(readJobEnabledPayload({ id: 'job-1' })).to.equal(null);
    expect(readJobEnabledPayload({ id: 1, enabled: true })).to.equal(null);
  });
});
