/**
 * Shared contract for the selected working directory and the workspace settings.
 * Keep this file free of platform dependencies, so that every module can import it.
 */

import { isRecord } from './records.js';
import type { ProviderPlan } from './provider-usage.js';

/** The directory the user selected as the active workspace. */
export interface WorkspaceDirectory {
  /** Directory basename, for example "NodeWavenUI". */
  readonly name: string;
  /** Absolute filesystem path, for example "/home/user/WorkSpace/NodeWavenUI". */
  readonly path: string;
}

/**
 * Checks that a value is a valid WorkspaceDirectory.
 * Use this guard at module boundaries, where values do not come from the type system (DOM events, file objects).
 *
 * @param value The value to check. It can have any type.
 * @returns True when the value carries a non-empty name and a non-empty path, both strings.
 */
export function isWorkspaceDirectory(value: unknown): value is WorkspaceDirectory {
  if (typeof value !== 'object' || !value) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === 'string' &&
    candidate.name.length > 0 &&
    typeof candidate.path === 'string' &&
    candidate.path.length > 0
  );
}

/** Marker file that marks a folder as a NodeWavenUI workspace. */
export const WORKSPACE_MARKER_FILE = '.nodewavenui.json';

/** The name of the JSON settings file inside a workspace folder. */
export const WORKSPACE_SETTINGS_FILE = '.nodewavenui-settings.json';

/** The folder that holds the remote control certificate of a workspace. */
export const WORKSPACE_REMOTE_FOLDER = '.nodewavenui-remote';

/** A drive segment of a Windows path, which sits where a POSIX path keeps its root. */
const DRIVE_SEGMENT = /^[A-Za-z]:$/;

/** True when one path is absolute: a leading separator, or a drive letter with a separator as Windows writes it. */
export function isAbsolutePath(path: string): boolean {
  return /^[\\/]/.test(path) || /^[A-Za-z]:[\\/]/.test(path);
}

/** True when one path has the shape Windows writes: a drive letter with a separator, or the share
 * of a network root. Only such a path writes its separator as a backslash. In every other path a
 * backslash is a byte of a name, as on POSIX. */
function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

/**
 * Normalizes one path to comparable segments. The slash splits every path, and the backslash splits
 * a path of the Windows shape as well. Empty and dot segments drop, and a `..` folds into the
 * segment before it. A drive segment stays, and a `..` above the drive or above the root drops.
 * The function reads the text only: a symlink keeps its spelling.
 *
 * @param path The path to normalize.
 * @returns The segments, without the root or the drive.
 */
export function workspacePathSegments(path: string): readonly string[] {
  const segments: string[] = [];
  for (const segment of path.split(isWindowsPath(path) ? /[\\/]/ : '/')) {
    if (segment.length === 0 || segment === '.') {
      continue;
    }
    if (segment === '..') {
      const last = segments[segments.length - 1];
      if (last && !DRIVE_SEGMENT.test(last)) {
        segments.pop();
      }
      continue;
    }
    segments.push(segment);
  }
  return segments;
}

/**
 * True when one absolute path is a config file of the workspace: the marker, the settings file,
 * or anything under the remote certificate folder. These paths deny the agent by default, and
 * only an explicit path rule opens them. The paths compare as normalized segments, so a `..` or
 * a backslash segment never hides a config file under another folder.
 *
 * @param absolutePath The absolute path to test.
 * @param workspaceRoot The absolute path of the workspace directory.
 * @returns True when the path carries workspace configuration.
 */
export function isWorkspaceConfigPath(absolutePath: string, workspaceRoot: string): boolean {
  if (!isAbsolutePath(absolutePath)) {
    return false;
  }
  const root = workspacePathSegments(workspaceRoot);
  const segments = workspacePathSegments(absolutePath);
  if (segments.length <= root.length || !root.every((segment, index) => segment === segments[index])) {
    return false;
  }
  const first = segments[root.length];
  if (first === WORKSPACE_MARKER_FILE || first === WORKSPACE_SETTINGS_FILE) {
    return segments.length === root.length + 1;
  }
  return first === WORKSPACE_REMOTE_FOLDER;
}

/**
 * Builds the path of the JSON settings file of one workspace folder.
 *
 * @param directoryPath The absolute workspace folder path.
 * @returns The absolute settings file path.
 */
export function workspaceSettingsFilePath(directoryPath: string): string {
  return `${directoryPath.replace(/[\\/]+$/, '')}/${WORKSPACE_SETTINGS_FILE}`;
}

/** Identity and storage configuration of one workspace, kept in the marker file. */
export interface WorkspaceSettings {
  /** Display name of the workspace. */
  readonly name: string;
  /** Storage setup id, for example "plain" or "password". */
  readonly storageId: string;
  /** Non-secret storage configuration for the setup, for example the encryption suite. */
  readonly storageConfig: unknown;
  /** ISO date and time of the initialization. */
  readonly createdAt: string;
  /**
   * The app version that last wrote this workspace data, in "major.minor.patch" form.
   * The settings migration compares the first two numbers against the running app version,
   * so a patch release never migrates data. A missing version means the data predates versioning.
   */
  readonly version?: string;
}

/**
 * Checks that a value is a valid WorkspaceSettings.
 *
 * @param value The value to check. It can have any type.
 * @returns True when the value carries a name, a storage setup id, and a creation date, all strings.
 */
export function isWorkspaceSettings(value: unknown): value is WorkspaceSettings {
  if (typeof value !== 'object' || !value) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const versionValid = typeof candidate.version === 'undefined' || typeof candidate.version === 'string';
  return (
    typeof candidate.name === 'string' &&
    candidate.name.length > 0 &&
    typeof candidate.storageId === 'string' &&
    candidate.storageId.length > 0 &&
    typeof candidate.createdAt === 'string' &&
    candidate.createdAt.length > 0 &&
    versionValid
  );
}

/** The stored state of one plugin folder, kept in the `plugin-folders` record. */
export interface StoredPluginFolder {
  readonly enabled: boolean;
  /** The SHA-256 digest of the folder content at enable time. */
  readonly digest?: string;
}

/** The record the workspace settings hold, keyed by plugin folder name. */
export type StoredPluginFolders = Record<string, StoredPluginFolder>;

/** Connection settings of the inference provider, kept in the settings store. */
export interface ProviderSettings {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
}

/** One model an account offers, with its vision capability and context window size. */
export interface ModelEntry {
  /** The model id the endpoint knows. */
  readonly id: string;
  /** True when the model reads image parts. The chat gates images on this flag. */
  readonly vision: boolean;
  /** The context window of the model, in tokens. Absent when unset or unknown. */
  readonly contextWindow?: number;
}

/** One configured provider account with its own model list. */
export interface ProviderAccount {
  /** Stable identifier of the account. */
  readonly id: string;
  /** Display label of the account. */
  readonly label: string;
  /** Base URL of the OpenAI-compatible endpoint. */
  readonly baseUrl: string;
  /** Bearer key of the endpoint. */
  readonly apiKey: string;
  /** The id of the known endpoint preset the account follows, when it follows one. */
  readonly presetId?: string;
  /** The cycle settings of the account, when its endpoint reports an allowance: the reserve of the
   * task queue, and the facts the endpoint leaves out. */
  readonly plan?: ProviderPlan;
  /** The models the account offers. */
  readonly models: readonly ModelEntry[];
}

/** Every configured provider account plus the chat defaults. */
export interface ProviderRegistry {
  readonly accounts: readonly ProviderAccount[];
  /** The account the chats use by default, or null when none is chosen. */
  readonly defaultProviderId: string | null;
  /** The model the chats use by default, or null when none is chosen. */
  readonly defaultModel: string | null;
}

/** The registry without any account. */
export function emptyProviderRegistry(): ProviderRegistry {
  return { accounts: [], defaultProviderId: null, defaultModel: null };
}

/** The account the chats use: the chosen default, or the first one. */
export function effectiveDefaultAccount(registry: ProviderRegistry): ProviderAccount | null {
  return registry.accounts.find((account) => account.id === registry.defaultProviderId) ?? registry.accounts[0] ?? null;
}

/** The model the chats use: the chosen default when it belongs to the account, or the account's first. */
export function effectiveDefaultModel(registry: ProviderRegistry, account: ProviderAccount): string | null {
  const wanted = registry.defaultModel;
  if (wanted && account.models.some((model) => model.id === wanted)) {
    return wanted;
  }
  return account.models[0]?.id ?? null;
}

/** Reads the vision flag of one model of an account. An unknown model reads text only. */
export function modelVision(account: ProviderAccount, modelId: string | null): boolean {
  if (!modelId) {
    return false;
  }
  return account.models.find((model) => model.id === modelId)?.vision ?? false;
}

/** Reads the context window of one model of an account, in tokens. Null when the account is absent,
 * or the model is unset or unknown. */
export function modelContextWindow(
  account: ProviderAccount | undefined,
  modelId: string | null | undefined,
): number | null {
  if (!account || !modelId) {
    return null;
  }
  return account.models.find((model) => model.id === modelId)?.contextWindow ?? null;
}

/** Reads the display label of one model of an account: the id, plus the vision marker when the model sees images. */
export function modelDisplayName(account: ProviderAccount, modelId: string): string {
  return modelVision(account, modelId) ? `${modelId} · vision` : modelId;
}

/** Formats one token count for the chat status bar: plain below 1000, one decimal in k, two in M. */
export function formatTokenCount(count: number | undefined): string {
  // Zero tokens is a real count, so only a missing number shows the dash.
  if (typeof count !== 'number') {
    return '–';
  }
  // A count that rounds up to a thousand k reads in M, so no line shows `1000.0k`.
  if (count >= 999_950) {
    return `${(count / 1_000_000).toFixed(2)}M`;
  }
  return count < 1000 ? String(count) : `${(count / 1000).toFixed(1)}k`;
}

/** Formats one context window size in compact form, for example `1M`, `1.05M`, `262k`, or `32.8k`. */
export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${Number((tokens / 1_000_000).toFixed(2))}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return thousands >= 100 ? `${Math.round(thousands)}k` : `${Number(thousands.toFixed(1))}k`;
  }
  return String(tokens);
}

/** Formats one context window size for an editable field without losing precision on round-trip. */
export function formatContextInput(tokens: number | undefined): string {
  if (!tokens) {
    return '';
  }
  if (tokens % 1_000_000 === 0) {
    return `${tokens / 1_000_000}M`;
  }
  if (tokens % 1_000 === 0) {
    return `${tokens / 1_000}k`;
  }
  return String(tokens);
}

/** Formats the usage line of a chat, the same on every surface: the context tokens of the last
 * request over the context window of the model when the account sets one, then the output tokens
 * of the whole chat. A missing count reads as a dash, and zero reads as a count. */
export function formatUsageLine(
  used: number | undefined,
  window: number | null,
  output: number | undefined,
): string {
  return (
    window ?
      `ctx ${formatTokenCount(used)}/${formatContextWindow(window)} · out ${formatTokenCount(output)}` :
      `ctx ${formatTokenCount(used)} · out ${formatTokenCount(output)}`
  );
}

/**
 * Parses a user-entered context window size, in tokens. Accepts whole numbers (with optional commas
 * or spaces) and `k`/`M` shorthand such as `200k` or `1M`. Null when empty or invalid.
 */
export function parseContextWindow(text: string): number | null {
  const cleaned = text.trim().replace(/[,_\s]/g, '');
  const match = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(cleaned);
  if (!match) {
    return null;
  }
  const base = Number(match[1]);
  const suffix = match[2]?.toLowerCase();
  if (!suffix && !Number.isInteger(base)) {
    return null;
  }
  const factor = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
  const total = Math.round(base * factor);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

/** Reads a positive integer context window from an untyped field, or undefined when invalid. */
function readContextWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Reads one stored model entry: the current object form, or a plain id string from before the vision flag. */
function readModelEntry(value: unknown): ModelEntry | null {
  if (typeof value === 'string' && value.length > 0) {
    return { id: value, vision: false };
  }
  if (typeof value !== 'object' || !value) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || candidate.id.length === 0 || typeof candidate.vision !== 'boolean') {
    return null;
  }
  const contextWindow = readContextWindow(candidate.contextWindow);
  return {
    id: candidate.id,
    vision: candidate.vision,
    ...(contextWindow ? { contextWindow } : {}),
  };
}

/**
 * Reads the cycle settings of one stored account. A field that carries a wrong type or sits out
 * of its range drops out, so a damaged record never names a cycle day of zero or a negative allowance.
 *
 * @param value The value to read. It can have any type.
 * @returns The settings, or null when none of them holds.
 */
export function readProviderPlan(value: unknown): ProviderPlan | null {
  if (!isRecord(value)) {
    return null;
  }
  const plan: { cycleDay?: number; allowance?: number; reservePercent?: number } = {};
  if (typeof value.cycleDay === 'number' && Number.isInteger(value.cycleDay) && value.cycleDay >= 1 && value.cycleDay <= 31) {
    plan.cycleDay = value.cycleDay;
  }
  if (typeof value.allowance === 'number' && Number.isInteger(value.allowance) && value.allowance > 0) {
    plan.allowance = value.allowance;
  }
  if (typeof value.reservePercent === 'number' && Number.isFinite(value.reservePercent) && value.reservePercent >= 0 && value.reservePercent <= 100) {
    plan.reservePercent = value.reservePercent;
  }
  return Object.keys(plan).length > 0 ? plan : null;
}

/**
 * Checks that a value is a valid ProviderAccount.
 *
 * @param value The value to check. It can have any type.
 * @returns True when the value carries the account strings and a model entry list.
 */
function isProviderAccount(value: unknown): value is ProviderAccount {
  if (typeof value !== 'object' || !value) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.label === 'string' &&
    typeof candidate.baseUrl === 'string' &&
    typeof candidate.apiKey === 'string' &&
    (typeof candidate.presetId === 'undefined' ||
      (typeof candidate.presetId === 'string' && candidate.presetId.length > 0)) &&
    (typeof candidate.plan === 'undefined' || isRecord(candidate.plan)) &&
    Array.isArray(candidate.models) &&
    candidate.models.every((model) => readModelEntry(model))
  );
}

/**
 * Checks that a value is a valid ProviderRegistry.
 * Use this guard where the registry arrives without type backing, above all from the persisted record.
 *
 * @param value The value to check. It can have any type.
 * @returns True when the value carries an account list and the default selectors.
 */
export function isProviderRegistry(value: unknown): value is ProviderRegistry {
  if (typeof value !== 'object' || !value) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const defaultsValid =
    (typeof candidate.defaultProviderId === 'object' && !candidate.defaultProviderId) ||
    (typeof candidate.defaultProviderId === 'string' && candidate.defaultProviderId.length > 0);
  const defaultModelValid =
    (typeof candidate.defaultModel === 'object' && !candidate.defaultModel) ||
    typeof candidate.defaultModel === 'string';
  return (
    Array.isArray(candidate.accounts) &&
    candidate.accounts.every(isProviderAccount) &&
    defaultsValid &&
    defaultModelValid
  );
}

/**
 * Reads one stored provider registry and normalizes it.
 * The model list may hold the plain id strings from before the vision flag; they become
 * entries with the vision flag off. The cycle settings of an account keep their valid fields alone.
 * Use this where the registry loads from storage.
 *
 * @param value The value to read. It can have any type.
 * @returns The registry, or null when the value carries no valid registry.
 */
export function readProviderRegistry(value: unknown): ProviderRegistry | null {
  if (!isProviderRegistry(value)) {
    return null;
  }
  return {
    accounts: value.accounts.map((account) => {
      // The stored settings leave the record here: the reader hands back the valid fields alone.
      const { plan: storedPlan, ...rest } = account;
      const plan = readProviderPlan(storedPlan);
      return {
        ...rest,
        models: account.models.map((model) => readModelEntry(model) ?? { id: String(model), vision: false }),
        ...(plan ? { plan } : {}),
      };
    }),
    defaultProviderId: value.defaultProviderId,
    defaultModel: value.defaultModel,
  };
}

/**
 * Checks that a value is a valid ProviderSettings.
 * @param value The value to check. It can have any type.
 * @returns True when the value carries the three strings of the provider connection.
 */
export function isProviderSettings(value: unknown): value is ProviderSettings {
  if (typeof value !== 'object' || !value) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.baseUrl === 'string' &&
    typeof candidate.apiKey === 'string' &&
    typeof candidate.model === 'string'
  );
}
