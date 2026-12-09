/**
 * Specs for the context window of a model and the live model catalog: a context size reads from
 * every spelling a field takes and shows again without loss, the compact forms stay near their
 * count, the model entries of a registry keep a valid context window and drop a damaged one, the
 * Venice preset reads its public models list, the catalog cache of the worker core serves a fresh
 * read, reads again on a refresh and after its TTL, sends no key to a public endpoint and the
 * bearer key to a keyed one, keeps the last good catalog on a failed read, joins one read for
 * concurrent callers, starts one read and reads again when its TTL passes, and overlays the live
 * facts on a stored model. A copy of a catalog stays fresh inside the TTL alone, and the usage
 * line of a chat reads the same on every surface.
 */

import { expect } from 'chai';
import {
  formatContextInput,
  formatContextWindow,
  formatTokenCount,
  formatUsageLine,
  modelContextWindow,
  parseContextWindow,
  readProviderRegistry,
  type ModelEntry,
  type ProviderAccount,
  type ProviderRegistry,
} from '../../dist/shared/workspace.js';
import {
  PROVIDER_PRESETS,
  presetOfAccount,
  type ProviderCatalogModel,
  type ProviderPreset,
} from '../../dist/shared/provider-presets/index.js';
import {
  PROVIDER_CATALOG_TTL_MS,
  isProviderCatalogFresh,
  readProviderModelsPayload,
  type CoreProviderModels,
} from '../../dist/shared/core-api.js';
import { asRecord } from '../../dist/shared/records.js';
import {
  ProviderCatalog,
  type CatalogFetch,
  type CatalogPresetResolver,
  type CatalogResponse,
  type ProviderCatalogDeps,
} from '../../dist/worker/provider-catalog.js';
import { WorkspaceSettingsStore } from '../../dist/storage/settings-store.js';
import type { StorageBackend } from '../../dist/storage/storage.js';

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

/** The fixed clock of the specs, in epoch milliseconds. */
const NOW = 1_800_000_000_000;

/** The sizes a context field takes, each with the token count it reads into. */
const SIZES: readonly { readonly text: string; readonly tokens: number }[] = [
  { text: '512', tokens: 512 },
  { text: '128000', tokens: 128_000 },
  { text: '200k', tokens: 200_000 },
  { text: '262144', tokens: 262_144 },
  { text: '1M', tokens: 1_000_000 },
  { text: '1.5m', tokens: 1_500_000 },
  { text: '1,048,576', tokens: 1_048_576 },
  { text: '32.8k', tokens: 32_800 },
];

/** The texts that name no context size. */
const NO_SIZE: readonly string[] = ['', '   ', 'abc', '0', '-5', '1.5', 'k', '1e3', '200kk', '0k', '0.0M'];

describe('the context window of a model', () => {
  describe('the size of a field', () => {
    it('reads every spelling of a size into its token count', () => {
      for (const size of SIZES) {
        expect(parseContextWindow(size.text), size.text).to.equal(size.tokens);
      }
    });

    it('reads no size out of a text that is empty, not whole, or not positive', () => {
      for (const text of NO_SIZE) {
        expect(parseContextWindow(text), JSON.stringify(text)).to.equal(null);
      }
    });

    it('shows a stored size in its field so the same count reads back', () => {
      for (const size of SIZES) {
        const shown = formatContextInput(size.tokens);
        expect(parseContextWindow(shown), shown).to.equal(size.tokens);
      }
      expect(formatContextInput(undefined)).to.equal('');
    });
  });

  describe('the size of a display', () => {
    it('shows the compact form of each size, and a form stays within one percent of its count', () => {
      const forms: readonly { readonly tokens: number; readonly text: string }[] = [
        { tokens: 512, text: '512' },
        { tokens: 1_000, text: '1k' },
        { tokens: 32_768, text: '32.8k' },
        { tokens: 128_000, text: '128k' },
        { tokens: 131_072, text: '131k' },
        { tokens: 200_000, text: '200k' },
        { tokens: 262_144, text: '262k' },
        { tokens: 1_000_000, text: '1M' },
        { tokens: 1_048_576, text: '1.05M' },
        { tokens: 2_000_000, text: '2M' },
      ];
      for (const form of forms) {
        expect(formatContextWindow(form.tokens), String(form.tokens)).to.equal(form.text);
        const read = parseContextWindow(form.text) ?? 0;
        expect(Math.abs(read - form.tokens), form.text).to.be.at.most(form.tokens / 100);
      }
    });

    it('shows a token count in k, then in M, and no count as a thousand k', () => {
      const counts: readonly { readonly count: number | undefined; readonly text: string }[] = [
        { count: undefined, text: '–' },
        { count: 0, text: '0' },
        { count: 999, text: '999' },
        { count: 1_000, text: '1.0k' },
        { count: 12_400, text: '12.4k' },
        { count: 999_949, text: '999.9k' },
        { count: 999_950, text: '1.00M' },
        { count: 1_234_567, text: '1.23M' },
      ];
      for (const entry of counts) {
        expect(formatTokenCount(entry.count), String(entry.count)).to.equal(entry.text);
      }
    });

    it('reads the usage of a chat the same on every surface: the context count over the window, then the output count', () => {
      const cases: readonly {
        readonly used: number | undefined;
        readonly window: number | null;
        readonly output: number | undefined;
        readonly text: string;
      }[] = [
        { used: undefined, window: null, output: undefined, text: 'ctx – · out –' },
        { used: 12_000, window: null, output: 340, text: 'ctx 12.0k · out 340' },
        { used: 12_000, window: 128_000, output: 340, text: 'ctx 12.0k/128k · out 340' },
        // Zero is a count on each side, and a missing count keeps the window.
        { used: 0, window: 262_144, output: 0, text: 'ctx 0/262k · out 0' },
        { used: undefined, window: 131_072, output: 2_500, text: 'ctx –/131k · out 2.5k' },
      ];
      for (const item of cases) {
        const shown = `${String(item.used)}/${String(item.window)}/${String(item.output)}`;
        expect(formatUsageLine(item.used, item.window, item.output), shown).to.equal(item.text);
      }
    });
  });

  describe('the model entries of a registry', () => {
    const stored: readonly { readonly stored: unknown; readonly reads: ModelEntry }[] = [
      { stored: 'legacy-id', reads: { id: 'legacy-id', vision: false } },
      { stored: { id: 'plain', vision: true }, reads: { id: 'plain', vision: true } },
      {
        stored: { id: 'sized', vision: false, contextWindow: 200_000 },
        reads: { id: 'sized', vision: false, contextWindow: 200_000 },
      },
      { stored: { id: 'zero', vision: false, contextWindow: 0 }, reads: { id: 'zero', vision: false } },
      { stored: { id: 'negative', vision: false, contextWindow: -1 }, reads: { id: 'negative', vision: false } },
      { stored: { id: 'fraction', vision: false, contextWindow: 1.5 }, reads: { id: 'fraction', vision: false } },
      { stored: { id: 'text', vision: false, contextWindow: '200k' }, reads: { id: 'text', vision: false } },
    ];
    const baseUrl = 'https://provider.invalid/v1';
    const registryOf = (models: readonly unknown[]): ProviderRegistry => ({
      accounts: [{ id: 'a1', label: 'Spec account', baseUrl, apiKey: 'key', models: models as ModelEntry[] }],
      defaultProviderId: 'a1',
      defaultModel: null,
    });

    it('keeps a valid context window, drops a damaged one, and still reads a plain id', () => {
      const registry = readProviderRegistry(registryOf(stored.map((entry) => entry.stored)));
      expect(registry?.accounts[0]?.models).to.deep.equal(stored.map((entry) => entry.reads));
    });

    it('loads a saved context window again with its model', async () => {
      const backend = new MemoryBackend();
      const models: readonly ModelEntry[] = [
        { id: 'sized', vision: false, contextWindow: 262_144 },
        { id: 'plain', vision: true },
      ];
      await new WorkspaceSettingsStore(backend).saveProviderRegistry(registryOf(models));
      const loaded = await new WorkspaceSettingsStore(backend).loadProviderRegistry();
      expect(loaded.accounts[0]?.models).to.deep.equal(models);
    });

    it('reads the context window of a known model, and none for an unknown model, a missing account, or a missing id', () => {
      const account = registryOf([
        { id: 'sized', vision: false, contextWindow: 200_000 },
        { id: 'plain', vision: true },
      ]).accounts[0];
      if (!account) {
        throw new Error('The registry of the spec carries no account.');
      }
      const cases: readonly {
        readonly account: ProviderAccount | undefined;
        readonly modelId: string | null | undefined;
        readonly tokens: number | null;
      }[] = [
        { account, modelId: 'sized', tokens: 200_000 },
        { account, modelId: 'plain', tokens: null },
        { account, modelId: 'missing', tokens: null },
        { account, modelId: null, tokens: null },
        { account, modelId: undefined, tokens: null },
        { account: undefined, modelId: 'sized', tokens: null },
      ];
      for (const item of cases) {
        expect(modelContextWindow(item.account, item.modelId), String(item.modelId)).to.equal(item.tokens);
      }
    });
  });
});

describe('the model catalog of the presets', () => {
  const source = presetOfAccount({ baseUrl: 'https://api.venice.ai/api/v1' })?.models;

  it('lists the Venice models from a public endpoint under the base URL, with or without a trailing slash', () => {
    expect(source?.public).to.equal(true);
    const url = 'https://api.venice.ai/api/v1/models';
    expect(source?.url('https://api.venice.ai/api/v1')).to.equal(url);
    expect(source?.url('https://api.venice.ai/api/v1/')).to.equal(url);
  });

  it('offers no model list to the Z.AI endpoints, because they publish none', () => {
    for (const id of ['zai-coding', 'zai-api']) {
      expect(PROVIDER_PRESETS.find((preset) => preset.id === id)?.models, id).to.equal(undefined);
    }
  });

  it('resolves the preset of an account by its base URL whatever its trailing slashes', () => {
    expect(presetOfAccount({ baseUrl: 'https://api.venice.ai/api/v1/' })?.id).to.equal('venice');
    expect(presetOfAccount({ baseUrl: 'https://api.z.ai/api/coding/paas/v4/' })?.id).to.equal('zai-coding');
    expect(presetOfAccount({ baseUrl: 'https://provider.invalid/v1' })).to.equal(null);
  });

  describe('the Venice reader', () => {
    const read = source?.read;
    /** One `model_spec` in the live shape, with the fields a case overrides. */
    const spec = (overrides: Record<string, unknown>): Record<string, unknown> => ({
      availableContextTokens: 1_000_000,
      maxCompletionTokens: 65_536,
      capabilities: { supportsVision: true },
      name: 'Spec Model',
      offline: false,
      ...overrides,
    });

    it('reads every text model with its context window, its vision flag, and its name, in ascending id order', () => {
      const rows: readonly { readonly row: unknown; readonly reads?: ProviderCatalogModel }[] = [
        {
          row: {
            id: 'z-ai-glm-5-3',
            type: 'text',
            context_length: 1_000_000,
            model_spec: spec({ availableContextTokens: 1_000_000, capabilities: { supportsVision: false } }),
          },
          reads: { id: 'z-ai-glm-5-3', name: 'Spec Model', vision: false, contextWindow: 1_000_000, maxCompletionTokens: 65_536 },
        },
        {
          // No spec window: the top-level context length answers.
          row: { id: 'legacy-shape', type: 'text', context_length: 262_144, model_spec: { capabilities: {} } },
          reads: { id: 'legacy-shape', vision: false, contextWindow: 262_144 },
        },
        // No type reads as a text model.
        { row: { id: 'bare', model_spec: {} }, reads: { id: 'bare', vision: false } },
        {
          row: { id: 'down', type: 'text', model_spec: spec({ offline: true }) },
          reads: { id: 'down', name: 'Spec Model', vision: true, contextWindow: 1_000_000, maxCompletionTokens: 65_536, offline: true },
        },
        {
          // A window or a cap out of range drops, and the top-level length is out of range too.
          row: { id: 'out-of-range', type: 'text', context_length: -1, model_spec: spec({ availableContextTokens: 0, maxCompletionTokens: -5 }) },
          reads: { id: 'out-of-range', name: 'Spec Model', vision: true },
        },
        { row: { id: 'no-name', model_spec: { name: '', capabilities: { supportsVision: true } } }, reads: { id: 'no-name', vision: true } },
        // A model of another type stays out.
        { row: { id: 'picture', type: 'image', model_spec: spec({}) } },
      ];
      const expected = rows
        .filter(
          (entry): entry is { readonly row: unknown; readonly reads: ProviderCatalogModel } => Boolean(entry.reads),
        )
        .map((entry) => entry.reads);
      expect(read?.({ object: 'list', data: rows.map((entry) => entry.row) })).to.deep.equal(
        [...expected].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
      );
    });

    it('skips the rows that are no model, and reads no list out of another body shape', () => {
      expect(read?.({ data: [null, 7, { id: '' }, { model_spec: {} }, { id: 'kept', type: 'text' }] })).to.deep.equal([
        { id: 'kept', vision: false },
      ]);
      for (const body of [null, undefined, 'models', [], {}, { data: null }, { data: {} }, { data: 'models' }]) {
        expect(read?.(body), JSON.stringify(body) ?? String(body)).to.equal(null);
      }
    });
  });

  describe('the payload of the catalog request', () => {
    it('reads an account id with its refresh flag, and nothing out of another shape', () => {
      /** One payload of the request, and what the reader makes of it. */
      type PayloadCase = {
        readonly payload: unknown;
        readonly reads: { readonly accountId: string; readonly refresh: boolean } | null;
      };
      const cases: readonly PayloadCase[] = [
        { payload: { accountId: 'a1' }, reads: { accountId: 'a1', refresh: false } },
        { payload: { accountId: 'a1', refresh: true }, reads: { accountId: 'a1', refresh: true } },
        { payload: { accountId: 'a1', refresh: false }, reads: { accountId: 'a1', refresh: false } },
        { payload: { accountId: '' }, reads: null },
        { payload: { accountId: 7 }, reads: null },
        { payload: {}, reads: null },
        { payload: { accountId: 'a1', refresh: 'yes' }, reads: null },
        { payload: { accountId: 'a1', refresh: 1 }, reads: null },
        { payload: null, reads: null },
        { payload: 'a1', reads: null },
        { payload: [], reads: null },
      ];
      for (const item of cases) {
        const shown = JSON.stringify(item.payload) ?? String(item.payload);
        expect(readProviderModelsPayload(item.payload), shown).to.deep.equal(item.reads);
      }
    });
  });

  describe('the freshness of a catalog copy', () => {
    it('serves a copy inside the TTL, and none past the TTL, after a failed read, or before a first read', () => {
      const cases: readonly { readonly copy: CoreProviderModels; readonly fresh: boolean }[] = [
        { copy: { models: [], fetchedAt: NOW, error: null }, fresh: true },
        { copy: { models: [], fetchedAt: NOW - PROVIDER_CATALOG_TTL_MS + 1, error: null }, fresh: true },
        { copy: { models: [], fetchedAt: NOW - PROVIDER_CATALOG_TTL_MS, error: null }, fresh: false },
        // A failed read keeps the models of the last good one, and holds no fresh copy.
        { copy: { models: [], fetchedAt: NOW, error: 'the models endpoint answered HTTP 503' }, fresh: false },
        { copy: { models: [], fetchedAt: null, error: null }, fresh: false },
      ];
      for (const item of cases) {
        expect(isProviderCatalogFresh(item.copy, NOW), String(item.copy.fetchedAt)).to.equal(item.fresh);
      }
    });
  });
});

describe('the model catalog cache of the worker core', () => {
  /** One catalog request the fake sender made. */
  interface Sent {
    readonly url: string;
    readonly authorization: string;
    readonly accept: string;
  }

  /** The answer the fake sender gives: the body for a status of 200, and the status itself. */
  interface Answer {
    body: unknown;
    status: number;
  }

  /** Builds the fake sender of a spec. Every request lands in `sent`, and each one reads the answer
   * the callback builds for its URL. A callback that returns a promise holds the request until it settles. */
  function fakeFetch(answer: (url: string) => Answer | Promise<Answer>): { fetch: CatalogFetch; sent: Sent[] } {
    const sent: Sent[] = [];
    return {
      sent,
      fetch: async (url, headers): Promise<CatalogResponse> => {
        sent.push({ url, authorization: headers.Authorization ?? '', accept: headers.Accept ?? '' });
        const { body, status } = await answer(url);
        return { ok: status === 200, status, json: async () => body };
      },
    };
  }

  const VENICE: ProviderAccount = {
    id: 'venice',
    label: 'Venice.AI',
    baseUrl: 'https://api.venice.ai/api/v1',
    apiKey: 'venice key',
    presetId: 'venice',
    models: [{ id: 'stored-model', vision: false }],
  };

  /** A Z.AI coding plan account. Its preset publishes no model list. */
  const ZAI: ProviderAccount = {
    id: 'zai',
    label: 'Z.AI Coding Plan',
    baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    apiKey: 'zai key',
    presetId: 'zai-coding',
    models: [{ id: 'glm-5.3', vision: false }],
  };

  /** The models endpoint of Venice in its live shape: a model the account does not store, and the
   * one it stores, which the live list sees as a vision model of 262,144 tokens. */
  const MODELS = {
    data: [
      {
        id: 'live-model',
        type: 'text',
        context_length: 1_000_000,
        model_spec: { availableContextTokens: 1_000_000, capabilities: { supportsVision: true } },
      },
      {
        id: 'stored-model',
        type: 'text',
        model_spec: { availableContextTokens: 262_144, capabilities: { supportsVision: true } },
      },
    ],
  };

  const registryOf = (accounts: readonly ProviderAccount[]): ProviderRegistry => ({
    accounts,
    defaultProviderId: accounts[0]?.id ?? null,
    defaultModel: null,
  });

  /** Builds the cache over a settings store that holds the accounts, with the sender and the other dependencies. */
  async function build(
    accounts: readonly ProviderAccount[],
    fetch: CatalogFetch,
    extra: Partial<ProviderCatalogDeps> = {},
  ): Promise<ProviderCatalog> {
    const settings = new WorkspaceSettingsStore(new MemoryBackend());
    await settings.saveProviderRegistry(registryOf(accounts));
    return new ProviderCatalog({ settings, fetch, now: () => NOW, ...extra });
  }

  it('reads the catalog once, serves the cache after, and sends no key to a public endpoint', async () => {
    const fake = fakeFetch(() => ({ body: MODELS, status: 200 }));
    const catalog = await build([VENICE], fake.fetch);
    const first = await catalog.listForAccount('venice');
    const second = await catalog.listForAccount('venice');
    expect(fake.sent).to.deep.equal([
      { url: 'https://api.venice.ai/api/v1/models', authorization: '', accept: 'application/json' },
    ]);
    expect(first.models.map((model) => model.id)).to.deep.equal(['live-model', 'stored-model']);
    expect(first).to.deep.equal({ models: first.models, fetchedAt: NOW, error: null });
    expect(second).to.deep.equal(first);
  });

  it('reads again on a refresh and after its TTL, and keeps the cache inside the TTL', async () => {
    let now = NOW;
    const fake = fakeFetch(() => ({ body: MODELS, status: 200 }));
    const catalog = await build([VENICE], fake.fetch, { now: () => now, ttlMs: 1_000 });
    await catalog.listForAccount('venice');
    now += 500;
    await catalog.listForAccount('venice');
    expect(fake.sent).to.have.lengthOf(1);
    await catalog.listForAccount('venice', true);
    expect(fake.sent).to.have.lengthOf(2);
    now += 1_001;
    const late = await catalog.listForAccount('venice');
    expect(fake.sent).to.have.lengthOf(3);
    expect(late.fetchedAt).to.equal(now);
  });

  it('answers no model and sends no request for an account whose preset publishes none, or that left the registry', async () => {
    const fake = fakeFetch(() => ({ body: MODELS, status: 200 }));
    const catalog = await build([VENICE, ZAI], fake.fetch);
    const none = { models: [], fetchedAt: null, error: null };
    expect(await catalog.listForAccount('zai')).to.deep.equal(none);
    expect(await catalog.listForAccount('gone')).to.deep.equal(none);
    expect(fake.sent).to.have.lengthOf(0);
  });

  it('keeps the last good catalog on a failed read, reports the failure, and clears it on the next good read', async () => {
    let answer: Answer = { body: MODELS, status: 200 };
    const fake = fakeFetch(() => answer);
    const catalog = await build([VENICE], fake.fetch);
    const good = await catalog.listForAccount('venice');
    answer = { body: { error: 'overloaded' }, status: 503 };
    const failed = await catalog.listForAccount('venice', true);
    expect(failed.models).to.deep.equal(good.models);
    expect(failed.fetchedAt).to.equal(NOW);
    expect(failed.error).to.equal('the models endpoint answered HTTP 503');
    // A failed read holds no cache: the next call reads again, with no refresh.
    answer = { body: MODELS, status: 200 };
    const recovered = await catalog.listForAccount('venice');
    expect(fake.sent).to.have.lengthOf(3);
    expect(recovered.error).to.equal(null);
  });

  it('reports a first read that fails or answers another shape, and holds no catalog from it', async () => {
    const failures: readonly { readonly answer: Answer; readonly error: string }[] = [
      { answer: { body: { error: 'nope' }, status: 401 }, error: 'the models endpoint answered HTTP 401' },
      { answer: { body: { models: [] }, status: 200 }, error: 'the models answer carries an unknown shape' },
    ];
    for (const failure of failures) {
      const fake = fakeFetch(() => failure.answer);
      const catalog = await build([VENICE], fake.fetch);
      expect(await catalog.listForAccount('venice'), failure.error).to.deep.equal({
        models: [],
        fetchedAt: null,
        error: failure.error,
      });
    }
  });

  it('reads the catalog again when the base URL of the account changes, and keeps it through a change of the key', async () => {
    const fake = fakeFetch(() => ({ body: MODELS, status: 200 }));
    const settings = new WorkspaceSettingsStore(new MemoryBackend());
    await settings.saveProviderRegistry(registryOf([VENICE]));
    const catalog = new ProviderCatalog({ settings, fetch: fake.fetch, now: () => NOW });
    await catalog.listForAccount('venice');
    // The endpoint is public, so the key of the account takes no part in the catalog.
    await settings.saveProviderRegistry(registryOf([{ ...VENICE, apiKey: 'another key' }]));
    await catalog.listForAccount('venice');
    expect(fake.sent).to.have.lengthOf(1);
    await settings.saveProviderRegistry(registryOf([{ ...VENICE, baseUrl: 'https://proxy.invalid/api/v1' }]));
    await catalog.listForAccount('venice');
    expect(fake.sent.map((request) => request.url)).to.deep.equal([
      'https://api.venice.ai/api/v1/models',
      'https://proxy.invalid/api/v1/models',
    ]);
  });

  it('sends the bearer key to a keyed endpoint, refuses one without a key, and reads again when the key changes', async () => {
    const keyedRead = (body: unknown): readonly ProviderCatalogModel[] | null => {
      const data = asRecord(body)?.data;
      return Array.isArray(data) ? (data as readonly ProviderCatalogModel[]) : null;
    };
    const KEYED: ProviderPreset = {
      id: 'keyed',
      label: 'Keyed',
      baseUrl: 'https://keyed.invalid/v1',
      models: { url: (baseUrl) => `${baseUrl.replace(/\/+$/, '')}/models`, read: keyedRead },
    };
    const account: ProviderAccount = { id: 'keyed', label: 'Keyed', baseUrl: KEYED.baseUrl, apiKey: 'keyed key', models: [] };
    const models = [{ id: 'm', vision: false, contextWindow: 1_000 }];
    const fake = fakeFetch(() => ({ body: { data: models }, status: 200 }));
    const presetOf: CatalogPresetResolver = () => KEYED;
    const settings = new WorkspaceSettingsStore(new MemoryBackend());
    await settings.saveProviderRegistry(registryOf([account]));
    const catalog = new ProviderCatalog({ settings, fetch: fake.fetch, presetOf, now: () => NOW });

    expect(await catalog.listForAccount('keyed')).to.deep.equal({ models, fetchedAt: NOW, error: null });
    expect(fake.sent[0]?.authorization).to.equal('Bearer keyed key');
    await settings.saveProviderRegistry(registryOf([{ ...account, apiKey: '' }]));
    expect(await catalog.listForAccount('keyed')).to.deep.equal({
      models: [],
      fetchedAt: null,
      error: 'An API key is required to list models.',
    });
    expect(fake.sent).to.have.lengthOf(1);
    await settings.saveProviderRegistry(registryOf([{ ...account, apiKey: 'rotated key' }]));
    await catalog.listForAccount('keyed');
    expect(fake.sent.map((request) => request.authorization)).to.deep.equal(['Bearer keyed key', 'Bearer rotated key']);
  });

  it('joins one read for the callers that ask at the same time', async () => {
    let release!: (answer: Answer) => void;
    const pending = new Promise<Answer>((resolve) => {
      release = resolve;
    });
    const fake = fakeFetch(() => pending);
    const catalog = await build([VENICE], fake.fetch);
    const first = catalog.listForAccount('venice');
    const second = catalog.listForAccount('venice');
    release({ body: MODELS, status: 200 });
    const [left, right] = await Promise.all([first, second]);
    expect(fake.sent).to.have.lengthOf(1);
    expect(left).to.deep.equal(right);
    expect(left.models).to.have.lengthOf(2);
  });

  it('warms the cache of every account with a catalog, and sends nothing for the others', async () => {
    const fake = fakeFetch(() => ({ body: MODELS, status: 200 }));
    const catalog = await build([VENICE, ZAI], fake.fetch);
    await catalog.prefetch();
    expect(fake.sent.map((request) => request.url)).to.deep.equal(['https://api.venice.ai/api/v1/models']);
    expect((await catalog.listForAccount('venice')).models).to.have.lengthOf(2);
    expect(fake.sent).to.have.lengthOf(1);
  });

  it('answers the live facts for a stored model, and the stored ones where the catalog says nothing', async () => {
    const body = {
      data: [
        ...MODELS.data,
        // A live entry that publishes no window keeps the window the account stores.
        { id: 'thin', type: 'text', model_spec: { capabilities: { supportsVision: false } } },
      ],
    };
    const fake = fakeFetch(() => ({ body, status: 200 }));
    const catalog = await build([VENICE], fake.fetch);
    const account: ProviderAccount = {
      ...VENICE,
      models: [
        { id: 'stored-model', vision: false },
        { id: 'thin', vision: true, contextWindow: 5_000 },
        { id: 'manual', vision: true, contextWindow: 123_456 },
      ],
    };
    // Before any read, the stored facts answer.
    expect(catalog.resolveModel(account, 'stored-model')).to.deep.equal({ vision: false, contextWindow: null });
    await catalog.listForAccount('venice');
    const cases: readonly {
      readonly modelId: string | null;
      readonly reads: { readonly vision: boolean; readonly contextWindow: number | null };
    }[] = [
      // The live list sees images and a window of 262,144 tokens.
      { modelId: 'stored-model', reads: { vision: true, contextWindow: 262_144 } },
      { modelId: 'thin', reads: { vision: false, contextWindow: 5_000 } },
      // A model the list does not name keeps every stored fact.
      { modelId: 'manual', reads: { vision: true, contextWindow: 123_456 } },
      { modelId: null, reads: { vision: false, contextWindow: null } },
    ];
    for (const item of cases) {
      expect(catalog.resolveModel(account, item.modelId), String(item.modelId)).to.deep.equal(item.reads);
    }
  });

  it('starts with one read, and a second start arms no second read', async () => {
    const fake = fakeFetch(() => ({ body: MODELS, status: 200 }));
    // The interval reads an hour, so no interval tick lands inside the spec.
    const catalog = await build([VENICE], fake.fetch, { ttlMs: 60 * 60_000 });
    catalog.start();
    catalog.start();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(fake.sent).to.have.lengthOf(1);
  });

  it('reads each catalog again when its TTL passes, so a reader that asks for nothing sees the change', async () => {
    let answer: Answer = { body: MODELS, status: 200 };
    const fake = fakeFetch(() => answer);
    // The clock moves with the timer, so the entry of the first read goes stale.
    const catalog = await build([VENICE], fake.fetch, { ttlMs: 15, now: Date.now });
    catalog.start();
    expect((await catalog.listForAccount('venice')).models).to.have.lengthOf(2);
    // The provider now sees the stored model as a text model of a million tokens.
    answer = {
      body: {
        data: [{ id: 'stored-model', type: 'text', model_spec: { availableContextTokens: 1_000_000, capabilities: { supportsVision: false } } }],
      },
      status: 200,
    };
    const deadline = Date.now() + 1_000;
    while (catalog.resolveModel(VENICE, 'stored-model').vision && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
    }
    expect(fake.sent.length).to.be.at.least(2);
    expect(catalog.resolveModel(VENICE, 'stored-model')).to.deep.equal({ vision: false, contextWindow: 1_000_000 });
  });
});
