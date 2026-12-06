/**
 * The Z.AI endpoints: the coding plan and the open platform, both OpenAI-compatible
 * (see the vault note `Z.AI/HTTP API.md`).
 * The dialect quirk: a thinking level rides the effort field beside the thinking flag, and the
 * endpoints answer `max` where the app vocabulary says high.
 * The usage endpoint reports the windows of a plan and their resets. It is undocumented: the
 * vault note holds its shape.
 */

import { asRecord } from '../records.js';
import type { ProviderUsage, UsageWindow } from '../provider-usage.js';
import type { ProviderPreset, ProviderUsageSource } from './index.js';

function zaiBeforeRequest(body: Record<string, unknown>): void {
  if (typeof body.reasoning_effort !== 'string') {
    return;
  }
  body.thinking = { type: 'enabled' };
  if (body.reasoning_effort === 'high') {
    body.reasoning_effort = 'max';
  }
}

/** The path of the usage endpoint. It hangs on the host of the endpoints, above the base URL of an account. */
const ZAI_USAGE_PATH = '/api/monitor/usage/quota/limit';

/** The limit types that supply the windows of a plan. A `TIME_LIMIT` row counts the calls of the
 * plan tools (search, reader, zread). No model call consumes it, so the reader leaves it out. */
const ZAI_WINDOW_TYPES: readonly string[] = ['TOKENS_LIMIT', 'CREDIT_LIMIT'];

/** The length of each unit code of a window: 3 counts hours, 5 months, and 6 weeks. */
const ZAI_UNIT_MS: Readonly<Record<number, number>> = { 3: 3_600_000, 5: 2_592_000_000, 6: 604_800_000 };

/** One row of the answer: the window of a plan, with the length that orders it beside the others. */
interface ZaiRead {
  readonly window: UsageWindow;
  readonly durationMs: number;
}

/** The amounts of one window. A row carries the cap and the remainder, or the share in use alone. */
type ZaiAmounts =
  { readonly limit: number; readonly remaining: number } |
  { readonly limit: null; readonly remaining: 0; readonly remainingPercent: number };

/** Reads the label of one window from its unit code and its length. */
function zaiWindowLabel(unit: number, length: number): string {
  if (unit === 3) {
    return `${length} h`;
  }
  if (unit === 6) {
    return 'week';
  }
  if (unit === 5) {
    return 'month';
  }
  return 'cycle';
}

/**
 * Reads the amounts of one row. With amounts, `usage` is the cap of the window and `currentValue`
 * the count in use, so the remainder is their difference, unless a `remaining` count rides along.
 * With the share alone, `percentage` is the share in use and the cap stays hidden. Null when the
 * row carries neither.
 */
function readZaiAmounts(record: Record<string, unknown>): ZaiAmounts | null {
  const limit = record.usage;
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    let remaining = Number.NaN;
    if (typeof record.remaining === 'number') {
      remaining = record.remaining;
    } else if (typeof record.currentValue === 'number') {
      remaining = limit - record.currentValue;
    }
    if (Number.isFinite(remaining)) {
      return { limit, remaining: Math.max(0, remaining) };
    }
  }
  const percentage = record.percentage;
  if (typeof percentage === 'number' && Number.isFinite(percentage)) {
    return { limit: null, remaining: 0, remainingPercent: Math.min(100, Math.max(0, 100 - percentage)) };
  }
  return null;
}

/**
 * Reads one row of the `limits` of the answer into a window of a plan (`readZaiAmounts`).
 * `nextResetTime` is the reset, in epoch milliseconds. Null when the row is no window of a plan or
 * carries no amounts and no share.
 */
function readZaiWindow(row: unknown): ZaiRead | null {
  const record = asRecord(row);
  if (!record || typeof record.type !== 'string' || !ZAI_WINDOW_TYPES.includes(record.type)) {
    return null;
  }
  const amounts = readZaiAmounts(record);
  if (!amounts) {
    return null;
  }
  const resetsAt = record.nextResetTime;
  const unit = typeof record.unit === 'number' ? record.unit : 0;
  const length = typeof record.number === 'number' && record.number > 0 ? record.number : 1;
  return {
    window: {
      label: zaiWindowLabel(unit, length),
      ...amounts,
      resetsAt: typeof resetsAt === 'number' && resetsAt > 0 ? resetsAt : null,
    },
    durationMs: (ZAI_UNIT_MS[unit] ?? 0) * length,
  };
}

/**
 * Reads the quota answer of Z.AI: the windows of the plan, the shortest first. A key with no
 * window of a plan reports no allowance and no failure. Null when the answer carries another shape,
 * or a window of a plan that the reader cannot read.
 */
function readZaiUsage(body: unknown): ProviderUsage | null {
  const top = asRecord(body);
  const limits = asRecord(top?.data)?.limits ?? top?.limits;
  if (!Array.isArray(limits)) {
    return null;
  }
  const reads: ZaiRead[] = [];
  let planWindows = 0;
  for (const row of limits) {
    const type = asRecord(row)?.type;
    if (typeof type === 'string' && ZAI_WINDOW_TYPES.includes(type)) {
      planWindows += 1;
    }
    const read = readZaiWindow(row);
    if (read) {
      reads.push(read);
    }
  }
  if (reads.length === 0) {
    // A row of a window of a plan that carries no amounts and no share is a shape this reader no
    // longer knows, so the read fails. No such row at all is a plan without a window.
    return planWindows === 0 ? { windows: [], permitted: true } : null;
  }
  reads.sort((left, right) => left.durationMs - right.durationMs);
  return {
    windows: reads.map((read) => read.window),
    permitted: true,
  };
}

const ZAI_USAGE: ProviderUsageSource = {
  url: (baseUrl) => {
    try {
      return new URL(baseUrl).origin + ZAI_USAGE_PATH;
    } catch {
      return null;
    }
  },
  read: readZaiUsage,
};

export const ZAI_CODING_PRESET: ProviderPreset = {
  id: 'zai-coding',
  label: 'Z.AI Coding Plan',
  baseUrl: 'https://api.z.ai/api/coding/paas/v4',
  beforeRequest: zaiBeforeRequest,
  usage: ZAI_USAGE,
};

export const ZAI_API_PRESET: ProviderPreset = {
  id: 'zai-api',
  label: 'Z.AI API',
  baseUrl: 'https://api.z.ai/api/paas/v4',
  beforeRequest: zaiBeforeRequest,
  usage: ZAI_USAGE,
};
