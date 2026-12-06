/**
 * The Venice.AI endpoint: OpenAI-compatible chat completions on api.venice.ai
 * (see the vault note `Venice.AI/HTTP API.md`).
 * No dialect quirk today. The usage endpoint reports the bundled credits the key holds. It reports
 * neither the monthly refill nor the allowance of the plan, so the cycle settings of an account
 * name them, the way the AgentEliza cog keeps its cycle day.
 */

import { asRecord } from '../records.js';
import { nextCycleStart, type ProviderPlan, type ProviderUsage, type UsageWindow } from '../provider-usage.js';
import type { ProviderPreset, ProviderUsageSource } from './index.js';

/**
 * Reads the rate-limits answer of Venice. The balance rides under `data.balances.BUNDLED_CREDITS`
 * in dollars, and the credits count a hundred to a dollar. The window of the cycle exists only
 * when the account names both its cycle day and its allowance: the endpoint reports the refill of
 * the daily rate windows alone, not the one of the credits.
 */
function readVeniceUsage(body: unknown, plan: ProviderPlan | undefined, now: number): ProviderUsage | null {
  const data = asRecord(asRecord(body)?.data);
  const credits = asRecord(data?.balances)?.BUNDLED_CREDITS;
  if (typeof credits !== 'number' || !Number.isFinite(credits) || credits < 0) {
    return null;
  }
  const remaining = Math.round(credits * 100);
  let window: UsageWindow;
  if (plan?.allowance && plan.cycleDay) {
    window = { label: 'month', limit: plan.allowance, remaining, resetsAt: nextCycleStart(plan.cycleDay, now) };
  } else {
    window = { label: 'balance', limit: null, remaining, resetsAt: null };
  }
  return { windows: [window], permitted: data?.accessPermitted !== false };
}

const VENICE_USAGE: ProviderUsageSource = {
  url: (baseUrl) => `${baseUrl.replace(/\/+$/, '')}/api_keys/rate_limits`,
  read: readVeniceUsage,
  needsCycle: true,
};

export const VENICE_PRESET: ProviderPreset = {
  id: 'venice',
  label: 'Venice.AI',
  baseUrl: 'https://api.venice.ai/api/v1',
  usage: VENICE_USAGE,
};
