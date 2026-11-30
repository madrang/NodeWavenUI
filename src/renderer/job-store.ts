/**
 * The job store of the workspace page: the client side of the store that lives in the worker core.
 * It keeps a local cache fed by the `job.event` pushes, carries every action through the core
 * contract, and offers the interface the rail and the task board read. The jobs persist in the
 * workspace `jobs/` folder under the worker.
 */

import { readBridge, type NodeWavenBridge } from '../shared/bridge.js';
import { isRecord } from '../shared/records.js';
import type { JobCreateInput, JobRecord } from '../shared/jobs.js';

/** Reads one pushed or answered job state. Returns null on an invalid shape. */
function readJobState(value: unknown): readonly JobRecord[] | null {
  if (!isRecord(value) || !Array.isArray(value.jobs)) {
    return null;
  }
  return value.jobs as readonly JobRecord[];
}

/** The job store client of the workspace page. Every job lives in the worker core. */
export class JobStore {
  private readonly bridge: NodeWavenBridge | null;
  private records: readonly JobRecord[] = [];
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.bridge = readBridge();
    this.bridge?.workspace.onWorkspaceEvent('job.event', (payload) => {
      const records = readJobState(payload);
      if (records) {
        this.records = records;
        this.emit();
      }
    });
  }

  /** Reads every job into the cache. Call once at boot. */
  async load(): Promise<void> {
    const records = readJobState(await this.request('job.list'));
    if (records) {
      this.records = records;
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
    return [...this.records].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  /** Reads one job. */
  get(id: string): JobRecord | null {
    return this.records.find((record) => record.id === id) ?? null;
  }

  /**
   * Creates one job in the worker core. The core anchors the schedule at the instant it reads the
   * input, and the first fire joins the queue of the tasks.
   *
   * @param input The definition of the job: the brief, the caps, and the schedule.
   * @returns The job.
   */
  async create(input: JobCreateInput): Promise<JobRecord> {
    return (await this.request('job.create', { input })) as JobRecord;
  }

  /**
   * Pauses one job in the worker core, or resumes it.
   *
   * @param id The job id.
   * @param enabled True resumes the job, and false pauses it.
   * @returns The job, or null when the core holds none of that id.
   */
  async setEnabled(id: string, enabled: boolean): Promise<JobRecord | null> {
    return (await this.request('job.setEnabled', { id, enabled })) as JobRecord | null;
  }

  /**
   * Removes one job in the worker core, from memory and from the workspace folder. The records
   * its fires created stay.
   *
   * @param id The job id.
   */
  async remove(id: string): Promise<void> {
    await this.request('job.remove', { id });
  }

  /** Runs one core request of the job contract. */
  private async request(channel: string, payload?: unknown): Promise<unknown> {
    if (!this.bridge) {
      throw new Error('The job store needs the nodewavenui bridge of an app window.');
    }
    return this.bridge.core.request(channel, payload);
  }

  /** Fires every listener. */
  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
