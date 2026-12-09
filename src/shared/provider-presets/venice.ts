/**
 * The Venice.AI endpoint: OpenAI-compatible chat completions on api.venice.ai
 * (see the vault note `Venice.AI/HTTP API.md`).
 * No dialect quirk today. The usage endpoint reports the bundled credits the key holds. It reports
 * neither the monthly refill nor the allowance of the plan, so the cycle settings of an account
 * name them, the way the AgentEliza cog keeps its cycle day.
 */

import { asRecord } from '../records.js';
import { nextCycleStart, type ProviderPlan, type ProviderUsage, type UsageWindow } from '../provider-usage.js';
import type { ProviderCatalogModel, ProviderModelsSource, ProviderPreset, ProviderUsageSource } from './index.js';

/** Reads a positive integer token limit from an untyped field, or undefined when absent or invalid. */
function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Reads the live text models list of Venice (`GET /models`). Each entry holds `model_spec` with
 * `availableContextTokens` (and top-level `context_length`), `maxCompletionTokens`, `name`,
 * `offline`, and `capabilities.supportsVision`. Non-text models drop out. Null on another body shape.
 */
function readVeniceModels(body: unknown): readonly ProviderCatalogModel[] | null {
  const rows = asRecord(body)?.data;
  if (!Array.isArray(rows)) {
    return null;
  }
  const models: ProviderCatalogModel[] = [];
  for (const row of rows) {
    const item = asRecord(row);
    if (!item || typeof item.id !== 'string' || item.id.length === 0) {
      continue;
    }
    if (typeof item.type === 'string' && item.type !== 'text') {
      continue;
    }
    const spec = asRecord(item.model_spec);
    const capabilities = asRecord(spec?.capabilities);
    const contextWindow = positiveInteger(spec?.availableContextTokens) ?? positiveInteger(item.context_length);
    const maxCompletionTokens = positiveInteger(spec?.maxCompletionTokens);
    const name = typeof spec?.name === 'string' && spec.name.length > 0 ? spec.name : undefined;
    models.push({
      id: item.id,
      ...(name ? { name } : {}),
      vision: Boolean(capabilities?.supportsVision),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxCompletionTokens ? { maxCompletionTokens } : {}),
      ...(spec?.offline ? { offline: true } : {}),
    });
  }
  // The ids sort in plain character order, so the list reads the same on every locale.
  models.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return models;
}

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
  const permitted = typeof data?.accessPermitted === 'boolean' ? data.accessPermitted : true;
  return { windows: [window], permitted };
}

const VENICE_USAGE: ProviderUsageSource = {
  url: (baseUrl) => `${baseUrl.replace(/\/+$/, '')}/api_keys/rate_limits`,
  read: readVeniceUsage,
  needsCycle: true,
};

const VENICE_MODELS: ProviderModelsSource = {
  url: (baseUrl) => `${baseUrl.replace(/\/+$/, '')}/models`,
  public: true,
  read: readVeniceModels,
};

export const VENICE_PRESET: ProviderPreset = {
  id: 'venice',
  label: 'Venice.AI',
  baseUrl: 'https://api.venice.ai/api/v1',
  usage: VENICE_USAGE,
  models: VENICE_MODELS,
};
