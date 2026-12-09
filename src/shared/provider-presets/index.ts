/**
 * The catalog of known provider endpoints: the base URL the add form prefills, the
 * `beforeRequest` hook that gives each endpoint the last word on the outgoing request body, the
 * `usage` reader that reads the allowance of an account from its usage endpoint, and the `models`
 * reader that reads the live model list with its context sizes and capabilities.
 * One file per provider sits beside this index, so adding a provider touches nothing else.
 * An account records a preset id; a custom account with no preset runs the plain OpenAI dialect.
 */

import type { ProviderPlan, ProviderUsage } from '../provider-usage.js';
import { ZAI_API_PRESET, ZAI_CODING_PRESET } from './zai.js';
import { VENICE_PRESET } from './venice.js';

/** One model entry returned by a provider's live models endpoint. */
export interface ProviderCatalogModel {
  readonly id: string;
  /** Display name the provider publishes, when present. */
  readonly name?: string;
  /** True when the model accepts image inputs. */
  readonly vision: boolean;
  /** Context window of the model, in tokens, when published. */
  readonly contextWindow?: number;
  /** Maximum output completion tokens, when published. */
  readonly maxCompletionTokens?: number;
  /** True when the provider marks the model offline. */
  readonly offline?: boolean;
}

/** The model catalog endpoint of one preset, when the endpoint publishes model metadata. */
export interface ProviderModelsSource {
  /** Builds the URL of the models endpoint from the base URL of an account. Null when invalid. */
  readonly url: (baseUrl: string) => string | null;
  /** True when the endpoint answers without an API key. */
  readonly public?: boolean;
  /** Reads the parsed body of the answer into catalog entries. Null on an unknown shape. */
  readonly read: (body: unknown) => readonly ProviderCatalogModel[] | null;
}

/** One known provider endpoint. */
export interface ProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly baseUrl: string;
  /**
   * Rewrites the outgoing request body of every call. It runs after the standard OpenAI build,
   * before the request leaves, and may change or add any field — so an endpoint quirk needs no
   * support in the provider core.
   */
  readonly beforeRequest?: (body: Record<string, unknown>) => void;
  /** The usage endpoint of the preset, when it reports the allowance of an account. */
  readonly usage?: ProviderUsageSource;
  /** The model catalog endpoint of the preset, when it publishes models with context sizes. */
  readonly models?: ProviderModelsSource;
}

/** The usage endpoint of one preset: the allowance of an account and the windows of its cycle. */
export interface ProviderUsageSource {
  /** Builds the URL of the usage endpoint from the base URL of an account. Null when the base URL
   * names no origin. */
  readonly url: (baseUrl: string) => string | null;
  /** Reads the parsed body of the answer. Null when the body carries no allowance. The cycle
   * settings of the account name the facts the endpoint does not report. */
  readonly read: (body: unknown, plan: ProviderPlan | undefined, now: number) => ProviderUsage | null;
  /** True when the endpoint reports no cycle of its own: the cycle day and the allowance of the
   * account name it, and the settings card offers an input for each. */
  readonly needsCycle?: boolean;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [ZAI_CODING_PRESET, ZAI_API_PRESET, VENICE_PRESET];

/** Reads one preset by id. Null for an absent or unknown id. */
export function providerPresetOf(id: string | undefined): ProviderPreset | null {
  return PROVIDER_PRESETS.find((preset) => preset.id === id) ?? null;
}

/** Strips trailing slashes so URL matches ignore trailing-slash spelling. */
function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Reads the preset of one account: the recorded id first, then a base URL match, so an account
 * added before the catalog or by hand still earns its hook. Null when nothing matches. */
export function presetOfAccount(account: { presetId?: string; baseUrl: string }): ProviderPreset | null {
  const normalized = normalizeBaseUrl(account.baseUrl);
  const byUrl = PROVIDER_PRESETS.find((preset) => normalizeBaseUrl(preset.baseUrl) === normalized) ?? null;
  return providerPresetOf(account.presetId) ?? byUrl;
}
