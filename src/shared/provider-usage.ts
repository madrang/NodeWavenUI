/**
 * The allowance an account reports: the windows of its usage cycle, what remains in each one, and
 * when each one resets. A provider preset reads the answer of its usage endpoint into this shape,
 * the worker core polls the endpoints, the provider cards render the windows, and the task queue
 * holds new tasks while a window sits under the reserve of the account. The module stays free of
 * platform dependencies.
 */

/** One window of the usage cycle of an account. */
export interface UsageWindow {
  /** The short name of the window, for example `5 h`, `week`, or `month`. */
  readonly label: string;
  /** The allowance of the whole window, in credits. Null when the endpoint reports none. */
  readonly limit: number | null;
  /** What remains of the allowance, in credits. Zero when the endpoint reports a share alone. */
  readonly remaining: number;
  /** The share that remains, in percent of the allowance. The endpoint sets it when it reports
   * the share and hides the amounts. */
  readonly remainingPercent?: number;
  /** When the window resets, in epoch milliseconds. Null when the endpoint reports none. */
  readonly resetsAt: number | null;
}

/** The allowance of one account, the way its usage endpoint reports it. */
export interface ProviderUsage {
  readonly windows: readonly UsageWindow[];
  /** False when the account may not consume its API, whatever its windows hold. */
  readonly permitted: boolean;
}

/** The cycle settings of one account, kept on the account record. They name the facts its usage
 * endpoint does not report. */
export interface ProviderPlan {
  /** The day of the month the cycle restarts on, from 1 to 31. */
  readonly cycleDay?: number;
  /** The allowance of the cycle, in credits. */
  readonly allowance?: number;
  /** The share of each window, in percent, under which the account holds new tasks. */
  readonly reservePercent?: number;
}

/** Why the task queue waits on one account before it starts a task there. */
export type ProviderHold = 'tripped' | 'allowance';

/** The reserve of an account that sets none, in percent of each window. */
export const RESERVE_PERCENT_DEFAULT = 10;

/** Reads the reserve of one account, in percent of each window. An account that sets none keeps the default. */
export function reservePercentOf(plan: ProviderPlan | undefined): number {
  return plan?.reservePercent ?? RESERVE_PERCENT_DEFAULT;
}

/**
 * True when one usage window sits under the reserve of its account. A window with an allowance
 * sits under it when its remainder is under the reserve share of the allowance. A window that
 * reports a share alone sits under it when that share is under the reserve. A window that reports
 * neither sits under nothing, because nothing tells how low it is.
 *
 * @param window The usage window to read.
 * @param reservePercent The reserve of the account, in percent of each window.
 */
export function windowUnderReserve(window: UsageWindow, reservePercent: number): boolean {
  if (window.limit) {
    return window.remaining < (window.limit * reservePercent) / 100;
  }
  return typeof window.remainingPercent === 'number' && window.remainingPercent < reservePercent;
}

/**
 * Reads the window that holds new tasks on an account, or null when none does. A window holds
 * when it sits under the reserve of the account (`windowUnderReserve`). An account that may not
 * consume its API holds on its first window.
 *
 * @param usage The allowance the usage endpoint reported.
 * @param reservePercent The reserve of the account, in percent of each window.
 */
export function usageHold(usage: ProviderUsage, reservePercent: number): UsageWindow | null {
  if (!usage.permitted) {
    return usage.windows[0] ?? { label: 'account', limit: null, remaining: 0, resetsAt: null };
  }
  return usage.windows.find((window) => windowUnderReserve(window, reservePercent)) ?? null;
}

/**
 * Reads the moment the next monthly cycle starts: the first local midnight of the cycle day that
 * comes after now. The shorter months clamp the day to their end.
 *
 * @param cycleDay The day of the month the cycle restarts on, from 1 to 31.
 * @param now The clock, in epoch milliseconds.
 */
export function nextCycleStart(cycleDay: number, now: number): number {
  const current = new Date(now);
  const year = current.getFullYear();
  const month = current.getMonth();
  for (let ahead = 0; ahead <= 1; ahead += 1) {
    const lastDay = new Date(year, month + ahead + 1, 0).getDate();
    const start = new Date(year, month + ahead, Math.min(cycleDay, lastDay)).getTime();
    if (start > now) {
      return start;
    }
  }
  return now;
}
