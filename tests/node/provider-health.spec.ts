/**
 * Specs for the provider health: the guard trips an account after its threshold and fails the next
 * call at once, a round that comes back closes the account, a stopped call counts neither way, the
 * answer of a client that a retry cannot fix counts against nothing, the message of a failed round
 * reads short, the cooldown timer puts the breaker on probation and tells the listeners, the monitor
 * reads the usage of every account whose preset reports one, a failed read keeps the reading before
 * it, a stale reading holds no task and its moment tells the listeners, a window under the reserve
 * holds the queue, a change reaches the listeners once, an account that left the registry drops
 * its reading, and an account whose base URL or API key changed starts over: its breaker closes
 * and its reading drops.
 */

import { expect } from 'chai';
import { ProviderHealth, type UsageFetch, type UsageResponse } from '../../dist/worker/provider-health.js';
import { WorkspaceSettingsStore } from '../../dist/storage/settings-store.js';
import type { StorageBackend } from '../../dist/storage/storage.js';
import { ProviderError, type CompletionRequest, type CompletionResult, type InferenceProvider } from '../../dist/providers/provider.js';
import type { ProviderAccount } from '../../dist/shared/workspace.js';

/** One in-memory settings backend. */
class MemoryBackend implements StorageBackend {
  readonly id = 'memory';
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  async keys(): Promise<readonly string[]> {
    return [...this.values.keys()];
  }
}

/** One usage request of the specs. */
interface Sent {
  readonly url: string;
  readonly authorization: string;
  readonly accept: string;
}

/** The answer the fake request sender gives: the body for a status of 200, and the status itself. */
interface Answer {
  body: unknown;
  status: number;
}

/** Builds the fake request sender of a spec. Every request lands in `sent`, and each one reads the
 * answer the callback builds for its URL. */
function fakeFetch(answer: (url: string) => Answer): { fetch: UsageFetch; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    fetch: async (url, headers): Promise<UsageResponse> => {
      sent.push({ url, authorization: headers.Authorization ?? '', accept: headers.Accept ?? '' });
      const { body, status } = answer(url);
      return { ok: status === 200, status, json: async () => body };
    },
  };
}

/** Awaits one promise and reads the message of the error it rejects with. Fails the spec when it resolves. */
async function rejection(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('The call resolved where the spec expected a rejection.');
}

/** One completion request of the specs. */
function request(signal?: AbortSignal): CompletionRequest {
  return { model: 'test-model', messages: [{ role: 'user', content: 'hello' }], ...(signal ? { signal } : {}) };
}

/** One text answer of the fake provider. */
const TEXT: CompletionResult = { content: 'the reply', model: 'test-model' };

/** Builds one fake provider whose every call fails with the given message. */
function failing(message: string): InferenceProvider {
  return {
    id: 'fake',
    complete: () => {
      throw new Error(message);
    },
  };
}

/** An account with no preset: its endpoint reports no usage. */
const CUSTOM: ProviderAccount = {
  id: 'custom',
  label: 'Spec account',
  baseUrl: 'https://provider.invalid/v1',
  apiKey: 'custom key',
  models: [{ id: 'test-model', vision: false }],
};

/** A Z.AI coding plan account. Its endpoint hangs on the host of the preset. */
const ZAI: ProviderAccount = {
  id: 'zai',
  label: 'Z.AI Coding Plan',
  baseUrl: 'https://api.z.ai/api/coding/paas/v4',
  apiKey: 'zai key',
  presetId: 'zai-coding',
  models: [{ id: 'glm-5.3', vision: false }],
};

/** A Venice account that names its cycle. */
const VENICE: ProviderAccount = {
  id: 'venice',
  label: 'Venice.AI',
  baseUrl: 'https://api.venice.ai/api/v1',
  apiKey: 'venice key',
  presetId: 'venice',
  models: [{ id: 'venice-model', vision: false }],
  plan: { cycleDay: 3, allowance: 22_500 },
};

/** The quota answer of Z.AI: a five-hour window and a weekly one, both above a reserve of ten percent. */
const ZAI_BODY = {
  data: {
    limits: [
      { type: 'TOKENS_LIMIT', currentValue: 4_600, usage: 12_000, percentage: 38, nextResetTime: 1_700_000_000_000, number: 5, unit: 3 },
      { type: 'TOKENS_LIMIT', currentValue: 31_000, usage: 60_000, percentage: 52, nextResetTime: 1_800_000_000_000, number: 1, unit: 6 },
    ],
  },
};

/** The rate-limits answer of Venice: 184.37 dollars of bundled credits. */
const VENICE_BODY = { data: { accessPermitted: true, balances: { USD: 0, DIEM: 0, BUNDLED_CREDITS: 184.37 } } };

/** The moment the specs read the clock at. The 20th of January 2026, local time. */
const NOW = new Date(2026, 0, 20, 12, 0, 0).getTime();

describe('the provider health', () => {
  let backend: MemoryBackend;
  let settings: WorkspaceSettingsStore;

  /** Stores the registry of the spec. */
  async function saveRegistry(accounts: readonly ProviderAccount[]): Promise<void> {
    await settings.saveProviderRegistry({ accounts, defaultProviderId: accounts[0]?.id ?? null, defaultModel: 'test-model' });
  }

  beforeEach(async () => {
    backend = new MemoryBackend();
    settings = new WorkspaceSettingsStore(backend);
    await saveRegistry([CUSTOM]);
  });

  it('trips an account after its threshold and fails the next call at once, then closes it on a round that comes back', async () => {
    let now = 1_000_000;
    const health = new ProviderHealth({ settings, now: () => now, breaker: { threshold: 2, cooldownMs: 1000 } });
    const provider = health.guard(CUSTOM, failing('503 overloaded'));
    expect(health.holdOf(CUSTOM.id)).to.equal(null);
    expect(await rejection(provider.complete(request()))).to.equal('503 overloaded');
    expect(await rejection(provider.complete(request()))).to.equal('503 overloaded');
    // The breaker opened at the second failure, and names when the account takes calls again.
    expect(health.breakerView(CUSTOM.id)).to.include({
      state: 'open',
      failures: 2,
      trips: 1,
      retryAt: now + 1000,
      lastError: '503 overloaded',
    });
    expect(health.holdOf(CUSTOM.id)).to.equal('tripped');
    expect(health.retryIn(CUSTOM.id)).to.equal(1000);
    // The next call fails before it reaches the provider.
    const tripped = await rejection(provider.complete(request()));
    expect(tripped).to.contain('Provider "Spec account" is tripped: it failed 2 rounds in a row.');
    expect(health.breakerView(CUSTOM.id).failures).to.equal(2);
    // The cooldown passed: the call goes through on probation, and a round that comes back closes the account.
    now += 1000;
    expect(health.retryIn(CUSTOM.id)).to.equal(0);
    const healthy: InferenceProvider = { id: 'fake', complete: async () => TEXT };
    expect(await health.guard(CUSTOM, healthy).complete(request())).to.deep.equal(TEXT);
    expect(health.holdOf(CUSTOM.id)).to.equal(null);
    expect(health.breakerView(CUSTOM.id)).to.include({ state: 'closed', failures: 0, trips: 0, retryAt: null });
  });

  it('puts a tripped account on probation when its cooldown passes, and tells the listeners of each change', async () => {
    const health = new ProviderHealth({ settings, breaker: { threshold: 1, cooldownMs: 30 } });
    const states: string[] = [];
    health.subscribe(() => {
      states.push(health.breakerView(CUSTOM.id).state);
    });
    await rejection(health.guard(CUSTOM, failing('503 overloaded')).complete(request()));
    expect(states).to.deep.equal(['open']);
    // The timer of the cooldown reads a moment after the retry time.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 90);
    });
    expect(states).to.deep.equal(['open', 'half-open']);
    expect(health.holdOf(CUSTOM.id)).to.equal(null);
  });

  it('counts a stopped call neither way', async () => {
    const health = new ProviderHealth({ settings, breaker: { threshold: 1 } });
    const controller = new AbortController();
    const stopped: InferenceProvider = {
      id: 'fake',
      complete: () => {
        controller.abort();
        throw new Error('The request was aborted.');
      },
    };
    expect(await rejection(health.guard(CUSTOM, stopped).complete(request(controller.signal)))).to.equal('The request was aborted.');
    expect(health.breakerView(CUSTOM.id)).to.deep.equal({ state: 'closed', failures: 0, trips: 0, retryAt: null, lastError: null });
    expect(health.holdOf(CUSTOM.id)).to.equal(null);
  });

  it('counts the answer of a client that a retry cannot fix against nothing', async () => {
    /** Runs one failing call on a breaker that trips at its first counted failure. True when it tripped. */
    const trips = async (error: unknown): Promise<boolean> => {
      const health = new ProviderHealth({ settings, breaker: { threshold: 1 } });
      await rejection(
        health.guard(CUSTOM, {
          id: 'fake',
          complete: () => Promise.reject(error),
        }).complete(request()),
      );
      return health.breakerView(CUSTOM.id).state === 'open';
    };
    // A wrong model, a revoked key, or a missing endpoint fails the same way again. The account
    // still serves its other calls, so nothing trips.
    expect(await trips(new ProviderError('Provider "fake" answered HTTP 400.', { status: 400 }))).to.equal(false);
    expect(await trips(new ProviderError('Provider "fake" answered HTTP 401.', { status: 401 }))).to.equal(false);
    expect(await trips(new ProviderError('Provider "fake" answered HTTP 404.', { status: 404 }))).to.equal(false);
    // A status a retry can fix, an endpoint that could not be reached, an invalid body, and a
    // backend that carries no status speak against the account.
    expect(await trips(new ProviderError('Provider "fake" answered HTTP 429.', { status: 429 }))).to.equal(true);
    expect(await trips(new ProviderError('Provider "fake" answered HTTP 408.', { status: 408 }))).to.equal(true);
    expect(await trips(new ProviderError('Provider "fake" answered HTTP 503.', { status: 503 }))).to.equal(true);
    expect(await trips(new ProviderError('Provider "fake" could not reach its endpoint.', { cause: new Error('ECONNREFUSED') }))).to.equal(true);
    expect(await trips(new ProviderError('Provider "fake" returned a body that does not match the chat-completions schema.'))).to.equal(true);
    expect(await trips(new Error('503 overloaded'))).to.equal(true);
  });

  it('keeps one short line of the message of a failed round', async () => {
    const health = new ProviderHealth({ settings, breaker: { threshold: 1 } });
    // The message of a status answer carries the whole body of that answer, on more lines than one.
    const body = JSON.stringify({ error: { message: 'The service is overloaded.', details: 'x'.repeat(400) } });
    const wordy: InferenceProvider = {
      id: 'fake',
      complete: () => {
        throw new ProviderError(`Provider "fake" answered HTTP 503 from https://provider.invalid/v1. ${body}\nsecond line`, {
          status: 503,
        });
      },
    };
    await rejection(health.guard(CUSTOM, wordy).complete(request()));
    const lastError = health.breakerView(CUSTOM.id).lastError ?? '';
    // The line cuts at 200 characters, and the last one marks the cut.
    expect(lastError).to.have.lengthOf(200);
    expect(lastError.endsWith('…')).to.equal(true);
    expect(lastError).to.not.include('\n');
    expect(lastError.startsWith('Provider "fake" answered HTTP 503 from https://provider.invalid/v1. {"error":{"message":"The service is overloaded."')).to.equal(true);
  });

  it('reads the usage of every account whose preset reports one and holds a key, and lists the state of every account', async () => {
    await saveRegistry([CUSTOM, ZAI, VENICE, { ...ZAI, id: 'keyless', apiKey: '' }]);
    const fake = fakeFetch((url) => ({ body: url.startsWith('https://api.z.ai/') ? ZAI_BODY : VENICE_BODY, status: 200 }));
    const health = new ProviderHealth({ settings, fetch: fake.fetch, now: () => NOW });
    await health.refresh();
    // The custom account reports no usage, and an account without a key reads none.
    expect(fake.sent.map((sent) => sent.url)).to.have.members([
      'https://api.z.ai/api/monitor/usage/quota/limit',
      'https://api.venice.ai/api/v1/api_keys/rate_limits',
    ]);
    expect(fake.sent.every((sent) => sent.accept === 'application/json')).to.equal(true);
    expect(fake.sent.find((sent) => sent.url.includes('api.z.ai'))?.authorization).to.equal('Bearer zai key');
    expect(health.readingOf('zai')).to.deep.equal({
      windows: [
        { label: '5 h', limit: 12_000, remaining: 7_400, resetsAt: 1_700_000_000_000 },
        { label: 'week', limit: 60_000, remaining: 29_000, resetsAt: 1_800_000_000_000 },
      ],
      permitted: true,
      reservePercent: 10,
      readAt: NOW,
      stale: false,
      error: null,
    });
    expect(health.readingOf('venice')?.windows).to.deep.equal([
      { label: 'month', limit: 22_500, remaining: 18_437, resetsAt: new Date(2026, 1, 3).getTime() },
    ]);
    expect(health.readingOf('custom')).to.equal(null);
    expect(health.readingOf('keyless')).to.equal(null);
    expect(health.holdOf('venice')).to.equal(null);
    expect(health.holdOf('zai')).to.equal(null);
    const states = health.states([CUSTOM, ZAI]);
    expect(states.map((state) => state.accountId)).to.deep.equal(['custom', 'zai']);
    expect(states[0]).to.include({ usage: null, hold: null });
    expect(states[1]?.breaker.state).to.equal('closed');
    expect(states[1]?.usage?.windows).to.have.lengthOf(2);
  });

  it('holds the queue on a window under the reserve of its account, and on an account that may not consume', async () => {
    await saveRegistry([ZAI]);
    let fiveHoursLeft = 7_400;
    const fake = fakeFetch(() => ({
      body: { data: { limits: [{ type: 'TOKENS_LIMIT', currentValue: 12_000 - fiveHoursLeft, usage: 12_000, number: 5, unit: 3 }] } },
      status: 200,
    }));
    const health = new ProviderHealth({ settings, fetch: fake.fetch, now: () => NOW });
    await health.refresh();
    expect(health.holdOf(ZAI.id)).to.equal(null);
    // 500 of 12,000 sits under the default reserve of ten percent.
    fiveHoursLeft = 500;
    await health.refresh();
    expect(health.holdOf(ZAI.id)).to.equal('allowance');
    // The reserve of the account moves the line: two percent holds nothing at 500.
    await saveRegistry([{ ...ZAI, plan: { reservePercent: 2 } }]);
    await health.refresh();
    expect(health.holdOf(ZAI.id)).to.equal(null);
    expect(health.readingOf(ZAI.id)?.reservePercent).to.equal(2);
    // A tripped account names its breaker first.
    const health2 = new ProviderHealth({ settings, breaker: { threshold: 1 } });
    await rejection(health2.guard(ZAI, failing('503 overloaded')).complete(request()));
    expect(health2.holdOf(ZAI.id)).to.equal('tripped');
  });

  it('keeps the reading before a failed read, notes the failure, and holds nothing once the reading is stale', async () => {
    await saveRegistry([{ ...VENICE, plan: { allowance: 100 } }]);
    let status = 200;
    const fake = fakeFetch(() => ({ body: VENICE_BODY, status }));
    let now = NOW;
    const health = new ProviderHealth({ settings, fetch: fake.fetch, now: () => now });
    await health.refresh();
    // 18,437 of 100 reads over the allowance, so the reading holds nothing. The Venice reader names no cycle without the day.
    expect(health.readingOf(VENICE.id)).to.include({ stale: false, error: null });
    // The next read fails on the status: the reading stays and carries the failure.
    status = 401;
    await health.refresh();
    expect(health.readingOf(VENICE.id)).to.include({ stale: false, error: 'the usage endpoint answered HTTP 401' });
    expect(health.readingOf(VENICE.id)?.windows[0]?.remaining).to.equal(18_437);
    // Two intervals past its read, the reading reads stale.
    now += 2 * 5 * 60_000 + 1;
    expect(health.readingOf(VENICE.id)?.stale).to.equal(true);
    // A body that carries no allowance fails its read the same way.
    status = 200;
    const empty = fakeFetch(() => ({ body: { data: { balances: {} } }, status: 200 }));
    const other = new ProviderHealth({ settings, fetch: empty.fetch, now: () => NOW });
    await other.refresh();
    expect(other.readingOf(VENICE.id)).to.deep.equal({
      windows: [],
      permitted: true,
      reservePercent: 10,
      readAt: 0,
      stale: true,
      error: 'the answer carries no allowance',
    });
  });

  it('tells the listeners when a fresh reading goes stale, so the hold it placed lifts', async () => {
    await saveRegistry([ZAI]);
    let status = 200;
    const fake = fakeFetch(() => ({
      body: { data: { limits: [{ type: 'TOKENS_LIMIT', currentValue: 11_900, usage: 12_000, number: 5, unit: 3 }] } },
      status,
    }));
    let now = NOW;
    const health = new ProviderHealth({ settings, fetch: fake.fetch, now: () => now });
    await health.refresh();
    // 100 of 12,000 sits under the default reserve, so the reading holds the account.
    expect(health.holdOf(ZAI.id)).to.equal('allowance');
    let changes = 0;
    health.subscribe(() => {
      changes += 1;
    });
    // The reads fail from here, and the reading keeps the state of its last good read. The first
    // failure changes it once. The clock sits a moment before the reading goes stale, so the read
    // arms a short timer.
    status = 500;
    now += 2 * 5 * 60_000 - 60;
    await health.refresh();
    expect(changes).to.equal(1);
    expect(health.holdOf(ZAI.id)).to.equal('allowance');
    // The stale span passes with no read at all. The reading keeps its state, so only the timer
    // tells the listeners, and the hold lifts with it.
    now += 61;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 150);
    });
    expect(health.readingOf(ZAI.id)).to.include({ stale: true, error: 'the usage endpoint answered HTTP 500' });
    expect(health.holdOf(ZAI.id)).to.equal(null);
    expect(changes).to.equal(2);
  });

  it('tells the listeners once for a reading that changed, and not for a read that repeats it', async () => {
    await saveRegistry([ZAI]);
    let weeklyLeft = 29_000;
    const fake = fakeFetch(() => ({
      body: { data: { limits: [{ type: 'TOKENS_LIMIT', currentValue: 60_000 - weeklyLeft, usage: 60_000, number: 1, unit: 6 }] } },
      status: 200,
    }));
    const health = new ProviderHealth({ settings, fetch: fake.fetch, now: () => NOW });
    let changes = 0;
    health.subscribe(() => {
      changes += 1;
    });
    await health.refresh();
    expect(changes).to.equal(1);
    await health.refresh();
    expect(changes).to.equal(1);
    expect(fake.sent).to.have.lengthOf(2);
    weeklyLeft = 28_000;
    await health.refresh();
    expect(changes).to.equal(2);
  });

  it('drops the reading of an account that left the registry', async () => {
    await saveRegistry([ZAI]);
    const fake = fakeFetch(() => ({ body: ZAI_BODY, status: 200 }));
    const health = new ProviderHealth({ settings, fetch: fake.fetch, now: () => NOW });
    await health.refresh();
    expect(health.readingOf(ZAI.id)).to.not.equal(null);
    await saveRegistry([CUSTOM]);
    await health.refresh();
    expect(health.readingOf(ZAI.id)).to.equal(null);
    expect(fake.sent).to.have.lengthOf(1);
  });

  it('closes the breaker of an account whose base URL or API key changed, and keeps it through an edit of its label', async () => {
    await saveRegistry([ZAI]);
    const fake = fakeFetch(() => ({ body: ZAI_BODY, status: 200 }));
    const health = new ProviderHealth({ settings, fetch: fake.fetch, breaker: { threshold: 1 } });
    // The first read lands the reading and the endpoint of the account. The reads below compare against them.
    await health.refresh();
    await rejection(health.guard(ZAI, failing('503 overloaded')).complete(request()));
    expect(health.holdOf(ZAI.id)).to.equal('tripped');
    let changes = 0;
    health.subscribe(() => {
      changes += 1;
    });
    // An edit of the label alone changes nothing: the breaker stays open, and the reading repeats.
    await saveRegistry([{ ...ZAI, label: 'Work plan' }]);
    await health.refresh();
    expect(health.breakerView(ZAI.id).state).to.equal('open');
    expect(changes).to.equal(0);
    // A changed key closes the breaker at once, and the listeners hear that the hold lifted. The
    // cooldown timer of the old breaker ends with it, and the read went to the new key.
    await saveRegistry([{ ...ZAI, label: 'Work plan', apiKey: 'new key' }]);
    await health.refresh();
    expect(health.breakerView(ZAI.id)).to.deep.equal({ state: 'closed', failures: 0, trips: 0, retryAt: null, lastError: null });
    expect(health.holdOf(ZAI.id)).to.equal(null);
    expect(changes).to.be.at.least(1);
    expect(fake.sent.at(-1)?.authorization).to.equal('Bearer new key');
    expect(health.readingOf(ZAI.id)?.windows).to.have.lengthOf(2);
    // A changed base URL does the same.
    const rekeyed: ProviderAccount = { ...ZAI, label: 'Work plan', apiKey: 'new key' };
    await rejection(health.guard(rekeyed, failing('503 overloaded')).complete(request()));
    expect(health.holdOf(ZAI.id)).to.equal('tripped');
    await saveRegistry([{ ...rekeyed, baseUrl: 'https://api.z.ai/api/paas/v4' }]);
    await health.refresh();
    expect(health.breakerView(ZAI.id)).to.deep.equal({ state: 'closed', failures: 0, trips: 0, retryAt: null, lastError: null });
    expect(health.holdOf(ZAI.id)).to.equal(null);
  });

  it('drops the reading of an account whose endpoint changed, so a failed read of the new one shows the failure alone', async () => {
    await saveRegistry([VENICE]);
    let status = 200;
    const fake = fakeFetch(() => ({ body: VENICE_BODY, status }));
    const health = new ProviderHealth({ settings, fetch: fake.fetch, now: () => NOW });
    await health.refresh();
    expect(health.readingOf(VENICE.id)?.windows).to.have.lengthOf(1);
    // The account moves to another host, and the read there fails. The numbers of the old host stay out.
    status = 500;
    await saveRegistry([{ ...VENICE, baseUrl: 'https://mirror.invalid/api/v1' }]);
    await health.refresh();
    expect(health.readingOf(VENICE.id)).to.deep.equal({
      windows: [],
      permitted: true,
      reservePercent: 10,
      readAt: 0,
      stale: true,
      error: 'the usage endpoint answered HTTP 500',
    });
    expect(health.holdOf(VENICE.id)).to.equal(null);
    expect(fake.sent.at(-1)?.url).to.equal('https://mirror.invalid/api/v1/api_keys/rate_limits');
  });

  it('starts the monitor with one read, and a second start arms no second read', async () => {
    await saveRegistry([ZAI]);
    const fake = fakeFetch(() => ({ body: ZAI_BODY, status: 200 }));
    // The interval reads an hour, so no interval tick lands inside the spec.
    const health = new ProviderHealth({ settings, fetch: fake.fetch, refreshMs: 60 * 60_000, now: () => NOW });
    health.start();
    health.start();
    await health.refresh();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(fake.sent).to.have.lengthOf(1);
    expect(health.readingOf(ZAI.id)?.windows).to.have.lengthOf(2);
  });
});
