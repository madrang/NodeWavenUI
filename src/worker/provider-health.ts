/**
 * The health of the provider accounts of the workspace, held by the worker core. It keeps two
 * things per account. The circuit breaker trips an account after a spike of failed rounds: every
 * call on it fails at once for a cooldown, and the account takes calls again on probation when the
 * cooldown passes. The usage monitor reads the allowance of each account whose preset reports one,
 * so a card renders the windows of its cycle. The chat engine guards every provider call with the
 * breaker of its account, and the task queue pump starts no task on a tripped account or on one
 * that sits under its reserve. Every change reaches the listeners, so a surface renders the state
 * and the pump runs again when an account takes a task again.
 */

import { BREAKER_DEFAULTS, CircuitBreaker, type BreakerConfig, type BreakerView } from '../shared/circuit-breaker.js';
import { presetOfAccount } from '../shared/provider-presets/index.js';
import { reservePercentOf, usageHold, type ProviderHold, type ProviderUsage } from '../shared/provider-usage.js';
import type { CoreProviderState, CoreUsageReading } from '../shared/core-api.js';
import type { ProviderAccount } from '../shared/workspace.js';
import type { WorkspaceSettingsStore } from '../storage/settings-store.js';
import { ProviderError, type CompletionResult, type InferenceProvider } from '../providers/provider.js';
import { log } from './logger.js';

/** The answer of one usage request, as far as the monitor reads it. */
export interface UsageResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** Sends one usage request. The default is the fetch of the platform. */
export type UsageFetch = (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<UsageResponse>;

/** The dependencies the health builds from. */
export interface ProviderHealthDeps {
  /** The settings store of the workspace, which holds the provider registry. */
  readonly settings: WorkspaceSettingsStore;
  /** Sends one usage request. The default is the fetch of the platform. */
  readonly fetch?: UsageFetch;
  /** The interval of the usage monitor. The default is five minutes. */
  readonly refreshMs?: number;
  /** The clock, in epoch milliseconds. The default reads the system clock. */
  readonly now?: () => number;
  /** The tunables of the breakers. An absent field takes the default. */
  readonly breaker?: Partial<BreakerConfig>;
}

/** How long after the cooldown of a breaker its timer looks, so the clock never reads a moment early. */
const COOLDOWN_MARGIN_MS = 20;

/** The interval of the usage monitor. A reading that old still holds tasks. */
const USAGE_REFRESH_MS = 5 * 60_000;

/** The cap of one usage request, in milliseconds. */
const USAGE_TIMEOUT_MS = 10_000;

/** How long after its last read a reading stops holding tasks. */
const USAGE_STALE_MS = 2 * USAGE_REFRESH_MS;

/** How long after the reset of a window the monitor reads the usage again. */
const RESET_MARGIN_MS = 1000;

/** How long after the stale span of a reading its timer looks, so the clock never reads a moment early. */
const STALE_MARGIN_MS = 20;

/** The farthest reset the monitor arms a timer for. A farther one waits for the interval, because
 * a longer timer would overflow the clock of the platform. */
const RESET_ARM_LIMIT_MS = 24 * 60 * 60_000;

/** The statuses of the client that a retry can fix. Another answer of the client fails the same way again. */
const CLIENT_RETRY_STATUSES: readonly number[] = [408, 429];

/** The longest message of a failed round the breaker keeps, for the pill of a card and the log. */
const LAST_ERROR_LENGTH = 200;

/** Reads one account by the two fields its breaker messages name. */
type NamedAccount = Pick<ProviderAccount, 'id' | 'label'>;

/** One reading of the usage of an account, with what the last read made of it. */
interface UsageEntry {
  /** The allowance of the last read that came back. Null when none did. */
  readonly usage: ProviderUsage | null;
  /** The clock at the last read that came back. Zero before one. */
  readonly readAt: number;
  /** The reserve of the account, in percent of each window. */
  readonly reservePercent: number;
  /** The message of the last failed read. Null when the last read came back. */
  readonly error: string | null;
}

/** True when two readings tell the same thing to a surface or to the queue. */
function sameReading(left: UsageEntry | undefined, right: UsageEntry): boolean {
  return (
    !!left &&
    left.error === right.error &&
    left.reservePercent === right.reservePercent &&
    JSON.stringify(left.usage) === JSON.stringify(right.usage)
  );
}

/**
 * True when a failed round speaks against its account: a network failure, an invalid body, or a
 * status a retry can fix. False for the answer of a client that a retry cannot fix, such as a wrong
 * model or a revoked key. That request fails again, and the account still serves the other calls.
 *
 * @param error The error the provider threw.
 */
function failureSpeaksForAccount(error: unknown): boolean {
  const status = error instanceof ProviderError ? error.status : undefined;
  return typeof status !== 'number' || !(status >= 400 && status < 500) || CLIENT_RETRY_STATUSES.includes(status);
}

/**
 * Reads the message of one failure on one line, cut to the length the pill of a card and the log
 * line carry. The message of a status answer carries the whole body of that answer.
 *
 * @param error The error the provider threw.
 */
function failureMessage(error: unknown): string {
  const line = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
  return line.length > LAST_ERROR_LENGTH ? `${line.slice(0, LAST_ERROR_LENGTH - 1)}…` : line;
}

/** Keeps the breaker and the usage reading of every provider account, and tells the rest of the core what holds a task. */
export class ProviderHealth {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly readings = new Map<string, UsageEntry>();
  /** The base URL and the API key of each account, as the last read of the registry saw them. */
  private readonly endpoints = new Map<string, string>();
  /** The timers that put an open breaker on probation when its cooldown passes. */
  private readonly cooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The interval of the usage monitor, and the one-shot timer of the next reset of a window. */
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private resetTimer: ReturnType<typeof setTimeout> | null = null;
  /** The one-shot timer of the moment the next fresh reading goes stale. */
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  /** The read of every account that runs, so a second call joins it instead of reading twice. */
  private reading: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly deps: ProviderHealthDeps;
  private readonly fetchUsage: UsageFetch;
  private readonly refreshMs: number;
  private readonly now: () => number;
  private readonly config: BreakerConfig;

  /** @param deps The settings store, the request sender, the clock, and the tunables. */
  constructor(deps: ProviderHealthDeps) {
    this.deps = deps;
    this.fetchUsage = deps.fetch ?? ((url, headers, signal) => fetch(url, { headers, signal }));
    this.refreshMs = deps.refreshMs ?? USAGE_REFRESH_MS;
    this.now = deps.now ?? ((): number => Date.now());
    this.config = { ...BREAKER_DEFAULTS, ...(deps.breaker ?? {}) };
  }

  /** Starts the usage monitor: one read now, then one every interval, and one after each reset. */
  start(): void {
    if (this.refreshTimer) {
      return;
    }
    void this.refresh();
    const timer = setInterval(() => {
      void this.refresh();
    }, this.refreshMs);
    // The timer never keeps the process alive on its own.
    timer.unref();
    this.refreshTimer = timer;
  }

  /**
   * Reads the usage of every account whose preset reports one, and tells the listeners when a
   * reading changed. A read that fails keeps the reading before it and notes the failure.
   */
  refresh(): Promise<void> {
    if (!this.reading) {
      this.reading = this.readAll().finally(() => {
        this.reading = null;
      });
    }
    return this.reading;
  }

  /** Reads the allowance of one account, or null when the monitor never read it. An account whose
   * every read failed answers a reading without windows, and the message of the failure. */
  readingOf(accountId: string): CoreUsageReading | null {
    const entry = this.readings.get(accountId);
    if (!entry) {
      return null;
    }
    return {
      windows: entry.usage?.windows ?? [],
      permitted: entry.usage?.permitted ?? true,
      reservePercent: entry.reservePercent,
      readAt: entry.readAt,
      stale: this.stale(entry, this.now()),
      error: entry.error,
    };
  }

  /** Reads the health of every account of a list: its breaker, its allowance, and what holds a task on it. */
  states(accounts: readonly ProviderAccount[]): CoreProviderState[] {
    return accounts.map((account) => ({
      accountId: account.id,
      breaker: this.breakerView(account.id),
      usage: this.readingOf(account.id),
      hold: this.holdOf(account.id),
    }));
  }

  /** Reads the breaker of one account. An account that took no call yet reads as closed. */
  breakerView(accountId: string): BreakerView {
    return this.breakerOf(accountId).view();
  }

  /**
   * Why the task queue waits on one account, or null when a task may start there. A tripped
   * account waits until the cooldown of its breaker passes. An account waits on its allowance while
   * a window sits under its reserve, or while it may not consume its API. A reading that failed or
   * sat too long ago holds nothing.
   */
  holdOf(accountId: string): ProviderHold | null {
    const breaker = this.breakers.get(accountId);
    if (breaker?.view().state === 'open') {
      return 'tripped';
    }
    const entry = this.readings.get(accountId);
    if (entry?.usage && !this.stale(entry, this.now()) && usageHold(entry.usage, entry.reservePercent)) {
      return 'allowance';
    }
    return null;
  }

  /** True when a reading sat too long ago to hold a task: it never came back, or its last read is past the stale span. */
  private stale(entry: UsageEntry | undefined, now: number): boolean {
    return !entry?.readAt || now - entry.readAt > USAGE_STALE_MS;
  }

  /**
   * The milliseconds until a tripped account takes calls again. Zero when the account is closed
   * or already on probation.
   */
  retryIn(accountId: string): number {
    const view = this.breakerView(accountId);
    return view.state === 'open' && view.retryAt ? Math.max(0, view.retryAt - this.now()) : 0;
  }

  /**
   * Wraps one provider in the breaker of its account. A call on a tripped account fails at once
   * with the message that names the cooldown. A call that fails counts against the account when the
   * failure speaks for it (`failureSpeaksForAccount`), and a call that comes back closes it again.
   * A call the user aborted counts neither way.
   *
   * @param account The account the provider calls.
   * @param provider The provider the engine built for the account.
   * @returns The provider the engine calls instead.
   */
  guard(account: NamedAccount, provider: InferenceProvider): InferenceProvider {
    const breaker = this.breakerOf(account.id);
    return {
      id: provider.id,
      complete: async (request) => {
        if (!breaker.tryAcquire(this.now())) {
          throw new ProviderError(this.trippedMessage(account, breaker.view()));
        }
        let result: CompletionResult;
        try {
          result = await provider.complete(request);
        } catch (error) {
          // A call the user aborted counts neither way, and the answer of a client that a retry
          // cannot fix says nothing about the account.
          if (!request.signal?.aborted && failureSpeaksForAccount(error)) {
            this.touch(account.id, () => breaker.recordFailure(this.now(), failureMessage(error)));
          }
          throw error;
        }
        this.touch(account.id, () => breaker.recordSuccess());
        return result;
      },
    };
  }

  /** Subscribes one listener to every change of a breaker or of a reading. Answers the end of the subscription. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Reads the usage of every account of the registry. An account whose base URL or API key changed
   * starts over (`syncAccounts`). The call never throws: a registry that fails to read logs its
   * failure and reads nothing. */
  private async readAll(): Promise<void> {
    let registry;
    try {
      registry = await this.deps.settings.loadProviderRegistry();
    } catch (error) {
      log.worker.providers.warning(`the provider registry could not be read for its usage: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.syncAccounts(registry.accounts);
    const now = this.now();
    let changed = false;
    const alive = new Set<string>();
    await Promise.all(
      registry.accounts.map(async (account) => {
        // An account with no usage reader, or with no key, reports nothing.
        const source = presetOfAccount(account)?.usage;
        const url = source && account.apiKey ? source.url(account.baseUrl) : null;
        if (!source || !url) {
          return;
        }
        alive.add(account.id);
        const previous = this.readings.get(account.id);
        let usage: ProviderUsage | null = null;
        let error: string | null = null;
        try {
          usage = source.read(await this.readUrl(url, account.apiKey), account.plan, now);
          if (!usage) {
            throw new Error('the answer carries no allowance');
          }
        } catch (failure) {
          error = failure instanceof Error ? failure.message : String(failure);
          // Every failed read logs once: the same failure on the next read stays quiet.
          if (previous?.error !== error) {
            log.worker.providers.warning(`the usage of provider "${account.label}" could not be read: ${error}`);
          }
        }
        const entry: UsageEntry = {
          usage: usage ?? previous?.usage ?? null,
          readAt: usage ? now : previous?.readAt ?? 0,
          reservePercent: reservePercentOf(account.plan),
          error,
        };
        this.readings.set(account.id, entry);
        if (!sameReading(previous, entry)) {
          changed = true;
        }
      }),
    );
    // An account that left the registry drops its reading.
    for (const accountId of this.readings.keys()) {
      if (!alive.has(accountId)) {
        this.readings.delete(accountId);
        changed = true;
      }
    }
    this.armReset();
    this.armStale();
    if (changed) {
      this.changed();
    }
  }

  /** Sends one usage request under the cap, and reads the body of its answer. */
  private async readUrl(url: string, apiKey: string): Promise<unknown> {
    const response = await this.fetchUsage(
      url,
      { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      AbortSignal.timeout(USAGE_TIMEOUT_MS),
    );
    if (!response.ok) {
      throw new Error(`the usage endpoint answered HTTP ${response.status}`);
    }
    return response.json();
  }

  /** Arms the one-shot timer that reads the usage again after the next reset of a window. */
  private armReset(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
    const now = this.now();
    let next = Number.POSITIVE_INFINITY;
    for (const entry of this.readings.values()) {
      for (const window of entry.usage?.windows ?? []) {
        if (window.resetsAt && window.resetsAt > now && window.resetsAt < next) {
          next = window.resetsAt;
        }
      }
    }
    const wait = next - now;
    if (wait > RESET_ARM_LIMIT_MS) {
      return;
    }
    const timer = setTimeout(() => {
      this.resetTimer = null;
      void this.refresh();
    }, wait + RESET_MARGIN_MS);
    // The timer never keeps the process alive on its own.
    timer.unref();
    this.resetTimer = timer;
  }

  /** Arms the one-shot timer that tells the listeners when the next fresh reading goes stale. A
   * stale reading holds no task, so that moment lifts the hold the reading placed. */
  private armStale(): void {
    if (this.staleTimer) {
      clearTimeout(this.staleTimer);
      this.staleTimer = null;
    }
    const now = this.now();
    let next = Number.POSITIVE_INFINITY;
    for (const entry of this.readings.values()) {
      if (entry.readAt && !this.stale(entry, now) && entry.readAt + USAGE_STALE_MS < next) {
        next = entry.readAt + USAGE_STALE_MS;
      }
    }
    if (!Number.isFinite(next)) {
      return;
    }
    const timer = setTimeout(() => {
      this.staleTimer = null;
      this.changed();
    }, Math.max(0, next - now) + STALE_MARGIN_MS);
    // The timer never keeps the process alive on its own.
    timer.unref();
    this.staleTimer = timer;
  }

  /**
   * Reads the base URL and the API key of every account of the registry against the last read. An
   * account whose base URL or API key changed starts over: `resetBreaker` closes its breaker, and
   * its reading drops, so the read of this registry shows the new endpoint or key alone. A user
   * who fixes a down endpoint or a wrong key waits for no cooldown of the old one. An account that
   * left the registry drops its entry.
   *
   * @param accounts The accounts of the registry as it reads now.
   */
  private syncAccounts(accounts: readonly ProviderAccount[]): void {
    const alive = new Set<string>();
    for (const account of accounts) {
      alive.add(account.id);
      const endpoint = JSON.stringify([account.baseUrl, account.apiKey]);
      const previous = this.endpoints.get(account.id);
      this.endpoints.set(account.id, endpoint);
      if (previous && previous !== endpoint) {
        // The reading belongs to the endpoint and the key it read: a failed read of the new ones
        // shows the failure alone.
        this.readings.delete(account.id);
        this.resetBreaker(account.id);
      }
    }
    for (const accountId of this.endpoints.keys()) {
      if (!alive.has(accountId)) {
        this.endpoints.delete(accountId);
      }
    }
  }

  /** Closes the breaker of one account and ends its cooldown. The account takes calls at once, and
   * the listeners hear that its hold lifted. */
  private resetBreaker(accountId: string): void {
    const timer = this.cooldownTimers.get(accountId);
    if (timer) {
      clearTimeout(timer);
      this.cooldownTimers.delete(accountId);
    }
    if (this.breakers.delete(accountId)) {
      log.worker.providers.info(`provider "${accountId}" starts over: its endpoint or its key changed.`);
      this.changed();
    }
  }

  /** Reads the breaker of one account, and builds it on the first read. */
  private breakerOf(accountId: string): CircuitBreaker {
    let breaker = this.breakers.get(accountId);
    if (!breaker) {
      breaker = new CircuitBreaker(this.config);
      this.breakers.set(accountId, breaker);
    }
    return breaker;
  }

  /** Records one outcome on the breaker of an account, arms the cooldown of a trip, and tells the listeners. */
  private touch(accountId: string, record: () => void): void {
    const breaker = this.breakerOf(accountId);
    const before = breaker.changeCount();
    record();
    if (breaker.changeCount() === before) {
      return;
    }
    const view = breaker.view();
    if (view.state === 'open') {
      this.armCooldown(accountId, breaker);
      log.worker.providers.warning(`provider "${accountId}" is tripped: ${view.lastError ?? 'a round failed'}.`);
    }
    this.changed();
  }

  /** Arms the timer that puts an open breaker on probation when its cooldown passes. */
  private armCooldown(accountId: string, breaker: CircuitBreaker): void {
    const previous = this.cooldownTimers.get(accountId);
    if (previous) {
      clearTimeout(previous);
    }
    const view = breaker.view();
    const timer = setTimeout(() => {
      this.cooldownTimers.delete(accountId);
      if (breaker.poll(this.now())) {
        log.worker.providers.info(`provider "${accountId}" takes calls again on probation.`);
        this.changed();
      }
    }, Math.max(0, (view.retryAt ?? 0) - this.now()) + COOLDOWN_MARGIN_MS);
    // The timer never keeps the process alive on its own.
    timer.unref();
    this.cooldownTimers.set(accountId, timer);
  }

  /** The message a call on a tripped account fails with. */
  private trippedMessage(account: NamedAccount, view: BreakerView): string {
    const at = view.retryAt ? new Date(view.retryAt).toLocaleTimeString() : 'a later moment';
    return `Provider "${account.label}" is tripped: it failed ${view.failures} rounds in a row. It lets calls through again at ${at}.`;
  }

  /** Tells every listener that a breaker or a reading changed. */
  private changed(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
