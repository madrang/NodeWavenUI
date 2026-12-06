/**
 * The circuit breaker of one provider account. It counts the rounds that failed in a row, stops
 * every call for a cooldown once a spike trips it, and lets the calls through on probation after
 * the cooldown. A success closes it again, and a failure on probation reopens it at a longer
 * cooldown. The module stays free of platform dependencies and reads the clock through its
 * arguments, so every compile context breaks the same way and the specs drive the time.
 */

/** The states of one breaker. `half-open` means the cooldown passed and the calls go through on probation. */
export type BreakerState = 'closed' | 'open' | 'half-open';

/** The tunables of one breaker. */
export interface BreakerConfig {
  /** The rounds that failed in a row and trip the breaker. */
  readonly threshold: number;
  /** The first cooldown, in milliseconds. Every trip in a row doubles it, up to the maximum. */
  readonly cooldownMs: number;
  /** The longest cooldown, in milliseconds. */
  readonly maxCooldownMs: number;
}

/** The breaker of an account: three rounds in a row, a minute, and at most a quarter of an hour. */
export const BREAKER_DEFAULTS: BreakerConfig = { threshold: 3, cooldownMs: 60_000, maxCooldownMs: 15 * 60_000 };

/** What the rest of the app reads of one breaker. */
export interface BreakerView {
  readonly state: BreakerState;
  /** The rounds that failed in a row since the last success. */
  readonly failures: number;
  /** The trips in a row since the last success. Each one doubles the cooldown. */
  readonly trips: number;
  /** When an open breaker lets the calls through again, in epoch milliseconds. Null while the
   * breaker is closed or on probation. */
  readonly retryAt: number | null;
  /** The message of the last failed round. Null when no round failed. */
  readonly lastError: string | null;
}

/** Stops the calls of one account for a while after a spike of failures. */
export class CircuitBreaker {
  private readonly config: BreakerConfig;
  private state: BreakerState = 'closed';
  private failures = 0;
  private trips = 0;
  private retryAt: number | null = null;
  private lastError: string | null = null;
  /** Counts the changes of the view, so a holder tells a change from a repeat. */
  private changes = 0;

  /** @param config The tunables an absent field takes from the defaults. */
  constructor(config: Partial<BreakerConfig> = {}) {
    this.config = { ...BREAKER_DEFAULTS, ...config };
  }

  /** Reads the state of the breaker. */
  view(): BreakerView {
    return {
      state: this.state,
      failures: this.failures,
      trips: this.trips,
      retryAt: this.retryAt,
      lastError: this.lastError,
    };
  }

  /** Counts the changes of the view since the breaker was built. */
  changeCount(): number {
    return this.changes;
  }

  /**
   * True when a call may go out now. An open breaker whose cooldown passed goes on probation, and
   * the call counts as its first try.
   *
   * @param now The clock, in epoch milliseconds.
   */
  tryAcquire(now: number): boolean {
    // An open breaker refuses the call until its cooldown passes.
    return this.state !== 'open' || this.enterHalfOpen(now);
  }

  /**
   * Moves an open breaker whose cooldown passed onto probation, so the queue pump hears that the
   * account takes calls again.
   *
   * @param now The clock, in epoch milliseconds.
   * @returns True when the state changed.
   */
  poll(now: number): boolean {
    return this.state === 'open' ? this.enterHalfOpen(now) : false;
  }

  /**
   * Records a round that came back. A success on probation closes the breaker and ends the
   * doubling of the cooldowns.
   */
  recordSuccess(): void {
    if (this.state === 'half-open') {
      this.state = 'closed';
      this.retryAt = null;
      this.trips = 0;
      this.changes += 1;
    }
    if (this.failures > 0) {
      this.failures = 0;
      this.changes += 1;
    }
  }

  /**
   * Records a round that failed. The failures in a row trip a closed breaker at the threshold. A
   * failure on probation reopens the breaker, and each trip in a row doubles the cooldown up to
   * the maximum.
   *
   * @param now The clock, in epoch milliseconds.
   * @param message The message of the failed round.
   */
  recordFailure(now: number, message: string): void {
    this.failures += 1;
    this.lastError = message;
    this.changes += 1;
    if (this.state === 'half-open') {
      this.trips += 1;
      this.open(now);
      return;
    }
    if (this.state === 'closed' && this.failures >= this.config.threshold) {
      this.trips = 1;
      this.open(now);
    }
  }

  /** Opens the breaker for the cooldown of its next trip in a row. */
  private open(now: number): void {
    this.state = 'open';
    this.retryAt = now + Math.min(this.config.cooldownMs * 2 ** (this.trips - 1), this.config.maxCooldownMs);
    this.changes += 1;
  }

  /** Puts an open breaker on probation once its cooldown passed. True when the state changed. */
  private enterHalfOpen(now: number): boolean {
    // A retry time of zero is no retry time: the breaker holds one from the moment it opens.
    if (this.state !== 'open' || !this.retryAt || now < this.retryAt) {
      return false;
    }
    this.state = 'half-open';
    this.changes += 1;
    return true;
  }
}
