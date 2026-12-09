/**
 * The live model catalog cache of the worker core. It fetches the model list of each provider
 * account whose preset defines a `models` reader (for example Venice.AI `GET /models`), caches
 * the entries in memory under a TTL, reads each catalog again when the TTL passes, and lets the
 * chat engine and the settings pane read exact context windows and vision flags without manual
 * configuration.
 */

import {
  presetOfAccount,
  type ProviderCatalogModel,
  type ProviderModelsSource,
  type ProviderPreset,
} from '../shared/provider-presets/index.js';
import { PROVIDER_CATALOG_TTL_MS, type CoreProviderModels } from '../shared/core-api.js';
import type { ProviderAccount } from '../shared/workspace.js';
import type { WorkspaceSettingsStore } from '../storage/settings-store.js';
import { log } from './logger.js';

/** The answer of one catalog request, as far as the cache reads it. */
export interface CatalogResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** Sends one catalog request. The default is the fetch of the platform. */
export type CatalogFetch = (
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<CatalogResponse>;

/** Reads the preset of one account. The default is `presetOfAccount`. */
export type CatalogPresetResolver = (account: { presetId?: string; baseUrl: string }) => ProviderPreset | null;

/** The dependencies the catalog builds from. */
export interface ProviderCatalogDeps {
  /** The settings store of the workspace, which holds the provider registry. */
  readonly settings: WorkspaceSettingsStore;
  /** Sends one catalog request. The default is the fetch of the platform. */
  readonly fetch?: CatalogFetch;
  /** Reads the preset of an account. The specs inject one that answers a made-up preset. */
  readonly presetOf?: CatalogPresetResolver;
  /** How long one successful read stays fresh, in milliseconds. Default: one hour. */
  readonly ttlMs?: number;
  /** The clock, in epoch milliseconds. The default reads the system clock. */
  readonly now?: () => number;
}

/** The cap of one catalog request, in milliseconds. */
const CATALOG_TIMEOUT_MS = 10_000;

/** One cached catalog of a provider account. */
interface CatalogEntry {
  /** The base URL (and API key when non-public) this cache read from. */
  readonly endpoint: string;
  readonly models: readonly ProviderCatalogModel[];
  readonly byId: ReadonlyMap<string, ProviderCatalogModel>;
  readonly fetchedAt: number;
  readonly error: string | null;
}

/** Builds the cache key that detects a changed base URL or key on one account. */
function endpointKey(account: Pick<ProviderAccount, 'baseUrl' | 'apiKey'>, source: ProviderModelsSource): string {
  return JSON.stringify([account.baseUrl, source.public ? '' : account.apiKey]);
}

/** Fetches and caches live model catalogs for accounts whose preset exposes one. */
export class ProviderCatalog {
  private readonly deps: ProviderCatalogDeps;
  private readonly fetchCatalog: CatalogFetch;
  private readonly presetOf: CatalogPresetResolver;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CatalogEntry>();
  private readonly inflight = new Map<string, Promise<CoreProviderModels>>();
  /** The interval that reads every catalog again each time the TTL passes. */
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: ProviderCatalogDeps) {
    this.deps = deps;
    this.fetchCatalog = deps.fetch ?? ((url, headers, signal) => fetch(url, { headers, signal }));
    this.presetOf = deps.presetOf ?? presetOfAccount;
    this.ttlMs = deps.ttlMs ?? PROVIDER_CATALOG_TTL_MS;
    this.now = deps.now ?? ((): number => Date.now());
  }

  /** Warms the cache for every account whose preset exposes a model catalog, then reads each again
   * every TTL, so a catalog that changed reaches the engine and the phone with no click on Refresh. */
  start(): void {
    void this.prefetch();
    if (this.refreshTimer) {
      return;
    }
    const timer = setInterval(() => {
      void this.prefetch();
    }, this.ttlMs);
    // The timer never keeps the process alive on its own.
    timer.unref();
    this.refreshTimer = timer;
  }

  /** Prefetches any account whose catalog is absent, stale, or moved to another endpoint. Never throws. */
  async prefetch(): Promise<void> {
    let registry;
    try {
      registry = await this.deps.settings.loadProviderRegistry();
    } catch (error) {
      log.worker.providers.warning(
        `the provider registry could not be read for its models: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    const alive = new Set<string>();
    await Promise.all(
      registry.accounts.map(async (account) => {
        alive.add(account.id);
        const source = this.presetOf(account)?.models;
        if (!source) {
          this.entries.delete(account.id);
          return;
        }
        await this.readAccount(account, source, false);
      }),
    );
    for (const accountId of this.entries.keys()) {
      if (!alive.has(accountId)) {
        this.entries.delete(accountId);
      }
    }
  }

  /**
   * Lists the live models of one account. Returns cached entries while fresh unless `refresh` is
   * true. An account without a catalog preset answers an empty list and no error.
   */
  async listForAccount(accountId: string, refresh = false): Promise<CoreProviderModels> {
    const registry = await this.deps.settings.loadProviderRegistry();
    const account = registry.accounts.find((candidate) => candidate.id === accountId);
    if (!account) {
      this.entries.delete(accountId);
      return { models: [], fetchedAt: null, error: null };
    }
    const source = this.presetOf(account)?.models;
    if (!source) {
      this.entries.delete(accountId);
      return { models: [], fetchedAt: null, error: null };
    }
    return this.readAccount(account, source, refresh);
  }

  /**
   * Reads the effective vision flag and context window of one model: the cached catalog entry when
   * present for the account's current endpoint, else the stored `ModelEntry` fields.
   */
  resolveModel(
    account: ProviderAccount,
    modelId: string | null,
  ): { readonly vision: boolean; readonly contextWindow: number | null } {
    if (!modelId) {
      return { vision: false, contextWindow: null };
    }
    const stored = account.models.find((model) => model.id === modelId);
    const source = this.presetOf(account)?.models;
    if (source) {
      const cached = this.entries.get(account.id);
      if (cached && cached.endpoint === endpointKey(account, source)) {
        const live = cached.byId.get(modelId);
        if (live) {
          return {
            vision: live.vision,
            contextWindow: live.contextWindow ?? stored?.contextWindow ?? null,
          };
        }
      }
    }
    return {
      vision: stored?.vision ?? false,
      contextWindow: stored?.contextWindow ?? null,
    };
  }

  /** Serves from cache when fresh, or joins/starts one fetch for the account. */
  private readAccount(
    account: ProviderAccount,
    source: ProviderModelsSource,
    refresh: boolean,
  ): Promise<CoreProviderModels> {
    const url = source.url(account.baseUrl);
    if (!url) {
      return Promise.resolve({ models: [], fetchedAt: null, error: 'The provider base URL is invalid.' });
    }
    if (!source.public && !account.apiKey) {
      return Promise.resolve({ models: [], fetchedAt: null, error: 'An API key is required to list models.' });
    }
    const endpoint = endpointKey(account, source);
    const existing = this.entries.get(account.id);
    if (existing && existing.endpoint !== endpoint) {
      this.entries.delete(account.id);
    }
    const current = this.entries.get(account.id);
    if (!refresh && current && current.fetchedAt > 0 && !current.error && this.now() - current.fetchedAt < this.ttlMs) {
      return Promise.resolve({ models: current.models, fetchedAt: current.fetchedAt, error: null });
    }
    const pending = this.inflight.get(account.id);
    if (pending) {
      return pending;
    }
    const task = this.fetchAccount(account, source, url, endpoint, current).finally(() => {
      if (this.inflight.get(account.id) === task) {
        this.inflight.delete(account.id);
      }
    });
    this.inflight.set(account.id, task);
    return task;
  }

  /** Performs one fetch and updates the cache entry. Keeps the last good catalog on failure. */
  private async fetchAccount(
    account: ProviderAccount,
    source: ProviderModelsSource,
    url: string,
    endpoint: string,
    previous: CatalogEntry | undefined,
  ): Promise<CoreProviderModels> {
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (!source.public && account.apiKey) {
        headers.Authorization = `Bearer ${account.apiKey}`;
      }
      const response = await this.fetchCatalog(url, headers, AbortSignal.timeout(CATALOG_TIMEOUT_MS));
      if (!response.ok) {
        throw new Error(`the models endpoint answered HTTP ${response.status}`);
      }
      const models = source.read(await response.json());
      if (!models) {
        throw new Error('the models answer carries an unknown shape');
      }
      const fetchedAt = this.now();
      const byId = new Map(models.map((model) => [model.id, model]));
      this.entries.set(account.id, { endpoint, models, byId, fetchedAt, error: null });
      return { models, fetchedAt, error: null };
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      if (previous?.error !== message) {
        log.worker.providers.warning(`the models of provider "${account.label}" could not be read: ${message}`);
      }
      const models = previous?.models ?? [];
      const byId = previous?.byId ?? new Map<string, ProviderCatalogModel>();
      const fetchedAt = previous?.fetchedAt ?? 0;
      this.entries.set(account.id, { endpoint, models, byId, fetchedAt, error: message });
      return { models, fetchedAt: fetchedAt > 0 ? fetchedAt : null, error: message };
    }
  }
}
