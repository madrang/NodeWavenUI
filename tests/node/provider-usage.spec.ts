/**
 * Specs for the provider usage: the gate rule reads the window that holds new tasks, the next
 * cycle start lands on the cycle day after now, the Venice reader reads the bundled credits and the
 * cycle the account names, the Z.AI reader reads the windows of the plan and no failure out of a
 * plan without a window, and the reader of an account record keeps the valid cycle settings alone.
 */

import { expect } from 'chai';
import { presetOfAccount } from '../../dist/shared/provider-presets/index.js';
import {
  nextCycleStart,
  RESERVE_PERCENT_DEFAULT,
  reservePercentOf,
  usageHold,
  windowUnderReserve,
  type ProviderUsage,
  type UsageWindow,
} from '../../dist/shared/provider-usage.js';
import { readProviderPlan, readProviderRegistry } from '../../dist/shared/workspace.js';

/** Reads one usage window of the specs. The reset is absent unless a spec names it. */
function windowOf(label: string, limit: number | null, remaining: number, resetsAt: number | null = null): UsageWindow {
  return { label, limit, remaining, resetsAt };
}

describe('the provider usage', () => {
  const usageOf = (windows: readonly UsageWindow[], permitted = true): ProviderUsage => ({ windows, permitted });

  it('reads the reserve of an account, and keeps the default for one that sets none', () => {
    expect(RESERVE_PERCENT_DEFAULT).to.equal(10);
    expect(reservePercentOf(undefined)).to.equal(10);
    expect(reservePercentOf({})).to.equal(10);
    // Zero turns the hold off for the account.
    expect(reservePercentOf({ reservePercent: 0 })).to.equal(0);
  });

  it('holds new tasks on a window that sits under the reserve share of its allowance', () => {
    const week = windowOf('week', 60_000, 31_000);
    const fiveHours = windowOf('5 h', 12_000, 7_400);
    expect(usageHold(usageOf([fiveHours, week]), 10)).to.equal(null);
    // 1,100 of 12,000 sits under ten percent.
    const low = windowOf('5 h', 12_000, 1_100);
    expect(usageHold(usageOf([low, week]), 10)).to.equal(low);
    // The reserve counts against each window alone: at sixty percent the week sits under it while
    // the short window keeps its share.
    expect(usageHold(usageOf([fiveHours, week]), 60)).to.equal(week);
  });

  it('holds new tasks on a window that reports a share alone, once that share sits under the reserve', () => {
    const fiveHours = { label: '5 h', limit: null, remaining: 0, remainingPercent: 97, resetsAt: null };
    const week = { label: 'week', limit: null, remaining: 0, remainingPercent: 9, resetsAt: null };
    expect(usageHold(usageOf([fiveHours]), 10)).to.equal(null);
    expect(usageHold(usageOf([fiveHours, week]), 10)).to.equal(week);
    // A spent window holds under any reserve above zero, and the amounts win over a stale share.
    const spent = { label: '5 h', limit: null, remaining: 0, remainingPercent: 0, resetsAt: null };
    expect(usageHold(usageOf([spent]), 10)).to.equal(spent);
    expect(windowUnderReserve(spent, 0)).to.equal(false);
    expect(windowUnderReserve({ ...spent, limit: 100, remaining: 50 }, 10)).to.equal(false);
  });

  it('holds nothing on a window without an allowance, and everything on an account that may not consume', () => {
    const balance = windowOf('balance', null, 40);
    expect(usageHold(usageOf([balance]), 10)).to.equal(null);
    expect(usageHold({ windows: [balance], permitted: false }, 10)).to.equal(balance);
    const empty = { label: 'account', limit: null, remaining: 0, resetsAt: null };
    expect(usageHold({ windows: [], permitted: false }, 10)).to.deep.equal(empty);
    expect(usageHold(usageOf([]), 10)).to.equal(null);
  });

  it('reads the cycle start on the cycle day after now, clamps the day to the end of a shorter month, and rolls the year', () => {
    // Local time: the 20th of January at noon. The cycle restarts on the 3rd.
    const january = new Date(2026, 0, 20, 12, 0, 0).getTime();
    expect(nextCycleStart(3, january)).to.equal(new Date(2026, 1, 3).getTime());
    // On the cycle day itself the next cycle starts a month later.
    const onTheDay = new Date(2026, 1, 3, 9, 0, 0).getTime();
    expect(nextCycleStart(3, onTheDay)).to.equal(new Date(2026, 2, 3).getTime());
    // The 31st reads the 28th of February, and the 29th on a leap year.
    expect(nextCycleStart(31, new Date(2026, 1, 1).getTime())).to.equal(new Date(2026, 1, 28).getTime());
    expect(nextCycleStart(31, new Date(2028, 1, 1).getTime())).to.equal(new Date(2028, 1, 29).getTime());
    // A cycle day past the 20th of December starts in the next year.
    expect(nextCycleStart(5, new Date(2026, 11, 20).getTime())).to.equal(new Date(2027, 0, 5).getTime());
  });

  describe('the Venice reader', () => {
    const reader = presetOfAccount({ baseUrl: 'https://api.venice.ai/api/v1' })?.usage;
    const body = {
      data: { accessPermitted: true, apiTier: { id: 'paid', isCharged: false }, balances: { USD: 12.5, DIEM: 0, BUNDLED_CREDITS: 184.37 } },
    };

    it('reads the bundled credits, a hundred to a dollar, and no cycle without the settings of the account', () => {
      const balance = { label: 'balance', limit: null, remaining: 18_437, resetsAt: null };
      expect(reader?.read(body, undefined, 0)).to.deep.equal({ windows: [balance], permitted: true });
    });

    it('reads the monthly cycle from the cycle day and the allowance of the account', () => {
      const now = new Date(2026, 0, 20).getTime();
      const month = { label: 'month', limit: 22_500, remaining: 18_437, resetsAt: new Date(2026, 1, 3).getTime() };
      expect(reader?.read(body, { cycleDay: 3, allowance: 22_500, reservePercent: 15 }, now)).to.deep.equal({
        windows: [month],
        permitted: true,
      });
      // One of the two settings alone names no cycle.
      expect(reader?.read(body, { cycleDay: 3 }, now)?.windows[0]).to.include({ label: 'balance' });
      expect(reader?.read(body, { allowance: 22_500 }, now)?.windows[0]).to.include({ label: 'balance' });
    });

    it('reads an account that may not consume, and no allowance out of a body that carries none', () => {
      const closed = { data: { accessPermitted: false, balances: { BUNDLED_CREDITS: 0 } } };
      expect(reader?.read(closed, undefined, 0)).to.deep.equal({
        windows: [{ label: 'balance', limit: null, remaining: 0, resetsAt: null }],
        permitted: false,
      });
      expect(reader?.read({ data: { balances: { USD: 3 } } }, undefined, 0)).to.equal(null);
      expect(reader?.read({ error: 'nope' }, undefined, 0)).to.equal(null);
      expect(reader?.read({ data: { balances: { BUNDLED_CREDITS: '12' } } }, undefined, 0)).to.equal(null);
      expect(reader?.read(null, undefined, 0)).to.equal(null);
    });

    it('builds the usage URL under the base URL, with or without a trailing slash', () => {
      const url = 'https://api.venice.ai/api/v1/api_keys/rate_limits';
      expect(reader?.url('https://api.venice.ai/api/v1')).to.equal(url);
      expect(reader?.url('https://api.venice.ai/api/v1/')).to.equal(url);
    });
  });

  describe('the Z.AI reader', () => {
    const reader = presetOfAccount({ baseUrl: 'https://api.z.ai/api/coding/paas/v4' })?.usage;
    const body = {
      data: {
        planName: 'Max',
        limits: [
          { type: 'TOKENS_LIMIT', currentValue: 31_000, usage: 60_000, percentage: 52, nextResetTime: 1_800_000_000_000, number: 1, unit: 6 },
          { type: 'TIME_LIMIT', currentValue: 5, usage: 100, percentage: 5, nextResetTime: 1_800_000_000_000, number: 1, unit: 3 },
          { type: 'TOKENS_LIMIT', currentValue: 4_600, usage: 12_000, percentage: 38, nextResetTime: 1_700_000_000_000, number: 5, unit: 3 },
        ],
      },
    };

    it('reads the windows of the plan, the shortest first, and leaves the lane of another service out', () => {
      expect(reader?.read(body, undefined, 0)).to.deep.equal({
        windows: [
          { label: '5 h', limit: 12_000, remaining: 7_400, resetsAt: 1_700_000_000_000 },
          { label: 'week', limit: 60_000, remaining: 29_000, resetsAt: 1_800_000_000_000 },
        ],
        permitted: true,
      });
    });

    it('reads a remaining count that rides along, clamps an overrun at zero, and drops a row with no cap', () => {
      const along = { data: { limits: [{ type: 'CREDIT_LIMIT', usage: 100, remaining: 25, nextResetTime: 5, number: 1, unit: 6 }] } };
      expect(reader?.read(along, undefined, 0)?.windows).to.deep.equal([
        { label: 'week', limit: 100, remaining: 25, resetsAt: 5 },
      ]);
      const overrun = { data: { limits: [{ type: 'TOKENS_LIMIT', usage: 100, currentValue: 130, number: 1, unit: 6 }] } };
      expect(reader?.read(overrun, undefined, 0)?.windows).to.deep.equal([
        { label: 'week', limit: 100, remaining: 0, resetsAt: null },
      ]);
      const noCap = {
        data: { limits: [{ type: 'TOKENS_LIMIT', currentValue: 1, number: 1, unit: 6 }, { type: 'TOKENS_LIMIT', usage: 0, currentValue: 1 }] },
      };
      expect(reader?.read(noCap, undefined, 0)).to.equal(null);
    });

    it('reads the share in use of a row that hides its cap, as the share that remains', () => {
      // The shape the endpoint answers for a coding plan key: the token windows carry the share in
      // use alone, and the monthly row counts the calls of the plan tools.
      const live = {
        code: 200,
        data: {
          limits: [
            { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 32, nextResetTime: 1_796_724_338_984 },
            { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 3, nextResetTime: 1_796_423_861_434 },
            {
              type: 'TIME_LIMIT',
              unit: 5,
              number: 1,
              usage: 4000,
              currentValue: 21,
              remaining: 3979,
              percentage: 1,
              nextResetTime: 1_797_386_467_984,
            },
          ],
          level: 'max',
        },
      };
      expect(reader?.read(live, undefined, 0)).to.deep.equal({
        windows: [
          { label: '5 h', limit: null, remaining: 0, remainingPercent: 97, resetsAt: 1_796_423_861_434 },
          { label: 'week', limit: null, remaining: 0, remainingPercent: 68, resetsAt: 1_796_724_338_984 },
        ],
        permitted: true,
      });
      // A share past the whole window clamps at nothing left.
      const over = { data: { limits: [{ type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 130 }] } };
      expect(reader?.read(over, undefined, 0)?.windows).to.deep.equal([
        { label: 'week', limit: null, remaining: 0, remainingPercent: 0, resetsAt: null },
      ]);
    });

    it('reads a key with no window of a plan as a plan that reports no allowance', () => {
      const none = { windows: [], permitted: true };
      expect(reader?.read({ data: { limits: [] } }, undefined, 0)).to.deep.equal(none);
      // The monthly lane of the plan tools is no window of a plan.
      const toolsOnly = {
        data: { limits: [{ type: 'TIME_LIMIT', usage: 100, currentValue: 21, remaining: 79, percentage: 21, number: 1, unit: 5 }] },
      };
      expect(reader?.read(toolsOnly, undefined, 0)).to.deep.equal(none);
    });

    it('reads an answer whose limits sit at the top level, and no allowance out of another shape', () => {
      const top = { limits: [{ type: 'TOKENS_LIMIT', usage: 10, currentValue: 2, unit: 3, number: 5 }] };
      expect(reader?.read(top, undefined, 0)?.windows).to.deep.equal([{ label: '5 h', limit: 10, remaining: 8, resetsAt: null }]);
      expect(reader?.read({ data: { limits: 'none' } }, undefined, 0)).to.equal(null);
      expect(reader?.read(null, undefined, 0)).to.equal(null);
    });

    it('builds the usage URL on the host of the endpoint, above the base URL', () => {
      const url = 'https://api.z.ai/api/monitor/usage/quota/limit';
      expect(reader?.url('https://api.z.ai/api/coding/paas/v4')).to.equal(url);
      expect(reader?.url('https://api.z.ai/api/paas/v4')).to.equal(url);
      expect(reader?.url('open.bigmodel.cn/api/paas/v4')).to.equal(null);
    });
  });

  describe('the cycle settings of an account record', () => {
    it('keeps the valid fields alone and drops a field of the wrong type or out of its range', () => {
      expect(readProviderPlan(undefined)).to.equal(null);
      expect(readProviderPlan('monthly')).to.equal(null);
      expect(readProviderPlan({})).to.equal(null);
      expect(readProviderPlan({ cycleDay: 3, allowance: 22_500, reservePercent: 0 })).to.deep.equal({
        cycleDay: 3,
        allowance: 22_500,
        reservePercent: 0,
      });
      expect(readProviderPlan({ cycleDay: 0, allowance: -5, reservePercent: 101 })).to.equal(null);
      expect(readProviderPlan({ cycleDay: 31.5, allowance: '22500', reservePercent: 'ten' })).to.equal(null);
    });

    it('loads with an account, and a damaged record leaves the account without it', () => {
      const account = {
        id: 'a1',
        label: 'Venice',
        baseUrl: 'https://api.venice.ai/api/v1',
        apiKey: 'key',
        models: [{ id: 'm', vision: false }],
      };
      const registry = readProviderRegistry({
        accounts: [
          { ...account, plan: { cycleDay: 3, allowance: 22_500, reservePercent: 'x' } },
          { ...account, id: 'a2', plan: { cycleDay: 40, allowance: 0, reservePercent: 'ten' } },
          account,
        ],
        defaultProviderId: 'a1',
        defaultModel: 'm',
      });
      expect(registry?.accounts.map((candidate) => candidate.plan)).to.deep.equal([
        { cycleDay: 3, allowance: 22_500 },
        undefined,
        undefined,
      ]);
      expect(Object.keys(registry?.accounts[1] ?? {})).to.not.include('plan');
    });
  });
});
