/**
 * Specs for the job store and the job scheduler: a job anchors at its creation and persists across
 * a reload, the ledger takes a fire before its record exists, a late fire skips, a fire over a
 * living record skips, a fire that cannot create its record fails, and a reload ends the fire the
 * app stopped on the way.
 */

import { expect } from 'chai';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INTERRUPTED_FIRE, JobStore } from '../../dist/worker/job-store.js';
import { JobScheduler } from '../../dist/worker/job-scheduler.js';
import { TaskStore } from '../../dist/worker/task-store.js';
import { TASK_PRIORITY_DEFAULT } from '../../dist/shared/tasks.js';
import {
  JOB_MISFIRE_GRACE_MS,
  JOB_RUN_HISTORY,
  jobRunId,
  type JobCreateInput,
  type JobScheduleInput,
} from '../../dist/shared/jobs.js';

const MINUTE = 60_000;

/** The instant the specs start from: the first of May 2026, 11:46 UTC. */
const START = Date.parse('2026-05-01T11:46:00.000Z');

/** Reads the instants of the test day in UTC. */
const at = (clock: string): string => `2026-05-01T${clock}:00.000Z`;

/** The input of one job of the test: a brief, no cap, and a schedule. */
function input(schedule: JobScheduleInput, extra: Partial<JobCreateInput> = {}): JobCreateInput {
  return {
    title: 'Cleanup',
    description: 'Clean the build folders.',
    goal: '',
    goals: [],
    plan: [],
    category: '',
    maxTokens: null,
    maxTurns: null,
    timeoutMs: null,
    maxAsks: null,
    priority: TASK_PRIORITY_DEFAULT,
    schedule,
    workPath: null,
    ...extra,
  };
}

describe('the job store', () => {
  let root: string;
  let jobs: JobStore;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nvjobs-'));
    jobs = new JobStore(root);
    await jobs.load();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('anchors a job at its creation, and reads it after a reload', async () => {
    const job = await jobs.create(input({ kind: 'interval', unit: 'minute', every: 10 }), START);
    expect(job).to.deep.include({ enabled: true, runCount: 0, lastRunAt: null, lastError: null, runs: [] });
    expect(job.nextRunAt).to.equal(at('11:56'));
    const reloaded = new JobStore(root);
    await reloaded.load();
    expect(reloaded.get(job.id)?.schedule).to.deep.equal(job.schedule);
    expect(reloaded.get(job.id)?.nextRunAt).to.equal(at('11:56'));
    expect(readdirSync(join(root, 'jobs'))).to.deep.equal([`job-${job.id}.json`]);
    // The list reads newest first.
    const later = await jobs.create(input({ kind: 'delay', delayMinutes: 1 }), START + MINUTE);
    expect(jobs.list().map((candidate) => candidate.id)).to.deep.equal([later.id, job.id]);
  });

  it('reads the jobs whose fire is due at one instant, the earliest first', async () => {
    const first = await jobs.create(input({ kind: 'delay', delayMinutes: 5 }), START);
    const second = await jobs.create(input({ kind: 'delay', delayMinutes: 2 }), START);
    await jobs.create(input({ kind: 'delay', delayMinutes: 30 }), START);
    const paused = await jobs.create(input({ kind: 'delay', delayMinutes: 1 }), START);
    await jobs.setEnabled(paused.id, false, START);
    expect(jobs.due(START + 10 * MINUTE).map((candidate) => candidate.id)).to.deep.equal([second.id, first.id]);
    expect(jobs.due(START)).to.deep.equal([]);
  });

  it('refuses a schedule that holds no future fire', async () => {
    let message = '';
    try {
      await jobs.create(input({ kind: 'once', at: '2020-01-01T00:00' }), START);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).to.equal('The schedule of the job holds no future fire.');
    expect(jobs.list()).to.deep.equal([]);
  });

  it('creates a job of a date that sits in the current minute, and the date reads as due at once', async () => {
    // A date field reads whole minutes, so the date of the current minute sits seconds in the past.
    const now = new Date('2026-05-04T09:30:40.000Z');
    const pad = (value: number): string => String(value).padStart(2, '0');
    const local = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const job = await jobs.create(input({ kind: 'once', at: local }), now.getTime());
    expect(job.schedule).to.deep.equal({ kind: 'once', at: now.toISOString() });
    // The instant of the call reads as due, so the next pass fires the job.
    expect(job.nextRunAt).to.equal(now.toISOString());
    expect(jobs.due(now.getTime())).to.deep.equal([job]);
  });

  it('resolves the work folder of a job at its create, and refuses one no task works in', async () => {
    const tasks = new TaskStore(root);
    await tasks.load();
    tasks.setPathRulesReader(async () => [{ path: 'docs', name: 'Docs', mode: 'allow' }]);
    mkdirSync(join(root, 'docs'));
    jobs.setWorkPathResolver((folder) => tasks.resolveWorkPath(folder));
    const job = await jobs.create(input({ kind: 'delay', delayMinutes: 5 }, { workPath: 'Docs' }), START);
    // The job holds the absolute folder, and each fire checks it again.
    expect(job.workPath).to.equal(join(root, 'docs'));
    let message = '';
    try {
      await jobs.create(input({ kind: 'delay', delayMinutes: 5 }, { workPath: 'no-such-known-path' }), START);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).to.contain('names no known path');
    expect(jobs.list()).to.deep.equal([job]);
  });

  it('pauses a job and keeps its next fire, resumes it, and removes it', async () => {
    const job = await jobs.create(input({ kind: 'interval', unit: 'minute', every: 10 }), START);
    const paused = await jobs.setEnabled(job.id, false, START + MINUTE);
    expect(paused).to.include({ enabled: false, nextRunAt: at('11:56') });
    expect(jobs.due(START + MINUTE)).to.deep.equal([]);
    expect(await jobs.setEnabled('no-such-job', true)).to.equal(null);
    expect((await jobs.setEnabled(job.id, true, START + 2 * MINUTE))?.enabled).to.equal(true);
    await jobs.remove(job.id);
    expect(jobs.list()).to.deep.equal([]);
    expect(readdirSync(join(root, 'jobs'))).to.deep.equal([]);
    // The removal of a job that is not there changes nothing.
    await jobs.remove(job.id);
  });

  it('keeps the ledger of a job within the run history', async () => {
    const job = await jobs.create(input({ kind: 'interval', unit: 'minute', every: 10 }), START);
    for (let index = 1; index <= JOB_RUN_HISTORY + 3; index += 1) {
      const stamp = at('11:56');
      await jobs.settle(
        job.id,
        { id: `${job.id}:${index}`, scheduledAt: stamp, state: 'skipped', reason: 'missed', taskId: null, error: null, createdAt: stamp },
        START + (index + 1) * 10 * MINUTE,
        START,
      );
    }
    expect(jobs.get(job.id)?.runs).to.have.lengthOf(JOB_RUN_HISTORY);
    expect(jobs.get(job.id)?.runs[0]?.id).to.equal(`${job.id}:4`);
    // A settlement of a job that is not there changes nothing.
    expect(await jobs.settle('no-such-job', { id: 'x:1', scheduledAt: at('11:56'), state: 'skipped', reason: 'missed', taskId: null, error: null, createdAt: at('11:56') }, null, START)).to.equal(null);
  });

  it('drops a damaged file and a file of another name', async () => {
    const file = (id: string): string => join(root, 'jobs', `job-${id}.json`);
    const stored = { id: 'first', title: 'First', description: '', goal: '', goals: [], plan: [], category: '', schedule: { kind: 'daily', time: '09:00', weekdays: [] }, workPath: null, enabled: true, nextRunAt: null, lastRunAt: null, runCount: 0, lastError: null, runs: [], createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z' };
    writeFileSync(file('first'), JSON.stringify(stored));
    writeFileSync(file('second'), JSON.stringify({ ...stored, id: 'other-id' }));
    writeFileSync(file('third'), '{ not json');
    writeFileSync(join(root, 'jobs', 'notes.txt'), 'not a job');
    const store = new JobStore(root);
    await store.load();
    expect(store.list().map((candidate) => candidate.id)).to.deep.equal(['first']);
  });

  it('ends a fire the app stopped on the way', async () => {
    const stored = { kind: 'job', id: 'stopped', title: 'Stopped', description: '', goal: '', goals: [], plan: [], category: '', schedule: { kind: 'once', at: '2026-05-01T11:56:00.000Z' }, workPath: null, enabled: true, nextRunAt: null, lastRunAt: null, runCount: 0, lastError: null, runs: [
      { id: 'stopped:1', scheduledAt: '2026-05-01T11:56:00.000Z', state: 'fired', reason: null, taskId: null, error: null, createdAt: '2026-05-01T11:56:00.000Z' },
      { id: 'stopped:0', scheduledAt: '2026-05-01T11:50:00.000Z', state: 'skipped', reason: 'overlap', taskId: null, error: null, createdAt: '2026-05-01T11:50:00.000Z' },
    ], createdAt: '2026-05-01T11:40:00.000Z', updatedAt: '2026-05-01T11:56:00.000Z' };
    writeFileSync(join(root, 'jobs', 'job-stopped.json'), JSON.stringify(stored));
    const store = new JobStore(root);
    await store.load();
    expect(store.get('stopped')?.runs[0]).to.include({ state: 'failed', error: INTERRUPTED_FIRE, taskId: null });
    expect(store.get('stopped')?.runs[1]).to.include({ state: 'skipped', reason: 'overlap' });
    expect(store.get('stopped')).to.include({ lastError: INTERRUPTED_FIRE, runCount: 0 });
    // The repair reached the file.
    const again = new JobStore(root);
    await again.load();
    expect(again.get('stopped')?.runs[0]?.state).to.equal('failed');
  });
});

describe('the job scheduler', () => {
  let root: string;
  let jobs: JobStore;
  let tasks: TaskStore;
  let scheduler: JobScheduler;
  let pumps: number;
  let now: number;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nvschedule-'));
    jobs = new JobStore(root);
    await jobs.load();
    tasks = new TaskStore(root);
    await tasks.load();
    pumps = 0;
    now = START;
    scheduler = new JobScheduler({
      jobs,
      tasks,
      pump: () => {
        pumps += 1;
      },
      now: () => now,
      // A spec prints nothing: the lines of the scheduler stay out of the report.
      log: () => {},
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('fires a due job: the ledger takes the fire, and one record joins the queue', async () => {
    const job = await jobs.create(
      input(
        { kind: 'interval', unit: 'minute', every: 10 },
        { goals: ['The build passes'], plan: ['List the folders'], maxAsks: 0, timeoutMs: 60_000, priority: 9 },
      ),
      now,
    );
    now = START + 10 * MINUTE;
    await scheduler.tick();
    const runs = jobs.get(job.id)?.runs ?? [];
    expect(runs).to.have.lengthOf(1);
    expect(runs[0]).to.include({ id: jobRunId(job.id, now), state: 'fired', reason: null, error: null });
    const record = tasks.get(runs[0]?.taskId ?? '')!;
    // The record takes the brief, the caps, and the place of the job.
    expect(record).to.include({
      title: 'Cleanup',
      description: 'Clean the build folders.',
      status: 'queued',
      dispatchMode: 'new-session',
      origin: 'user',
      maxAsks: 0,
      timeoutMs: 60_000,
      priority: 9,
    });
    expect(record.goals.map((goal) => goal.text)).to.deep.equal(['The build passes']);
    expect(record.plan.map((step) => step.text)).to.deep.equal(['List the folders']);
    expect(jobs.get(job.id)).to.include({ runCount: 1, lastRunAt: at('11:56'), lastError: null });
    // The next fire counts from the anchor, and the pass ended with the queue pump.
    expect(jobs.get(job.id)?.nextRunAt).to.equal(at('12:06'));
    expect(pumps).to.equal(1);
    // A second pass at the same instant creates nothing.
    await scheduler.tick();
    expect(tasks.list()).to.have.lengthOf(1);
  });

  it('skips a fire later than the grace, and a job of one fire ends with it', async () => {
    const job = await jobs.create(input({ kind: 'delay', delayMinutes: 5 }), now);
    now = START + 5 * MINUTE + JOB_MISFIRE_GRACE_MS + 1;
    await scheduler.tick();
    expect(jobs.get(job.id)?.runs[0]).to.include({ state: 'skipped', reason: 'missed', taskId: null });
    expect(jobs.get(job.id)).to.include({ nextRunAt: null, runCount: 0, lastRunAt: null });
    expect(tasks.list()).to.deep.equal([]);
  });

  it('fires a job of one delay inside the grace', async () => {
    const job = await jobs.create(input({ kind: 'delay', delayMinutes: 5 }), now);
    now = START + 5 * MINUTE + JOB_MISFIRE_GRACE_MS;
    await scheduler.tick();
    expect(jobs.get(job.id)?.runs[0]).to.include({ state: 'fired' });
    expect(tasks.list()).to.have.lengthOf(1);
    expect(jobs.get(job.id)?.nextRunAt).to.equal(null);
  });

  it('skips a fire that comes while the record of an earlier fire still lives', async () => {
    const job = await jobs.create(input({ kind: 'interval', unit: 'minute', every: 10 }), now);
    now = START + 10 * MINUTE;
    await scheduler.tick();
    now = START + 20 * MINUTE;
    await scheduler.tick();
    const runs = jobs.get(job.id)?.runs ?? [];
    expect(runs.map((run) => run.state)).to.deep.equal(['fired', 'skipped']);
    expect(runs[1]).to.include({ reason: 'overlap', taskId: null });
    expect(tasks.list()).to.have.lengthOf(1);
    expect(jobs.get(job.id)?.runCount).to.equal(1);
    // The record settles: the next fire creates its own.
    await tasks.cancel(runs[0]?.taskId ?? '', null);
    now = START + 30 * MINUTE;
    await scheduler.tick();
    expect(tasks.list()).to.have.lengthOf(2);
    expect(jobs.get(job.id)?.runs[2]).to.include({ state: 'fired' });
  });

  it('ends a fire as failed when the record cannot be created', async () => {
    const job = await jobs.create(input({ kind: 'delay', delayMinutes: 1 }, { workPath: 'no-such-known-path' }), now);
    now = START + MINUTE;
    await scheduler.tick();
    expect(jobs.get(job.id)?.runs[0]).to.include({ state: 'failed', taskId: null });
    expect(jobs.get(job.id)?.lastError).to.contain('names no known path');
    expect(jobs.get(job.id)).to.include({ runCount: 0, nextRunAt: null });
    expect(tasks.list()).to.deep.equal([]);
  });

  it('reads no paused job, and reads one that resumes', async () => {
    const job = await jobs.create(input({ kind: 'interval', unit: 'minute', every: 10 }), now);
    await jobs.setEnabled(job.id, false, now);
    now = START + 10 * MINUTE;
    await scheduler.tick();
    expect(jobs.get(job.id)?.runs).to.deep.equal([]);
    // The resume lands inside the grace of the due fire, so the fire runs.
    await jobs.setEnabled(job.id, true, now);
    await scheduler.tick();
    expect(jobs.get(job.id)?.runs).to.have.lengthOf(1);
    expect(jobs.get(job.id)?.runs[0]?.state).to.equal('fired');
  });

  it('settles the fires the app slept through at its first pass, and never stacks records', async () => {
    const job = await jobs.create(input({ kind: 'interval', unit: 'minute', every: 10 }), now);
    // The app comes back three hours later. The due fire is far past its grace.
    now = START + 3 * 60 * MINUTE;
    await scheduler.tick();
    expect(jobs.get(job.id)?.runs).to.have.lengthOf(1);
    expect(jobs.get(job.id)?.runs[0]).to.include({ state: 'skipped', reason: 'missed' });
    expect(tasks.list()).to.deep.equal([]);
    // The next fire is the next point of the anchor grid.
    expect(jobs.get(job.id)?.nextRunAt).to.equal(at('14:56'));
  });
});
