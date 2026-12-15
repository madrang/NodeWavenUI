/**
 * The settings pane of the workspace window: every section the gear opens in the center
 * workspace. The view owns the settings state of the workspace — the provider registry, the
 * MCP endpoints, the storage sharing, the known paths, and the workspace preferences — and
 * persists every change through the settings store.
 */

import type { ThinkingLevel } from '../providers/provider.js';
import type { StorageSetup } from './plugins.js';
import type { McpEndpoint, McpEndpoints } from '../shared/mcp-endpoints.js';
import { endpointLabelCollisions, sanitizeEndpointLabel } from '../shared/mcp-endpoints.js';
import { PATH_RULE_MODES, type PathRule, type PathRuleMode } from '../shared/permissions.js';
import type { ModelEntry, ProviderAccount, ProviderRegistry } from '../shared/workspace.js';
import {
  effectiveDefaultAccount,
  effectiveDefaultModel,
  emptyProviderRegistry,
  formatContextInput,
  formatContextWindow,
  isAbsolutePath,
  parseContextWindow,
  readProviderPlan,
} from '../shared/workspace.js';
import { joinPath, statPath } from './file-system.js';
import { PROVIDER_PRESETS, presetOfAccount, type ProviderCatalogModel } from '../shared/provider-presets/index.js';
import {
  RESERVE_PERCENT_DEFAULT,
  windowUnderReserve,
  type ProviderPlan,
  type UsageWindow,
} from '../shared/provider-usage.js';
import { readBridge, type NodeWavenBridge } from '../shared/bridge.js';
import {
  isProviderCatalogFresh,
  type CoreAgentToolInfo,
  type CoreProviderModels,
  type CoreUsageReading,
} from '../shared/core-api.js';
import { isRecord } from '../shared/records.js';
import { attachPickList, type PickListItem } from './pick-list/pick-list.js';
import { agentToolRule } from '../shared/permissions.js';
import type { McpClientSurface } from './mcp-client-adapter.js';
import type { McpHostHandle } from '../shared/window-tools.js';
import type { PermissionGate } from './permission-gate.js';
import { PluginFieldGroup } from './plugin-fields.js';
import { requireElement } from './dom.js';
import type { WorkspaceSettingsStore } from '../storage/settings-store.js';
import {
  EMPTY_SHARED_STORAGES,
  type StorageShareRegistry,
  type SharedStoragesRecord,
  type StorageAccess,
  type SharedStorageEntry,
} from '../storage/share-registry.js';
import { applyTheme, resolveThemeId, THEMES } from './theme.js';
import { applyCardWrap } from './views/chat/view.js';
import { FRAME_MODES, resolveFrameMode } from './frame-mode.js';
import { currentLanguage, LANGUAGES, LANGUAGE_MIRROR_KEY, translateMessage } from './locale/index.js';
import { log } from './logger.js';
import type { PluginFolderController } from './plugin-folders.js';
import { ProviderStates } from './provider-states.js';

/** The settings label of each path rule mode. */
const PATH_RULE_LABELS: Readonly<Record<PathRuleMode, string>> = {
  allow: 'Free read and write',
  'ask-write': 'Ask on write',
  ask: 'Ask on read and write',
  deny: 'Deny',
};

/** Splits one command line into the executable and its arguments, honoring double-quoted pieces. */
function splitCommandLine(line: string): { readonly command: string; readonly args: readonly string[] } {
  const parts = line.trim().match(/"([^"]*)"|(\S+)/g) ?? [];
  const pieces = parts.map((part) =>
    part.length >= 2 && part.startsWith('"') && part.endsWith('"') ? part.slice(1, -1) : part,
  );
  return { command: pieces[0] ?? '', args: pieces.slice(1) };
}

/** The status-bar display name of one model: the id, plus the vision marker when the model sees images. */
export { modelDisplayName } from '../shared/workspace.js';

/** True for a whole number. The reader of the cycle settings narrows the number of one field with it. */
function isWholeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

/** Reads one amount in its compact form, for the pill of a usage window. */
function compactAmount(value: number): string {
  return new Intl.NumberFormat(currentLanguage(), { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

/** Reads one amount in full, for the tooltip of a usage window. */
function fullAmount(value: number): string {
  return new Intl.NumberFormat(currentLanguage()).format(value);
}

/** Reads the text of the pill of one usage window, for example `7.4K/12K · 5 h`, `68 % · week`, or
 * `43.3K · balance`. */
function windowPillText(window: UsageWindow): string {
  if (window.limit) {
    return `${compactAmount(window.remaining)}/${compactAmount(window.limit)} · ${window.label}`;
  }
  if (typeof window.remainingPercent === 'number') {
    return `${window.remainingPercent} % · ${window.label}`;
  }
  return `${compactAmount(window.remaining)} · ${window.label}`;
}

/** Reads the tooltip of one usage window: the amounts in full or the share that remains, the reset,
 * the reserve line when the window sits under it, the failure of the last read, and the stale line. */
function windowToolTip(window: UsageWindow, reading: CoreUsageReading, low: boolean): string {
  const name = window.label.slice(0, 1).toUpperCase() + window.label.slice(1);
  const resets = window.resetsAt ? ` Resets at ${new Date(window.resetsAt).toLocaleString(currentLanguage())}.` : '';
  let left: string;
  if (window.limit) {
    const share = Math.floor((window.remaining / window.limit) * 100);
    left = `${fullAmount(window.remaining)} of ${fullAmount(window.limit)} credits left (${share} %).`;
  } else if (typeof window.remainingPercent === 'number') {
    left = `About ${window.remainingPercent} % of the allowance left. The provider reports no amounts.`;
  } else {
    left = `${fullAmount(window.remaining)} credits left.`;
  }
  const lines = [`${name}: ${left}${resets}`];
  if (low && reading.permitted) {
    lines.push(`Under the reserve of ${reading.reservePercent} %. Queued tasks wait.`);
  }
  // A failed read keeps the numbers of the read before it, so the tooltip names the failure.
  if (reading.error) {
    lines.push(`The last read failed: ${reading.error} The numbers are from the read before it.`);
  }
  if (reading.stale) {
    lines.push('The reading is stale: it holds no task.');
  }
  return lines.join('\n');
}

/** The cycle settings of one account as its card holds them: the inputs, and the reader that turns
 * them into settings or into the refusal of a field that holds no valid value. */
interface PlanFields {
  readonly element: HTMLElement;
  read(): { readonly plan: ProviderPlan | null; readonly error: string | null };
}

/** One pill of the head of a provider card. The tone `low` marks an account under its reserve or
 * without access, and `tripped` a tripped account. */
function buildProviderPill(text: string, title: string, tone: '' | 'low' | 'tripped'): HTMLElement {
  const pill = document.createElement('span');
  pill.className = tone ? `provider-pill ${tone}` : 'provider-pill';
  pill.textContent = text;
  pill.title = title;
  return pill;
}

/** The services and callbacks the settings view works with. The chat reacts to registry changes,
 * and the agent tool listing reads the tool list of the chat engine. */
export interface SettingsViewDeps {
  onRegistryChange(): void;
  listAgentTools(): readonly CoreAgentToolInfo[];
  readonly workspacePath?: string;
}

/** Drives the settings pane of the workspace window. */
export class SettingsView {
  private readonly store: WorkspaceSettingsStore;
  private readonly permissionGate: PermissionGate | null;
  private readonly mcpClients: McpClientSurface;
  private readonly storageShares: StorageShareRegistry;
  private readonly storageSetups: readonly StorageSetup[];
  private readonly storageLabel: string;
  private readonly pluginFolders: PluginFolderController;
  private readonly deps: SettingsViewDeps;
  private mcpHost: McpHostHandle | null = null;
  private providerRegistry: ProviderRegistry = emptyProviderRegistry();
  private mcpEndpoints: McpEndpoints = { endpoints: [] };
  private sharedStorages: SharedStoragesRecord = EMPTY_SHARED_STORAGES;
  private pathRuleList: readonly PathRule[] = [];
  /** How many provider rounds one message may spend on tool calls. Null means no limit. */
  private turnLimit: number | null = null;
  /** The cap of the workspace on the task sessions that run at the same time. Null means no cap. */
  private taskConcurrency: number | null = null;
  /** The default ask limit of the workspace, for a task that sets none. Null means no limit, and
   * zero turns asking off. */
  private taskAskLimit: number | null = null;
  /** The default reasoning effort of the chats. Null means the endpoint default. */
  private thinkingDefault: ThinkingLevel | null = null;
  /** The health of the provider accounts as the core reports it: the breaker and the allowance of each. */
  private readonly providerStates = new ProviderStates();
  /** Cached live model catalogs per provider account, for presets whose endpoint lists models. */
  private readonly providerCatalogs = new Map<string, CoreProviderModels>();
  /** In-flight catalog fetches per provider account, so concurrent opens share one request. */
  private readonly catalogLoads = new Map<string, Promise<CoreProviderModels>>();

  private readonly providerList = requireElement<HTMLElement>('#provider-list');
  private readonly providerAdd = requireElement<HTMLDetailsElement>('#provider-add');
  private readonly providerAddForm = requireElement<HTMLFormElement>('#provider-add-form');
  private readonly providerAddPreset = requireElement<HTMLSelectElement>('#provider-add-preset');
  private readonly providerAddLabel = requireElement<HTMLInputElement>('#provider-add-label');
  private readonly providerAddUrl = requireElement<HTMLInputElement>('#provider-add-url');
  private readonly providerAddKey = requireElement<HTMLInputElement>('#provider-add-key');
  private readonly providerAddSubmit = requireElement<HTMLButtonElement>('#provider-add-submit');
  private readonly providerStatus = requireElement<HTMLElement>('#provider-status');
  private readonly mcpEndpointList = requireElement<HTMLElement>('#mcp-endpoint-list');
  private readonly mcpEndpointAddForm = requireElement<HTMLFormElement>('#mcp-endpoint-add-form');
  private readonly mcpAddLabel = requireElement<HTMLInputElement>('#mcp-add-label');
  private readonly mcpAddKind = requireElement<HTMLSelectElement>('#mcp-add-kind');
  private readonly mcpAddUrl = requireElement<HTMLInputElement>('#mcp-add-url');
  private readonly mcpAddToken = requireElement<HTMLInputElement>('#mcp-add-token');
  private readonly mcpAddCommand = requireElement<HTMLInputElement>('#mcp-add-command');
  private readonly mcpAddMode = requireElement<HTMLSelectElement>('#mcp-add-mode');
  private readonly mcpAddUrlField = requireElement<HTMLElement>('#mcp-add-url-field');
  private readonly mcpAddTokenField = requireElement<HTMLElement>('#mcp-add-token-field');
  private readonly mcpAddCommandField = requireElement<HTMLElement>('#mcp-add-command-field');
  private readonly mcpEndpointStatus = requireElement<HTMLElement>('#mcp-endpoint-status');
  private readonly shareList = requireElement<HTMLElement>('#storage-share-list');
  private readonly shareAdd = requireElement<HTMLDetailsElement>('#storage-share-add');
  private readonly shareAddForm = requireElement<HTMLFormElement>('#storage-share-add-form');
  private readonly shareLabel = requireElement<HTMLInputElement>('#storage-share-label');
  private readonly shareSetup = requireElement<HTMLSelectElement>('#storage-share-setup');
  private readonly shareFields = requireElement<HTMLElement>('#storage-share-fields');
  private readonly shareAccess = requireElement<HTMLSelectElement>('#storage-share-access');
  private readonly shareStatus = requireElement<HTMLElement>('#storage-share-status');
  private readonly agentToolList = requireElement<HTMLElement>('#agent-tool-list');
  private readonly pluginFolderList = requireElement<HTMLElement>('#plugin-folder-list');

  /**
   * @param store The settings store of the workspace.
   * @param permissionGate The permission gate of the workspace, or null before one exists.
   * @param mcpClients The MCP client manager of the workspace.
   * @param storageShares The storage sharing registry of the workspace.
   * @param storageSetups The registered storage setups, for the add form.
   * @param storageLabel The display label of the storage the workspace uses.
   * @param pluginFolders The plugin folder controller.
   * @param deps The services and callbacks of the chat.
   */
  constructor(
    store: WorkspaceSettingsStore,
    permissionGate: PermissionGate | null,
    mcpClients: McpClientSurface,
    storageShares: StorageShareRegistry,
    storageSetups: readonly StorageSetup[],
    storageLabel: string,
    pluginFolders: PluginFolderController,
    deps: SettingsViewDeps,
  ) {
    this.store = store;
    this.permissionGate = permissionGate;
    this.mcpClients = mcpClients;
    this.storageShares = storageShares;
    this.storageSetups = storageSetups;
    this.storageLabel = storageLabel;
    this.pluginFolders = pluginFolders;
    this.deps = deps;
  }

  /** The provider registry the chats resolve their connection from. */
  get registry(): ProviderRegistry {
    return this.providerRegistry;
  }

  /** The configured MCP endpoints, disabled ones included. */
  get mcpEndpointRecord(): McpEndpoints {
    return this.mcpEndpoints;
  }

  private readonly pathRuleListeners = new Set<() => void>();

  /** The known paths the file tools check every access against. */
  get pathRules(): readonly PathRule[] {
    return this.pathRuleList;
  }

  /** Subscribes one listener to known path saves. Returns the unsubscribe call. */
  onPathRulesChange(listener: () => void): () => void {
    this.pathRuleListeners.add(listener);
    return () => {
      this.pathRuleListeners.delete(listener);
    };
  }

  /** How many provider rounds one message may spend on tool calls. Null means no limit. */
  get agentTurnLimit(): number | null {
    return this.turnLimit;
  }

  /** The cap of the workspace on its parallel task sessions. Null means no cap. */
  get taskConcurrencyLimit(): number | null {
    return this.taskConcurrency;
  }

  /** The default reasoning effort of the chats. Null means the endpoint default. */
  get agentThinkingDefault(): ThinkingLevel | null {
    return this.thinkingDefault;
  }

  /**
   * Loads the settings records, applies them to the services, and wires every section of the pane.
   *
   * @param mcpHost The running MCP host handle, or null when the host stays off.
   */
  async initialize(mcpHost: McpHostHandle | null): Promise<void> {
    this.mcpHost = mcpHost;
    requireElement<HTMLElement>('#workspace-storage-mode').textContent = translateMessage('settings', 'storage', 'mode', { label: this.storageLabel });
    try {
      this.providerRegistry = await this.store.loadProviderRegistry();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`could not read the provider registry: ${message}`);
    }
    this.syncProviderCors();
    try {
      this.mcpEndpoints = await this.store.loadMcpEndpoints();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`could not read the MCP endpoints: ${message}`);
    }
    try {
      this.sharedStorages = await this.store.loadSharedStorages();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`could not read the storage sharing: ${message}`);
    }
    try {
      this.pathRuleList = await this.store.loadPathRules();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`could not read the path rules: ${message}`);
    }
    void this.mcpClients.applyEndpoints(this.mcpEndpoints);
    this.mcpClients.subscribe(() => {
      this.renderMcpEndpoints();
      this.renderAgentTools();
    });
    this.storageShares.applyRecord(this.sharedStorages);
    await this.initializeThemeControls();
    await this.initializeFrameControls();
    await this.initializeLanguageControls();
    await this.initializeWrapControl();
    await this.initializeAgentTurnControls();
    this.initializeMcpHostSection();
    this.initializeMcpEndpointsSection();
    this.initializeKnownPathsSection();
    this.initializeStorageShareSection();
    void this.initializeRemoteSection();
  }

  /**
   * Seeds the agent tool defaults and renders the sections that need the permission gate ready:
   * the agent tools, the plugin folders, and the provider cards.
   */
  async start(): Promise<void> {
    await this.seedAgentToolDefaults();
    // The direct render covers a launch that seeds nothing and fires no gate or connection event.
    this.renderAgentTools();
    this.renderPluginFolders();
    this.initializeProviderSection();
  }

  /** Reads the bridge of the workspace window for the core requests of the remote section. */
  private core(): NodeWavenBridge | null {
    return readBridge();
  }

  /** Wires the remote control section: the server toggle, the pairing token, the QR, and the password. */
  private async initializeRemoteSection(): Promise<void> {
    const bridge = this.core();
    if (!bridge) {
      return;
    }
    const enabledField = requireElement<HTMLInputElement>('#remote-enabled');
    const portField = requireElement<HTMLInputElement>('#remote-port');
    const bindField = requireElement<HTMLSelectElement>('#remote-bind');
    const plainHttpField = requireElement<HTMLInputElement>('#remote-plain-http');
    const closeBehaviorField = requireElement<HTMLSelectElement>('#close-behavior');
    const originLine = requireElement<HTMLElement>('#remote-origin');
    const tokenField = requireElement<HTMLInputElement>('#remote-token');
    const qrImage = requireElement<HTMLImageElement>('#remote-qr-image');
    const passwordField = requireElement<HTMLInputElement>('#remote-password');
    type RemoteConfig = {
      enabled: boolean;
      port: number;
      bind: string;
      allowPlainHttp: boolean;
      origin: string | null;
      /** The addresses the host may bind, from the latest answer. */
      interfaces?: string[];
    };
    let interfaces: readonly string[] = [];
    const fillInterfaces = (list: readonly string[]): void => {
      interfaces = list;
      bindField.replaceChildren(
        ...list.map((address) => {
          const option = document.createElement('option');
          option.value = address;
          option.textContent = address === '0.0.0.0' ? translateMessage('settings', 'remoteControl', 'bindAll') : address;
          return option;
        }),
      );
    };
    const apply = (config: RemoteConfig): void => {
      enabledField.checked = config.enabled;
      portField.value = String(config.port);
      plainHttpField.checked = config.allowPlainHttp;
      fillInterfaces(config.interfaces ?? interfaces);
      bindField.value = config.bind;
      originLine.textContent = config.enabled ? `The phone page answers on ${config.origin ?? 'the configured address'}.` : 'The server stays off.';
    };
    try {
      apply((await bridge.core.request('remote.config.get')) as RemoteConfig);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      originLine.textContent = `The remote section failed: ${message}`;
      return;
    }
    const save = async (): Promise<void> => {
      const config = {
        enabled: enabledField.checked,
        port: Number.parseInt(portField.value, 10),
        bind: bindField.value,
        allowPlainHttp: plainHttpField.checked,
      };
      if (!Number.isInteger(config.port) || config.port <= 0 || config.port >= 65536) {
        originLine.textContent = 'The port needs a number between 1 and 65535.';
        return;
      }
      try {
        const answer = (await bridge.core.request('remote.config.save', config)) as { origin?: string; interfaces?: string[] };
        apply({
          ...config,
          origin: answer?.origin ?? null,
          ...(answer?.interfaces ? { interfaces: answer.interfaces } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        originLine.textContent = `The configuration could not be saved: ${message}`;
      }
    };
    enabledField.addEventListener('change', () => {
      void save();
    });
    plainHttpField.addEventListener('change', () => {
      void save();
    });
    portField.addEventListener('change', () => {
      void save();
    });
    bindField.addEventListener('change', () => {
      void save();
    });
    try {
      closeBehaviorField.value = await this.store.loadCloseBehavior();
    } catch {
      closeBehaviorField.value = 'quit';
    }
    closeBehaviorField.addEventListener('change', () => {
      const behavior = closeBehaviorField.value === 'tray' ? 'tray' : 'quit';
      void this.store.saveCloseBehavior(behavior).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the close behavior could not be saved: ${message}`);
      });
    });
    requireElement<HTMLButtonElement>('#remote-token-show').addEventListener('click', () => {
      void bridge.core
        .request('remote.token.show')
        .then((token) => {
          tokenField.value = typeof token === 'string' ? token : '';
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          originLine.textContent = `The pairing token could not be read: ${message}`;
        });
    });
    requireElement<HTMLButtonElement>('#remote-token-renew').addEventListener('click', () => {
      void bridge.core
        .request('remote.token.renew')
        .then((token) => {
          tokenField.value = typeof token === 'string' ? token : '';
          originLine.textContent = 'The pairing token was renewed. Pair the phone again with the new token.';
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          originLine.textContent = `The pairing token could not be renewed: ${message}`;
        });
    });
    requireElement<HTMLButtonElement>('#remote-token-copy').addEventListener('click', () => {
      void bridge.core
        .request('remote.token.show')
        .then((token) => (typeof token === 'string' ? navigator.clipboard.writeText(token) : Promise.reject(new Error('No token.'))))
        .then(() => {
          tokenField.value = 'Copied.';
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          log.settings.warning(`the remote token could not be copied: ${message}`);
        });
    });
    requireElement<HTMLButtonElement>('#remote-qr').addEventListener('click', () => {
      // The second press hides the code again, so the pane keeps its size while nobody pairs.
      if (!qrImage.hidden) {
        qrImage.hidden = true;
        return;
      }
      void bridge.core
        .request('remote.qr')
        .then((image) => {
          if (typeof image === 'string') {
            qrImage.src = image;
            qrImage.hidden = false;
          }
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          originLine.textContent = `The QR code failed: ${message}`;
        });
    });
    requireElement<HTMLButtonElement>('#remote-password-set').addEventListener('click', () => {
      const password = passwordField.value;
      if (password.length < 8) {
        originLine.textContent = 'The remote password needs at least eight characters.';
        return;
      }
      void bridge.core
        .request('remote.password.set', { password })
        .then(() => {
          passwordField.value = '';
          originLine.textContent = 'The remote password was set.';
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          originLine.textContent = `The remote password could not be set: ${message}`;
        });
    });
    requireElement<HTMLButtonElement>('#remote-password-clear').addEventListener('click', () => {
      void bridge.core
        .request('remote.password.clear')
        .then(() => {
          passwordField.value = '';
          originLine.textContent = 'The remote password was cleared. The token stays the only credential.';
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          originLine.textContent = `The remote password could not be cleared: ${message}`;
        });
    });
  }
  /** Wires the MCP host section. The section stays hidden while the host stays off. */
  private initializeMcpHostSection(): void {
    const section = requireElement<HTMLFieldSetElement>('#mcp-host-section');
    const host = this.mcpHost;
    if (!host) {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    requireElement<HTMLElement>('#mcp-host-endpoint').textContent = host.endpoint;
    const tokenField = requireElement<HTMLInputElement>('#mcp-host-token');
    requireElement<HTMLButtonElement>('#mcp-token-show').addEventListener('click', () => {
      tokenField.value = host.readAccessToken();
    });
    requireElement<HTMLButtonElement>('#mcp-token-copy').addEventListener('click', () => {
      void navigator.clipboard
        .writeText(host.readAccessToken())
        .then(() => {
          tokenField.value = host.readAccessToken();
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          log.settings.warning(`the MCP host token could not be copied: ${message}`);
        });
    });
  }

  /** Renders and wires the known paths section: one row per path rule, the add form below. */
  private initializeKnownPathsSection(): void {
    const list = requireElement<HTMLDivElement>('#known-path-list');
    const form = requireElement<HTMLFormElement>('#known-path-add');
    const nameInput = requireElement<HTMLInputElement>('#known-path-name');
    const input = requireElement<HTMLInputElement>('#known-path-input');
    const modeSelect = requireElement<HTMLSelectElement>('#known-path-mode');
    const render = (): void => {
      list.replaceChildren();
      if (this.pathRuleList.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'status';
        empty.textContent = 'No path is known. Reads ask, and every write proposes a patch for review.';
        list.append(empty);
        return;
      }
      for (const rule of this.pathRuleList) {
        list.append(this.buildKnownPathRow(rule, render));
      }
    };
    input.addEventListener('input', () => input.setCustomValidity(''));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      // A relative path names a path of the workspace. An absolute path names one outside it.
      const path = input.value.trim().replace(/\\/g, '/').replace(/\/+$/g, '');
      if (path.length === 0 || path === '.' || path === '/') {
        return;
      }
      if (path.split('/').includes('..')) {
        // A rule reaches through its name only, so a `..` segment would let it climb elsewhere.
        input.setCustomValidity('A path segment ".." climbs out of its folder. Type the path you mean.');
        input.reportValidity();
        return;
      }
      input.setCustomValidity('');
      const name = nameInput.value.trim();
      const mode = PATH_RULE_MODES.includes(modeSelect.value as PathRuleMode) ? (modeSelect.value as PathRuleMode) : 'ask';
      // A second add of the same path changes its name and mode instead of stacking a duplicate.
      if (this.pathRuleList.some((rule) => rule.path === path)) {
        this.pathRuleList = this.pathRuleList.map((rule) => (rule.path === path ? { path, name, mode } : rule));
      } else {
        this.pathRuleList = [...this.pathRuleList, { path, name, mode }];
      }
      nameInput.value = '';
      input.value = '';
      void this.savePathRules();
      render();
    });
    render();
  }

  /** One known path row: the editable name, the path, its mode select, and the remove action. */
  private buildKnownPathRow(rule: PathRule, render: () => void): HTMLElement {
    const row = document.createElement('div');
    row.className = 'known-path';
    const name = document.createElement('input');
    name.type = 'text';
    name.className = 'known-path-name';
    name.value = rule.name;
    name.placeholder = 'Name';
    name.title = 'The name of the path, shown to the agent beside its access';
    name.addEventListener('change', () => {
      const next = name.value.trim();
      this.pathRuleList = this.pathRuleList.map((candidate) =>
        candidate === rule ? { path: candidate.path, name: next, mode: candidate.mode } : candidate,
      );
      void this.savePathRules();
    });
    const label = document.createElement('span');
    label.className = 'known-path-label';
    label.textContent = rule.path;
    const warning = document.createElement('span');
    warning.className = 'known-path-missing';
    warning.textContent = '⚠ Not found';
    warning.hidden = true;
    const target = isAbsolutePath(rule.path) ?
      rule.path :
      this.deps.workspacePath ?
        joinPath(this.deps.workspacePath, rule.path) :
        rule.path;
    void statPath(target).then((stat) => {
      if (!stat) {
        warning.title = `Path not found: ${target}`;
        warning.hidden = false;
      }
    });
    const modeSelect = document.createElement('select');
    modeSelect.title = 'The access rule of the path';
    for (const mode of PATH_RULE_MODES) {
      const option = document.createElement('option');
      option.value = mode;
      option.textContent = PATH_RULE_LABELS[mode];
      modeSelect.append(option);
    }
    modeSelect.value = rule.mode;
    modeSelect.addEventListener('change', () => {
      const next = modeSelect.value as PathRuleMode;
      this.pathRuleList = this.pathRuleList.map((candidate) =>
        candidate === rule ? { path: candidate.path, name: candidate.name, mode: next } : candidate,
      );
      void this.savePathRules();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => {
      this.pathRuleList = this.pathRuleList.filter((candidate) => candidate !== rule);
      void this.savePathRules();
      render();
    });
    row.append(name, label, warning, modeSelect, remove);
    return row;
  }

  /** Persists the known paths. A failure keeps the working list and logs. */
  private async savePathRules(): Promise<void> {
    try {
      await this.store.savePathRules(this.pathRuleList);
      for (const listener of this.pathRuleListeners) {
        listener();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`could not save the path rules: ${message}`);
    }
  }

  private initializeMcpEndpointsSection(): void {
    this.mcpAddKind.addEventListener('change', () => {
      this.updateMcpAddFormShape();
    });
    this.mcpEndpointAddForm.addEventListener('submit', (event) => {
      event.preventDefault();
      this.addMcpEndpointFromForm();
    });
    this.updateMcpAddFormShape();
    this.renderMcpEndpoints();
  }

  /** The add form shows the fields of the selected transport kind. */
  private updateMcpAddFormShape(): void {
    const http = this.mcpAddKind.value === 'http';
    this.mcpAddUrlField.hidden = !http;
    this.mcpAddTokenField.hidden = !http;
    this.mcpAddCommandField.hidden = http;
  }

  private showMcpEndpointStatus(message: string, isError: boolean): void {
    this.mcpEndpointStatus.textContent = message;
    this.mcpEndpointStatus.className = isError ? 'status error' : 'status';
    this.mcpEndpointStatus.hidden = false;
  }

  private addMcpEndpointFromForm(): void {
    const label = this.mcpAddLabel.value.trim();
    if (label.length === 0) {
      this.showMcpEndpointStatus('The label is required.', true);
      return;
    }
    const mode = this.mcpAddMode.value as McpEndpoint['mode'];
    const isHttp = this.mcpAddKind.value === 'http';
    const token = this.mcpAddToken.value.trim();
    if (isHttp && this.mcpAddUrl.value.trim().length === 0) {
      this.showMcpEndpointStatus('The endpoint URL is required.', true);
      return;
    }
    const commandLine = splitCommandLine(this.mcpAddCommand.value);
    if (!isHttp && commandLine.command.length === 0) {
      this.showMcpEndpointStatus('The command is required.', true);
      return;
    }
    const transport: McpEndpoint['transport'] = isHttp ?
      { kind: 'http', url: this.mcpAddUrl.value.trim(), ...(token.length > 0 ? { token } : {}) } :
      {
        kind: 'stdio',
        command: commandLine.command,
        ...(commandLine.args.length > 0 ? { args: commandLine.args } : {}),
      };
    const endpoint: McpEndpoint = {
      id: crypto.randomUUID(),
      label,
      transport,
      mode,
    };
    // Two native labels that sanitize to one tool prefix would name their tools alike, so the
    // second set answers no call. The add form refuses the collision before it lands.
    const collision = endpointLabelCollisions([...this.mcpEndpoints.endpoints, endpoint]).get(endpoint.id);
    if (collision) {
      this.showMcpEndpointStatus(collision, true);
      return;
    }
    this.mcpAddLabel.value = '';
    this.mcpAddUrl.value = '';
    this.mcpAddToken.value = '';
    this.mcpAddCommand.value = '';
    this.persistMcpEndpoints({ endpoints: [...this.mcpEndpoints.endpoints, endpoint] }, 'Endpoint added.');
  }

  /** Stores the next endpoint list, applies it to the connections, and re-renders the cards. */
  private persistMcpEndpoints(next: McpEndpoints, successText: string): void {
    void (async () => {
      // The carry runs to completion first: it reads the live tool names of the old connections,
      // so its rule moves finish before the new connections replace them.
      await this.carryToolRulesOverRename(this.mcpEndpoints, next);
      this.mcpEndpoints = next;
      await this.mcpClients.applyEndpoints(next);
      this.renderMcpEndpoints();
      await this.store
        .saveMcpEndpoints(next)
        .then(() => {
          this.showMcpEndpointStatus(successText, false);
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.showMcpEndpointStatus(message, true);
        });
    })();
  }

  /** Renders one card per endpoint, disabled ones included, with the live connection state. */
  private renderMcpEndpoints(): void {
    this.mcpEndpointList.replaceChildren();
    if (this.mcpEndpoints.endpoints.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'status';
      empty.textContent = 'No MCP endpoint is configured. Add one below.';
      this.mcpEndpointList.append(empty);
      return;
    }
    const states = new Map(this.mcpClients.listServers().map((state) => [state.id, state]));
    for (const endpoint of this.mcpEndpoints.endpoints) {
      this.mcpEndpointList.append(this.buildMcpEndpointCard(endpoint, states.get(endpoint.id) ?? null));
    }
  }

  /** One endpoint card: label, transport, live state, the mode dropdown, and the remove action. */
  private buildMcpEndpointCard(
    endpoint: McpEndpoint,
    state: { state: string; error: string | null } | null,
  ): HTMLElement {
    const card = document.createElement('div');
    card.className = 'mcp-endpoint';
    const title = document.createElement('span');
    title.className = 'mcp-endpoint-label';
    title.textContent = endpoint.label;
    const transport = document.createElement('span');
    transport.className = 'mcp-endpoint-transport';
    transport.textContent =
      endpoint.transport.kind === 'http' ? endpoint.transport.url : `stdio: ${endpoint.transport.command}`;
    const stateText = document.createElement('span');
    stateText.className = `mcp-endpoint-state ${state?.state ?? 'dormant'}`;
    stateText.textContent =
      !state ?
        'disabled' :
        state.state === 'error' && state.error ?
          `error: ${state.error}` :
          state.state;
    const modeSelect = document.createElement('select');
    modeSelect.className = 'mcp-endpoint-mode';
    for (const [value, label] of [
      ['native', 'Native'],
      ['preloaded', 'Preloaded'],
      ['none', 'None'],
      ['disabled', 'Disabled'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      modeSelect.append(option);
    }
    modeSelect.value = endpoint.mode;
    modeSelect.addEventListener('change', () => {
      const nextMode = modeSelect.value as McpEndpoint['mode'];
      this.persistMcpEndpoints(
        {
          endpoints: this.mcpEndpoints.endpoints.map((candidate) =>
            candidate.id === endpoint.id ? { ...candidate, mode: nextMode } : candidate,
          ),
        },
        'Mode saved.',
      );
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => {
      this.persistMcpEndpoints(
        { endpoints: this.mcpEndpoints.endpoints.filter((candidate) => candidate.id !== endpoint.id) },
        'Endpoint removed.',
      );
    });
    card.append(title, transport, stateText, modeSelect, remove);
    return card;
  }

  /** Wires the storage sharing section: the settings storage row, the shared cards, and the add form. */
  private initializeStorageShareSection(): void {
    this.shareSetup.replaceChildren();
    for (const setup of this.storageSetups) {
      const option = document.createElement('option');
      option.value = setup.id;
      option.textContent = setup.label;
      this.shareSetup.append(option);
    }
    this.shareSetup.addEventListener('change', () => {
      this.mountShareFields();
    });
    this.shareAddForm.addEventListener('submit', (event) => {
      event.preventDefault();
      this.addSharedStorageFromForm();
    });
    this.mountShareFields();
    this.renderStorageShares();
  }

  /** Mounts the setup fields of the selected storage setup into the add form. */
  private mountShareFields(): void {
    const setup = this.storageSetups.find((candidate) => candidate.id === this.shareSetup.value);
    if (!setup || !setup.fields) {
      this.shareFields.replaceChildren();
      this.shareFieldGroup = null;
      this.shareAddForm.dataset.setupId = setup ? setup.id : '';
      return;
    }
    this.shareFieldGroup = PluginFieldGroup.mount(this.shareFields, setup.fields);
    this.shareAddForm.dataset.setupId = setup.id;
  }

  private shareFieldGroup: PluginFieldGroup | null = null;

  private showShareStatus(message: string, isError: boolean): void {
    this.shareStatus.textContent = message;
    this.shareStatus.className = isError ? 'status error' : 'status';
    this.shareStatus.hidden = false;
  }

  private addSharedStorageFromForm(): void {
    const label = this.shareLabel.value.trim();
    if (label.length === 0) {
      this.showShareStatus('The label is required.', true);
      return;
    }
    const setup = this.storageSetups.find((candidate) => candidate.id === this.shareAddForm.dataset.setupId);
    if (!setup) {
      this.showShareStatus('Pick a storage kind first.', true);
      return;
    }
    const uriId = sanitizeEndpointLabel(label);
    if (this.sharedStorages.storages.some((entry) => entry.uriId === uriId)) {
      this.showShareStatus(`The storage id "${uriId}" is taken. Pick another label.`, true);
      return;
    }
    const values = this.shareFieldGroup?.readValues() ?? {};
    const configuration = setup.readConfiguration(values);
    if (typeof configuration === 'string') {
      this.showShareStatus(configuration, true);
      return;
    }
    const entry: SharedStorageEntry = {
      id: crypto.randomUUID(),
      setupId: setup.id,
      label,
      uriId,
      config: configuration.config,
      password: configuration.password,
      access: this.shareAccess.value === 'readonly' ? 'readonly' : 'none',
    };
    this.shareLabel.value = '';
    this.persistSharedStorages(
      { settingsAccess: this.sharedStorages.settingsAccess, storages: [...this.sharedStorages.storages, entry] },
      'Storage added.',
    );
  }

  /** Stores the next sharing record, applies it, and re-renders the cards. */
  private persistSharedStorages(next: SharedStoragesRecord, successText: string): void {
    this.sharedStorages = next;
    this.storageShares.applyRecord(next);
    this.renderStorageShares();
    void this.store
      .saveSharedStorages(next)
      .then(() => {
        this.showShareStatus(successText, false);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.showShareStatus(message, true);
      });
  }

  /** Renders the settings storage row and one card per shared storage. */
  private renderStorageShares(): void {
    this.shareList.replaceChildren();
    const settingsRow = document.createElement('div');
    settingsRow.className = 'mcp-endpoint';
    const settingsLabel = document.createElement('span');
    settingsLabel.className = 'mcp-endpoint-label';
    settingsLabel.textContent = 'Settings storage';
    const settingsId = document.createElement('span');
    settingsId.className = 'mcp-endpoint-transport';
    settingsId.textContent = this.storageShares.settingsBackendId;
    const settingsAccess = this.buildShareAccessSelect(this.sharedStorages.settingsAccess, (access) => {
      this.persistSharedStorages({ settingsAccess: access, storages: this.sharedStorages.storages }, 'Access saved.');
    });
    settingsRow.append(settingsLabel, settingsId, document.createTextNode('chat agent:'), settingsAccess);
    this.shareList.append(settingsRow);
    const states = this.storageShares.states();
    if (states.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'status';
      empty.textContent = 'No extra storage is shared. The settings storage stays unshared by default.';
      this.shareList.append(empty);
      return;
    }
    for (const state of states) {
      const card = document.createElement('div');
      card.className = 'mcp-endpoint';
      const label = document.createElement('span');
      label.className = 'mcp-endpoint-label';
      label.textContent = state.label;
      const transport = document.createElement('span');
      transport.className = 'mcp-endpoint-transport';
      transport.textContent = `${state.uriId} · ${state.setupId}${state.error ? ` · error: ${state.error}` : state.open ? ' · open' : ''}`;
      const access = this.buildShareAccessSelect(state.access, (nextAccess) => {
        this.persistSharedStorages(
          {
            settingsAccess: this.sharedStorages.settingsAccess,
            storages: this.sharedStorages.storages.map((entry) =>
              entry.id === state.id ? { ...entry, access: nextAccess } : entry,
            ),
          },
          'Access saved.',
        );
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => {
        this.persistSharedStorages(
          {
            settingsAccess: this.sharedStorages.settingsAccess,
            storages: this.sharedStorages.storages.filter((entry) => entry.id !== state.id),
          },
          'Storage removed.',
        );
      });
      card.append(label, transport, access, remove);
      this.shareList.append(card);
    }
  }

  /** The access dropdown of one shared storage or the settings storage. */
  private buildShareAccessSelect(current: StorageAccess, onChange: (access: StorageAccess) => void): HTMLSelectElement {
    const select = document.createElement('select');
    select.className = 'mcp-endpoint-mode';
    const notShared = document.createElement('option');
    notShared.value = 'none';
    notShared.textContent = 'Not shared';
    const readOnly = document.createElement('option');
    readOnly.value = 'readonly';
    readOnly.textContent = 'Read-only';
    select.append(notShared, readOnly);
    select.value = current;
    select.addEventListener('change', () => {
      onChange(select.value === 'readonly' ? 'readonly' : 'none');
    });
    return select;
  }

  /** Seeds the tool defaults once per workspace: the two trusted built-ins, read and evaluate, start allowed. */
  private async seedAgentToolDefaults(): Promise<void> {
    const gate = this.permissionGate;
    if (!gate) {
      return;
    }
    try {
      if (await this.store.loadAgentToolDefaults()) {
        return;
      }
      for (const name of ['read', 'evaluate']) {
        // A rule that already governs the tool holds the user's choice, so a repeated seeding adds nothing.
        if (agentToolRule(name, gate.listRules())) {
          continue;
        }
        await gate.addRule({
          id: crypto.randomUUID(),
          enabled: true,
          principal: 'agent',
          resource: 'tool',
          actions: [name],
          effect: 'allow',
        });
      }
      await this.store.saveAgentToolDefaults(true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the agent tool defaults could not be seeded: ${message}`);
    }
  }

  /** Renders the agent tools section: one group head per origin, one row per tool with its state. */
  renderAgentTools(): void {
    this.agentToolList.replaceChildren();
    const gate = this.permissionGate;
    const rules = gate?.listRules() ?? [];
    const tools = this.deps.listAgentTools();
    if (tools.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'status';
      empty.textContent = 'No tool is available to the chat agent.';
      this.agentToolList.append(empty);
      return;
    }
    let group = '';
    for (const tool of tools) {
      const origin = this.toolOriginLabel(tool.name);
      if (origin !== group) {
        group = origin;
        const head = document.createElement('p');
        head.className = 'agent-tool-group';
        head.textContent = origin;
        this.agentToolList.append(head);
      }
      const row = document.createElement('div');
      row.className = 'mcp-endpoint';
      const name = document.createElement('span');
      name.className = 'mcp-endpoint-label';
      name.textContent = tool.name;
      name.title = tool.description;
      // A description opens with its purpose line, and the row shows that line alone.
      const summary = tool.description.split('\n')[0] ?? tool.description;
      const description = document.createElement('span');
      description.className = 'mcp-endpoint-transport';
      description.textContent = summary.length > 60 ? `${summary.slice(0, 57)}…` : summary;
      const state = agentToolRule(tool.name, rules)?.effect ?? 'ask';
      const select = document.createElement('select');
      select.className = 'mcp-endpoint-mode';
      select.title = 'Ask prompts on first use, Allow skips the prompts, Disable hides the tool.';
      for (const [value, label] of [
        ['ask', 'Ask'],
        ['allow', 'Allow'],
        ['deny', 'Disable'],
      ] as const) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        select.append(option);
      }
      select.value = state === 'allow' ? 'allow' : state === 'deny' ? 'deny' : 'ask';
      select.addEventListener('change', () => {
        const next = select.value === 'allow' ? 'allow' : select.value === 'deny' ? 'deny' : 'ask';
        void this.setAgentToolState(tool.name, next);
      });
      row.append(name, description, select);
      this.agentToolList.append(row);
    }
  }

  /** The group head of one tool: the built-ins, the file tools, the task tools, the command tools,
   * the page tools, or the endpoint label of a native tool. */
  private toolOriginLabel(name: string): string {
    if (name === 'read' || name === 'evaluate') {
      return 'Built-in tools';
    }
    if (name === 'files' || name === 'write') {
      return 'File tools';
    }
    if (name === 'tasks') {
      return 'Task tools';
    }
    if (name === 'run' || name === 'process_output' || name === 'process_stop') {
      return 'Command tools';
    }
    const separator = name.indexOf('.');
    if (separator > 0) {
      const prefix = name.slice(0, separator);
      const endpoint = this.mcpEndpoints.endpoints.find(
        (candidate) => sanitizeEndpointLabel(candidate.label) === prefix,
      );
      return endpoint?.label ?? 'MCP tools';
    }
    return 'Page tools';
  }

  /** Writes the state of one agent tool as its rule: ask removes the rule, allow and deny replace it. */
  private async setAgentToolState(name: string, effect: 'ask' | 'allow' | 'deny'): Promise<void> {
    const gate = this.permissionGate;
    if (!gate) {
      return;
    }
    try {
      const existing = agentToolRule(name, gate.listRules());
      if (existing) {
        await gate.removeRule(existing.id);
      }
      if (effect !== 'ask') {
        await gate.addRule({
          id: existing?.id ?? crypto.randomUUID(),
          enabled: true,
          principal: 'agent',
          resource: 'tool',
          actions: [name],
          effect,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the state of the tool "${name}" could not be saved: ${message}`);
    }
  }

  /** Renders the plugin folder section: one row per folder of the app `plugins/` directory, with its switch. */
  private renderPluginFolders(): void {
    this.pluginFolderList.replaceChildren();
    const states = this.pluginFolders.list();
    if (states.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'status';
      empty.textContent = 'No plugin folder found under plugins/ of the app.';
      this.pluginFolderList.append(empty);
      return;
    }
    for (const state of states) {
      const row = document.createElement('div');
      row.className = 'mcp-endpoint';
      const name = document.createElement('span');
      name.className = 'mcp-endpoint-label';
      const versionText = state.version ? ` ${state.version}` : '';
      name.textContent = `${state.name}${versionText}`;
      if (state.description) {
        name.title = state.description;
      }
      const detail = document.createElement('span');
      detail.className = 'mcp-endpoint-transport';
      detail.textContent = state.detail.length > 0 ? state.detail : this.pluginFolderStatusText(state.status);
      if (state.status !== 'skipped') {
        const select = document.createElement('select');
        select.className = 'mcp-endpoint-mode';
        select.title = 'Enable loads the plugin and pins its content digest. Disable keeps it out of the next start.';
        for (const [value, label] of [
          ['disabled', 'Disabled'],
          ['enabled', 'Enabled'],
        ] as const) {
          const option = document.createElement('option');
          option.value = value;
          option.textContent = label;
          select.append(option);
        }
        select.value = state.enabled ? 'enabled' : 'disabled';
        select.addEventListener('change', () => {
          void this.setPluginFolderEnabled(state.id, select.value === 'enabled');
        });
        row.append(name, detail, select);
      } else {
        row.append(name, detail);
      }
      // A reset row shows the stored digest beside the digest of the changed folder, so the
      // cause of the disabled state reads at a glance.
      if (state.previousDigest) {
        row.append(this.pluginDigestLine(`sha256 old ${state.previousDigest}`));
      }
      if (state.digest) {
        row.append(this.pluginDigestLine(`sha256 ${state.previousDigest ? 'new ' : ''}${state.digest}`));
      }
      this.pluginFolderList.append(row);
    }
  }

  /** One SHA-256 line under a plugin folder row. */
  private pluginDigestLine(text: string): HTMLElement {
    const line = document.createElement('div');
    line.className = 'plugin-folder-digest';
    line.textContent = text;
    return line;
  }

  /** The idle status text of one plugin folder state. */
  private pluginFolderStatusText(status: 'disabled' | 'loaded' | 'reset' | 'failed' | 'skipped'): string {
    if (status === 'loaded') {
      return 'Loaded.';
    }
    if (status === 'failed') {
      return 'The plugin failed to load.';
    }
    return 'Off.';
  }

  /** Writes one plugin folder switch through the controller and re-renders the rows. */
  private async setPluginFolderEnabled(id: string, enabled: boolean): Promise<void> {
    await this.pluginFolders.setEnabled(id, enabled);
    this.renderPluginFolders();
  }

  /** Carries the tool rules of an endpoint over a label rename. A rule moves only when every one of its
   * actions maps to a live tool of the endpoint under the new prefix. Anything else stays behind, so the
   * affected tools fall back to ask. */
  private async carryToolRulesOverRename(previous: McpEndpoints, next: McpEndpoints): Promise<void> {
    const gate = this.permissionGate;
    if (!gate) {
      return;
    }
    for (const endpoint of next.endpoints) {
      const old = previous.endpoints.find((candidate) => candidate.id === endpoint.id);
      if (!old || old.label === endpoint.label) {
        continue;
      }
      const oldPrefix = sanitizeEndpointLabel(old.label);
      const newPrefix = sanitizeEndpointLabel(endpoint.label);
      if (oldPrefix === newPrefix) {
        continue;
      }
      const toolNames = this.mcpClients.listServers().find((state) => state.id === endpoint.id)?.toolNames ?? [];
      for (const rule of gate.listRules()) {
        if (rule.resource !== 'tool' || rule.actions === '*') {
          continue;
        }
        const mapped: string[] = [];
        let perfect = rule.actions.length > 0;
        for (const action of rule.actions) {
          const suffix = action.startsWith(`${oldPrefix}.`) ? action.slice(oldPrefix.length + 1) : null;
          if (suffix && toolNames.includes(suffix)) {
            mapped.push(`${newPrefix}.${suffix}`);
          } else {
            perfect = false;
            break;
          }
        }
        if (!perfect) {
          continue;
        }
        try {
          await gate.removeRule(rule.id);
          await gate.addRule({ ...rule, actions: mapped });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log.settings.warning(`the tool rules of "${old.label}" could not move to "${endpoint.label}": ${message}`);
        }
      }
    }
  }

  /** Loads the theme of the workspace and wires the theme dropdown of the settings pane. */
  private async initializeThemeControls(): Promise<void> {
    let stored: string | null = null;
    try {
      stored = await this.store.loadThemePreference();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the stored theme could not be read, the default applies: ${message}`);
    }
    const themeId = resolveThemeId(stored);
    applyTheme(themeId);
    const themeSelect = requireElement<HTMLSelectElement>('#theme-select');
    themeSelect.replaceChildren();
    for (const theme of THEMES) {
      const option = document.createElement('option');
      option.value = theme.id;
      // The popup of a select is a native widget, so the mark of a palette under the floor rides
      // the label of its option.
      option.textContent = theme.contrast?.failures.length ?
        `${theme.label} — ${translateMessage('settings', 'workspaceSection', 'themeLowContrast')}` :
        theme.label;
      themeSelect.append(option);
    }
    themeSelect.value = themeId;
    this.showThemeContrast(themeId);
    themeSelect.addEventListener('change', () => {
      applyTheme(themeSelect.value);
      this.showThemeContrast(themeSelect.value);
      this.store.saveThemePreference(themeSelect.value).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the theme choice could not be saved: ${message}`);
      });
    });
  }

  /** Lists under the theme selector the pairs of one theme that read under the palette floor. The note hides when the theme clears the floor or holds no verdict. */
  private showThemeContrast(themeId: string): void {
    const note = requireElement<HTMLElement>('#theme-contrast-note');
    const failures = THEMES.find((theme) => theme.id === themeId)?.contrast?.failures ?? [];
    note.hidden = failures.length === 0;
    note.replaceChildren(
      document.createTextNode(translateMessage('settings', 'workspaceSection', 'themeContrastHead')),
      ...failures.map((failure) => {
        const line = document.createElement('div');
        line.textContent = translateMessage('settings', 'workspaceSection', 'themeContrastLine', {
          contrastProperty: failure.subject,
          contrastBackground: translateMessage('settings', 'workspaceSection', 'contrastBackgrounds', failure.background),
          contrastRatio: failure.ratio.toFixed(2),
          contrastFloor: failure.floor.toFixed(2),
        });
        return line;
      }),
    );
  }

  /** Loads the frame mode of the workspace and wires the frame dropdown of the settings pane.
   *  NW.js fixes the frame at window creation, so the choice applies the next time the workspace window opens. */
  private async initializeFrameControls(): Promise<void> {
    let stored: string | null = null;
    try {
      stored = await this.store.loadFrameModePreference();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the stored window frame could not be read, the default applies: ${message}`);
    }
    const frameSelect = requireElement<HTMLSelectElement>('#frame-mode-select');
    frameSelect.replaceChildren();
    for (const mode of FRAME_MODES) {
      const option = document.createElement('option');
      option.value = mode.id;
      option.textContent = mode.label;
      frameSelect.append(option);
    }
    frameSelect.value = resolveFrameMode(stored);
    frameSelect.addEventListener('change', () => {
      this.store.saveFrameModePreference(frameSelect.value).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the window frame choice could not be saved: ${message}`);
      });
    });
  }

  /** Loads the language of the workspace and wires the language dropdown of the settings pane.
   *  The pages read the language at boot, so the choice applies the next time the workspace window opens. */
  private async initializeLanguageControls(): Promise<void> {
    let stored: string | null = null;
    try {
      stored = await this.store.loadLanguagePreference();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the stored language could not be read, the navigator preference applies: ${message}`);
    }
    const languageSelect = requireElement<HTMLSelectElement>('#language-select');
    languageSelect.replaceChildren();
    for (const language of LANGUAGES) {
      const option = document.createElement('option');
      option.value = language.id;
      option.textContent = language.label;
      languageSelect.append(option);
    }
    const known = stored && LANGUAGES.some((language) => language.id === stored) ? stored : null;
    languageSelect.value = known ?? currentLanguage();
    languageSelect.addEventListener('change', () => {
      localStorage.setItem(LANGUAGE_MIRROR_KEY, languageSelect.value);
      this.store.saveLanguagePreference(languageSelect.value).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the language choice could not be saved: ${message}`);
      });
    });
  }

  /** Loads the wrap setting of the workspace and wires its checkbox: the permission cards break a
   *  long line inside its row while the wrap is on, and the body carries `card-no-wrap` while it is off. */
  private async initializeWrapControl(): Promise<void> {
    let wrap = true;
    try {
      wrap = await this.store.loadCardWrap();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the stored wrap setting could not be read, the cards wrap: ${message}`);
    }
    const wrapField = requireElement<HTMLInputElement>('#card-wrap');
    wrapField.checked = wrap;
    applyCardWrap(wrap);
    wrapField.addEventListener('change', () => {
      applyCardWrap(wrapField.checked);
      this.store.saveCardWrap(wrapField.checked).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the wrap setting could not be saved: ${message}`);
      });
    });
  }

  /** Loads the agent round limit and thinking default of the workspace and wires the dropdowns of the settings pane. */
  private async initializeAgentTurnControls(): Promise<void> {
    try {
      this.turnLimit = await this.store.loadAgentTurnLimit();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the stored agent round limit could not be read, no limit applies: ${message}`);
    }
    const turnsSelect = requireElement<HTMLSelectElement>('#agent-turns-select');
    turnsSelect.value = this.turnLimit ? String(this.turnLimit) : '';
    turnsSelect.addEventListener('change', () => {
      const value = Number(turnsSelect.value);
      this.turnLimit = turnsSelect.value === '' ? null : value;
      this.store.saveAgentTurnLimit(this.turnLimit).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the agent round limit could not be saved: ${message}`);
      });
    });
    try {
      this.taskConcurrency = await this.store.loadTaskConcurrency();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the stored task concurrency cap could not be read, no cap applies: ${message}`);
    }
    const sessionsSelect = requireElement<HTMLSelectElement>('#task-sessions-select');
    sessionsSelect.value = this.taskConcurrency ? String(this.taskConcurrency) : '';
    sessionsSelect.addEventListener('change', () => {
      this.taskConcurrency = sessionsSelect.value === '' ? null : Number(sessionsSelect.value);
      this.store.saveTaskConcurrency(this.taskConcurrency).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the task concurrency cap could not be saved: ${message}`);
      });
    });
    try {
      this.taskAskLimit = await this.store.loadTaskAskLimit();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the stored task ask limit could not be read, no limit applies: ${message}`);
    }
    const asksSelect = requireElement<HTMLSelectElement>('#task-asks-select');
    // Zero is the choice that turns asking off, and only an unset limit reads as the empty option.
    asksSelect.value = String(this.taskAskLimit ?? '');
    asksSelect.addEventListener('change', () => {
      this.taskAskLimit = asksSelect.value === '' ? null : Number(asksSelect.value);
      this.store.saveTaskAskLimit(this.taskAskLimit).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the task ask limit could not be saved: ${message}`);
      });
    });
    try {
      this.thinkingDefault = await this.store.loadAgentThinking();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the stored agent thinking default could not be read, the endpoint default applies: ${message}`);
    }
    const thinkingSelect = requireElement<HTMLSelectElement>('#agent-thinking-select');
    thinkingSelect.value = this.thinkingDefault ?? '';
    thinkingSelect.addEventListener('change', () => {
      const value = thinkingSelect.value;
      this.thinkingDefault = value === 'low' || value === 'medium' || value === 'high' ? value : null;
      this.store.saveAgentThinking(this.thinkingDefault).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the agent thinking default could not be saved: ${message}`);
      });
    });
  }

  /** Renders the provider cards. The add form is a collapsed disclosure below the list. */
  private initializeProviderSection(): void {
    this.renderProviders();
    // Prefetch and sync model catalogs for accounts whose preset publishes live model metadata.
    this.prefetchProviderCatalogs();
    // The pills of the cards read the health of their account, and follow every change of it.
    this.providerStates.subscribe(() => this.updateProviderPills());
    void this.providerStates
      .load()
      .then(() => this.updateProviderPills())
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the provider state could not be read: ${message}`);
      });
    this.providerAddForm.addEventListener('submit', (event) => {
      event.preventDefault();
      this.addProviderFromForm();
    });
    // The preset list offers every known endpoint; picking one prefills the label and the URL.
    const custom = document.createElement('option');
    custom.value = '';
    custom.textContent = 'Custom endpoint';
    this.providerAddPreset.append(custom);
    for (const preset of PROVIDER_PRESETS) {
      const option = document.createElement('option');
      option.value = preset.id;
      option.textContent = `${preset.label} — ${preset.baseUrl}`;
      this.providerAddPreset.append(option);
    }
    this.providerAddPreset.addEventListener('change', () => {
      const preset = PROVIDER_PRESETS.find((candidate) => candidate.id === this.providerAddPreset.value);
      if (!preset) {
        return;
      }
      if (this.providerAddLabel.value.trim().length === 0) {
        this.providerAddLabel.value = preset.label;
      }
      this.providerAddUrl.value = preset.baseUrl;
      this.updateAddFormState();
    });
    for (const field of [this.providerAddLabel, this.providerAddUrl, this.providerAddKey]) {
      field.addEventListener('input', () => {
        this.updateAddFormState();
      });
    }
    this.updateAddFormState();
  }

  /** The add form submit stays disabled until a field holds input. */
  private updateAddFormState(): void {
    const dirty =
      this.providerAddLabel.value.length > 0 ||
      this.providerAddUrl.value.length > 0 ||
      this.providerAddKey.value.length > 0;
    this.providerAddSubmit.disabled = !dirty;
  }

  /** Rebuilds the provider list: one card per account, or the empty hint. Open cards stay open. */
  private renderProviders(): void {
    const openIds = new Set<string>();
    for (const card of this.providerList.querySelectorAll<HTMLDetailsElement>('details.provider-card[open]')) {
      const id = card.dataset.id;
      if (id) {
        openIds.add(id);
      }
    }
    this.providerList.replaceChildren();
    if (this.providerRegistry.accounts.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'status';
      empty.textContent = 'No provider is configured. Add one below.';
      this.providerList.append(empty);
      return;
    }
    for (const account of this.providerRegistry.accounts) {
      const card = this.buildProviderCard(account);
      if (openIds.has(account.id)) {
        card.open = true;
      }
      this.providerList.append(card);
    }
  }

  /** Registers the base URLs of the registry with the CORS filter of the main process, so the
   * provider fetch of the sandboxed page passes the preflight its endpoints do not answer. */
  private syncProviderCors(): void {
    readBridge()?.workspace
      .allowProviderCors(this.providerRegistry.accounts.map((account) => account.baseUrl))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.settings.warning(`the provider CORS allowlist could not be registered: ${message}`);
      });
  }

  /** Stores the next registry, re-renders the cards, and reports the outcome. */
  private persistRegistry(next: ProviderRegistry, successText: string): void {
    this.providerRegistry = next;
    this.syncProviderCors();
    this.renderProviders();
    this.deps.onRegistryChange();
    void this.store
      .saveProviderRegistry(next)
      .then(() => {
        this.showProviderStatus(successText, false);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.showProviderStatus(message, true);
      });
  }

  private addProviderFromForm(): void {
    const baseUrl = this.providerAddUrl.value.trim();
    if (baseUrl.length === 0) {
      this.showProviderStatus('The endpoint base URL is required.', true);
      return;
    }
    const account: ProviderAccount = {
      id: crypto.randomUUID(),
      label: this.providerAddLabel.value.trim() || 'Provider',
      baseUrl,
      apiKey: this.providerAddKey.value.trim(),
      ...(this.providerAddPreset.value ? { presetId: this.providerAddPreset.value } : {}),
      models: [],
    };
    this.providerAddPreset.value = '';
    this.providerAddLabel.value = '';
    this.providerAddUrl.value = '';
    this.providerAddKey.value = '';
    this.updateAddFormState();
    const isFirst = this.providerRegistry.accounts.length === 0;
    this.persistRegistry(
      {
        accounts: [...this.providerRegistry.accounts, account],
        defaultProviderId: isFirst ? account.id : this.providerRegistry.defaultProviderId,
        defaultModel: this.providerRegistry.defaultModel,
      },
      'Provider added.',
    );
    this.openProviderCard(account.id);
    this.providerAdd.open = false;
    if (presetOfAccount(account)?.models) {
      void this.loadProviderCatalog(account.id);
    }
  }

  /** Opens the card of one account, e.g. the one the form just added. */
  private openProviderCard(id: string): void {
    const card = this.providerList.querySelector(`details.provider-card[data-id="${CSS.escape(id)}"]`);
    if (card instanceof HTMLDetailsElement) {
      card.open = true;
    }
  }

  /** One collapsible card per account: the summary row names it, the body edits it. */
  private buildProviderCard(account: ProviderAccount): HTMLDetailsElement {
    const card = document.createElement('details') as HTMLDetailsElement;
    card.className = 'provider-card';
    card.dataset.id = account.id;

    const head = document.createElement('summary');
    head.className = 'provider-card-head';
    // The title doubles as the name editor: editing it marks the card dirty, and Save stores the name.
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'provider-title-input';
    titleInput.value = account.label;
    titleInput.spellcheck = false;
    titleInput.title = 'Provider name';
    const modelCount = account.models.length;
    const meta = document.createElement('span');
    meta.className = 'provider-card-meta';
    meta.textContent = modelCount === 1 ? '1 model' : `${modelCount} models`;
    // The default pill lives in the head, so the default provider reads and changes while the card sits collapsed.
    const isDefaultAccount = effectiveDefaultAccount(this.providerRegistry)?.id === account.id;
    const defaultButton = document.createElement('button');
    defaultButton.type = 'button';
    defaultButton.className = 'provider-default-toggle';
    defaultButton.textContent = isDefaultAccount ? 'Default' : 'Set default';
    defaultButton.setAttribute('aria-pressed', String(isDefaultAccount));
    defaultButton.title = 'New chats pick this provider and its current default model.';
    defaultButton.addEventListener('click', (event) => {
      // The click must not open or close the card around the button.
      event.preventDefault();
      // The latched pill stays latched: another provider's pill moves the default.
      if (isDefaultAccount) {
        return;
      }
      this.makeDefaultProvider(account.id);
    });
    // The pills of the head read the allowance of the account and the state of its breaker, so they
    // show while the card sits collapsed. A change of the state refills them in place.
    const pills = document.createElement('span');
    pills.className = 'provider-card-pills';
    pills.dataset.accountId = account.id;
    this.fillProviderPills(pills, account);
    head.append(titleInput, meta, pills, defaultButton);

    const body = document.createElement('div');
    body.className = 'provider-card-body';
    const urlField = document.createElement('label');
    urlField.className = 'provider-field';
    urlField.append('Base URL');
    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.value = account.baseUrl;
    urlInput.placeholder = 'https://api.moonshot.ai/v1';
    urlInput.spellcheck = false;
    urlField.append(urlInput);
    const keyField = document.createElement('label');
    keyField.className = 'provider-field';
    keyField.append('API key');
    const keyInput = document.createElement('input');
    keyInput.type = 'password';
    keyInput.value = account.apiKey;
    keyField.append(keyInput);
    // An account whose endpoint reports an allowance carries its cycle settings.
    const planFields = presetOfAccount(account)?.usage ? this.buildPlanFields(account) : null;

    const preset = presetOfAccount(account);
    const catalogManaged = Boolean(preset?.models);
    const models = document.createElement('div');
    models.className = 'provider-models';
    models.dataset.accountId = account.id;
    this.fillAccountModels(models, account);

    const addModelRow = document.createElement('div');
    addModelRow.className = catalogManaged ? 'provider-add-model catalog-add' : 'provider-add-model';
    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.placeholder = catalogManaged ? 'Search models…' : 'glm-5.3';
    modelInput.spellcheck = false;
    modelInput.autocomplete = 'off';
    const addModelButton = document.createElement('button');
    addModelButton.type = 'button';
    addModelButton.textContent = 'Add model';
    if (catalogManaged) {
      const presetLabel = preset?.label ?? account.label;
      attachPickList(modelInput, {
        label: `${presetLabel} models`,
        emptyText: 'No matching model',
        items: async (): Promise<readonly PickListItem[]> => {
          const catalog = await this.loadProviderCatalog(account.id);
          const added = new Set((this.accountById(account.id)?.models ?? []).map((entry) => entry.id));
          return catalog.models
            .filter((entry) => !entry.offline && !added.has(entry.id))
            .map((entry): PickListItem => {
              const parts: string[] = [];
              if (entry.name && entry.name !== entry.id) {
                parts.push(entry.name);
              }
              if (entry.contextWindow) {
                parts.push(formatContextWindow(entry.contextWindow));
              }
              if (entry.vision) {
                parts.push('vision');
              }
              return {
                value: entry.id,
                label: entry.id,
                ...(parts.length > 0 ? { detail: parts.join(' · ') } : {}),
              };
            });
        },
      });
      const submitCatalogModel = (): void => {
        const chosen = modelInput.value;
        modelInput.value = '';
        void this.addCatalogModel(account.id, chosen);
      };
      modelInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.defaultPrevented) {
          event.preventDefault();
          submitCatalogModel();
        }
      });
      addModelButton.addEventListener('click', submitCatalogModel);
      const refreshButton = document.createElement('button');
      refreshButton.type = 'button';
      refreshButton.className = 'model-refresh-button';
      refreshButton.textContent = 'Refresh';
      refreshButton.title = `Refresh available models, vision flags, and context sizes from ${presetLabel}.`;
      refreshButton.addEventListener('click', () => {
        refreshButton.disabled = true;
        refreshButton.textContent = '…';
        void this.loadProviderCatalog(account.id, true)
          .then((catalog) => {
            if (catalog.error) {
              this.showProviderStatus(`Could not refresh ${presetLabel} models: ${catalog.error}`, true);
            } else {
              const available = catalog.models.filter((entry) => !entry.offline).length;
              this.showProviderStatus(`Synced ${available} models from ${presetLabel}.`, false);
            }
          })
          .finally(() => {
            refreshButton.disabled = false;
            refreshButton.textContent = 'Refresh';
          });
      });
      addModelRow.append(modelInput, refreshButton, addModelButton);
    } else {
      const contextInput = document.createElement('input');
      contextInput.type = 'text';
      contextInput.className = 'model-context-input';
      contextInput.placeholder = 'Context';
      contextInput.spellcheck = false;
      contextInput.autocomplete = 'off';
      contextInput.title = 'Context window in tokens, for example 200k, 1M, or 128000.';
      // The vision flag of the new model latches as a pill and resets after the add.
      const visionToggle = document.createElement('button');
      visionToggle.type = 'button';
      visionToggle.className = 'model-vision-toggle';
      visionToggle.textContent = 'Vision';
      visionToggle.setAttribute('aria-pressed', 'false');
      visionToggle.title = 'The model reads image parts: pasted, dropped, and screenshotted pictures reach it.';
      visionToggle.addEventListener('click', () => {
        visionToggle.setAttribute('aria-pressed', String(visionToggle.getAttribute('aria-pressed') !== 'true'));
      });
      const submitManualModel = (): void => {
        const rawContext = contextInput.value.trim();
        let contextWindow: number | undefined;
        if (rawContext.length > 0) {
          const parsed = parseContextWindow(rawContext);
          if (!parsed) {
            this.showProviderStatus('The context size must be a positive token count, such as 200k or 1M.', true);
            return;
          }
          contextWindow = parsed;
        }
        if (
          this.addModel(
            account.id,
            modelInput.value,
            visionToggle.getAttribute('aria-pressed') === 'true',
            contextWindow,
          )
        ) {
          modelInput.value = '';
          contextInput.value = '';
          visionToggle.setAttribute('aria-pressed', 'false');
        }
      };
      for (const field of [modelInput, contextInput]) {
        field.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            submitManualModel();
          }
        });
      }
      addModelButton.addEventListener('click', submitManualModel);
      addModelRow.append(modelInput, contextInput, visionToggle, addModelButton);
    }

    const actions = document.createElement('div');
    actions.className = 'provider-card-actions';
    const saveButton = document.createElement('button');
    saveButton.type = 'button';
    saveButton.className = 'primary provider-save';
    saveButton.textContent = 'Save';
    saveButton.disabled = true;
    saveButton.addEventListener('click', () => {
      const cycle = planFields?.read() ?? null;
      this.saveAccount(account.id, titleInput.value.trim() || 'Provider', urlInput.value.trim(), keyInput.value, cycle);
    });
    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'provider-remove';
    removeButton.textContent = 'Remove';
    removeButton.addEventListener('click', () => {
      this.removeProvider(account.id);
    });
    actions.append(saveButton, removeButton);

    /** The save action enables while an edited value differs from the stored account. */
    const updateSaveState = (): void => {
      const planChanged =
        planFields ? JSON.stringify(planFields.read().plan) !== JSON.stringify(readProviderPlan(account.plan)) : false;
      const dirty =
        planChanged ||
        (titleInput.value.trim() || 'Provider') !== account.label ||
        urlInput.value.trim() !== account.baseUrl ||
        keyInput.value !== account.apiKey;
      saveButton.disabled = !dirty;
      card.classList.toggle('dirty', dirty);
    };
    for (const field of [titleInput, urlInput, keyInput]) {
      field.addEventListener('input', updateSaveState);
    }
    if (planFields) {
      for (const input of planFields.element.querySelectorAll('input')) {
        input.addEventListener('input', updateSaveState);
      }
    }

    body.append(urlField, keyField, ...(planFields ? [planFields.element] : []), models, addModelRow, actions);
    card.append(head, body);
    return card;
  }

  /** Refills the pills of every card from the provider state of its account. The cards stay as they
   * are, so the edits of their fields survive a change of the state. */
  private updateProviderPills(): void {
    for (const holder of this.providerList.querySelectorAll<HTMLElement>('.provider-card-pills')) {
      const account = holder.dataset.accountId ? this.accountById(holder.dataset.accountId) : null;
      if (account) {
        this.fillProviderPills(holder, account);
      }
    }
  }

  /** Fills the pills of one card head: the state of the breaker of the account, then one pill per
   * usage window. An account that reports an allowance and holds no reading yet shows a waiting pill. */
  private fillProviderPills(holder: HTMLElement, account: ProviderAccount): void {
    const state = this.providerStates.get(account.id);
    const statePills: HTMLElement[] = [];
    const pills: HTMLElement[] = [];
    const breaker = state?.breaker;
    if (breaker?.state === 'open') {
      const at = breaker.retryAt ? new Date(breaker.retryAt).toLocaleTimeString(currentLanguage()) : 'a later moment';
      const last = breaker.lastError ? ` Its last error: ${breaker.lastError}.` : '';
      statePills.push(
        buildProviderPill(
          `Tripped · ${at}`,
          `The provider is tripped: it failed ${breaker.failures} rounds in a row.${last} It lets calls through again at ${at}. Queued tasks wait.`,
          'tripped',
        ),
      );
    } else if (breaker?.state === 'half-open') {
      statePills.push(
        buildProviderPill(
          'Recovering',
          'The provider takes calls again on probation. The next round that comes back closes its breaker.',
          '',
        ),
      );
    }
    const usage = state?.usage;
    if (usage) {
      // An account that may not consume its API reads low, whatever its windows hold. A stale
      // reading holds no task, so it reads low nowhere.
      const live = !usage.stale;
      const noAccess = !usage.permitted;
      if (noAccess) {
        pills.push(
          buildProviderPill(
            'No access',
            live ? 'The account may not consume its API. Queued tasks wait.' : 'The account may not consume its API.',
            live ? 'low' : '',
          ),
        );
      }
      for (const window of usage.windows) {
        const low = live && (noAccess || windowUnderReserve(window, usage.reservePercent));
        pills.push(buildProviderPill(windowPillText(window), windowToolTip(window, usage, low), low ? 'low' : ''));
      }
      if (usage.error && usage.windows.length === 0) {
        pills.push(buildProviderPill('Usage unavailable', `The allowance could not be read: ${usage.error}`, ''));
      }
    } else if (presetOfAccount(account)?.usage) {
      pills.push(buildProviderPill('Usage …', 'The allowance of the account was not read yet.', ''));
    }
    holder.replaceChildren(...statePills, ...pills);
  }

  /** The pills of one account for a surface outside the settings cards: the state of the breaker
   * of the account, then one pill per usage window. */
  providerPills(account: ProviderAccount): readonly HTMLElement[] {
    const holder = document.createElement('span');
    this.fillProviderPills(holder, account);
    return Array.from(holder.children) as HTMLElement[];
  }

  /** Builds the cycle settings of one account whose endpoint reports an allowance: the task reserve,
   * and the cycle day with the allowance of a cycle the endpoint leaves out. */
  private buildPlanFields(account: ProviderAccount): PlanFields {
    const row = document.createElement('div');
    row.className = 'provider-plan';
    /** One number input of the row, under its label. The value it starts from is absent for an empty field. */
    const numberField = (label: string, value: number | undefined, attributes: Record<string, string>) => {
      const field = document.createElement('label');
      field.className = 'provider-field';
      field.append(label);
      const input = document.createElement('input');
      input.type = 'number';
      for (const [name, content] of Object.entries(attributes)) {
        input.setAttribute(name, content);
      }
      input.value = typeof value === 'number' ? String(value) : '';
      field.append(input);
      row.append(field);
      return input;
    };
    const reserve = numberField('Task reserve (%)', account.plan?.reservePercent, {
      min: '0',
      max: '100',
      step: '5',
      placeholder: String(RESERVE_PERCENT_DEFAULT),
    });
    let cycleDay: HTMLInputElement | null = null;
    let allowance: HTMLInputElement | null = null;
    if (presetOfAccount(account)?.usage?.needsCycle) {
      cycleDay = numberField('Cycle day (1 to 31)', account.plan?.cycleDay, { min: '1', max: '31', placeholder: '3' });
      allowance = numberField('Monthly allowance (credits)', account.plan?.allowance, { min: '1', placeholder: '22500' });
    }
    return {
      element: row,
      read: () => {
        // A field that holds text and no valid value refuses the save, and the status line names it.
        const fields: {
          readonly name: string;
          readonly input: HTMLInputElement | null;
          readonly refusal: string;
          readonly holds: (value: number) => boolean;
        }[] = [
          {
            name: 'reservePercent',
            input: reserve,
            refusal: 'The task reserve must be a whole number of percent from 0 to 100.',
            holds: (value) => value >= 0 && value <= 100,
          },
          {
            name: 'cycleDay',
            input: cycleDay,
            refusal: 'The cycle day must be a whole number from 1 to 31.',
            holds: (value) => value >= 1 && value <= 31,
          },
          {
            name: 'allowance',
            input: allowance,
            refusal: 'The monthly allowance must be a whole number of credits.',
            holds: (value) => value > 0,
          },
        ];
        const values: Record<string, number | null> = {};
        for (const field of fields) {
          const text = field.input?.value.trim() ?? '';
          const value = Number(text);
          if (text && (!isWholeNumber(value) || !field.holds(value))) {
            return { plan: null, error: field.refusal };
          }
          values[field.name] = text ? value : null;
        }
        // An empty field stores nothing, so the default of the workspace applies to it.
        return { plan: readProviderPlan(values), error: null };
      },
    };
  }

  /** Fills the `.provider-models` list of one card from the account's stored models. */
  private fillAccountModels(container: HTMLElement, account: ProviderAccount): void {
    container.replaceChildren();
    // Only the default model of the default account reads "In use": every other model offers its Use button,
    // so the default pair can move anywhere, one-model accounts included.
    const defaultAccount = effectiveDefaultAccount(this.providerRegistry);
    const defaultModel = defaultAccount ? effectiveDefaultModel(this.providerRegistry, defaultAccount) : null;
    const preset = presetOfAccount(account);
    const catalogManaged = Boolean(preset?.models);
    const cachedModels = this.providerCatalogs.get(account.id)?.models ?? [];
    const catalogById = new Map(cachedModels.map((entry) => [entry.id, entry]));
    for (const model of account.models) {
      container.append(
        this.buildModelRow(
          account,
          model,
          defaultAccount?.id === account.id && model.id === defaultModel,
          catalogManaged,
          catalogById.get(model.id) ?? null,
        ),
      );
    }
    if (account.models.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'status';
      empty.textContent = catalogManaged ?
        'No model on this account. Pick one from the catalog below.' :
        'No model on this account. Add one below.';
      container.append(empty);
    }
  }

  /** Loads the live catalog of every configured account whose preset supports one, so the first use
   * of each finds a copy. */
  private prefetchProviderCatalogs(): void {
    for (const account of this.providerRegistry.accounts) {
      if (presetOfAccount(account)?.models) {
        void this.loadProviderCatalog(account.id);
      }
    }
  }

  /** Reads one account's live model catalog from the worker core. A fresh copy serves at once. A
   * copy past `PROVIDER_CATALOG_TTL_MS` that holds models serves at once too, and a new read runs
   * behind it: when the read lands, it updates the cache and the card of the account. So a catalog
   * that changed follows with no wait and no click on Refresh. A copy with no models waits for its
   * read, and so does `refresh`. */
  private loadProviderCatalog(accountId: string, refresh = false): Promise<CoreProviderModels> {
    if (!refresh) {
      const cached = this.providerCatalogs.get(accountId);
      if (cached && isProviderCatalogFresh(cached, Date.now())) {
        return Promise.resolve(cached);
      }
      if (cached && cached.models.length > 0) {
        void this.readProviderCatalog(accountId, false);
        return Promise.resolve(cached);
      }
    }
    return this.readProviderCatalog(accountId, refresh);
  }

  /** Sends one `provider.models` request. A read that is not a refresh joins the request that runs
   * for the account, so concurrent uses share one. */
  private readProviderCatalog(accountId: string, refresh: boolean): Promise<CoreProviderModels> {
    if (!refresh) {
      const inflight = this.catalogLoads.get(accountId);
      if (inflight) {
        return inflight;
      }
    }
    const bridge = this.core();
    if (!bridge) {
      return Promise.resolve({ models: [], fetchedAt: null, error: null });
    }
    const task = bridge.core
      .request('provider.models', { accountId, refresh })
      .then((answer): CoreProviderModels => {
        if (isRecord(answer) && Array.isArray(answer.models)) {
          return {
            models: answer.models as readonly ProviderCatalogModel[],
            fetchedAt: typeof answer.fetchedAt === 'number' ? answer.fetchedAt : null,
            error: typeof answer.error === 'string' ? answer.error : null,
          };
        }
        return { models: [], fetchedAt: null, error: 'The core answered with an invalid model catalog.' };
      })
      .catch((error: unknown): CoreProviderModels => ({
        models: this.providerCatalogs.get(accountId)?.models ?? [],
        fetchedAt: this.providerCatalogs.get(accountId)?.fetchedAt ?? null,
        error: error instanceof Error ? error.message : String(error),
      }))
      .then((catalog) => {
        this.providerCatalogs.set(accountId, catalog);
        this.syncCatalogAccount(accountId, catalog);
        return catalog;
      })
      .finally(() => {
        if (this.catalogLoads.get(accountId) === task) {
          this.catalogLoads.delete(accountId);
        }
      });
    this.catalogLoads.set(accountId, task);
    return task;
  }

  /** Syncs configured models on a catalog-backed account against the live catalog without clobbering open card edits. */
  private syncCatalogAccount(accountId: string, catalog: CoreProviderModels): void {
    const account = this.accountById(accountId);
    if (!account || catalog.models.length === 0) {
      return;
    }
    const byId = new Map(catalog.models.map((entry) => [entry.id, entry]));
    let changed = false;
    const synced = account.models.map((model): ModelEntry => {
      const live = byId.get(model.id);
      if (!live) {
        return model;
      }
      const nextContext = live.contextWindow ?? model.contextWindow;
      if (model.vision === live.vision && model.contextWindow === nextContext) {
        return model;
      }
      changed = true;
      return {
        id: model.id,
        vision: live.vision,
        ...(nextContext ? { contextWindow: nextContext } : {}),
      };
    });
    const holder = this.providerList.querySelector<HTMLElement>(
      `.provider-models[data-account-id="${CSS.escape(accountId)}"]`,
    );
    if (!changed) {
      // Still refresh row tooltips once names arrive from the live catalog.
      if (holder) {
        this.fillAccountModels(holder, account);
      }
      return;
    }
    const updatedAccount: ProviderAccount = { ...account, models: synced };
    const next: ProviderRegistry = {
      ...this.providerRegistry,
      accounts: this.providerRegistry.accounts.map((candidate) =>
        candidate.id === accountId ? updatedAccount : candidate,
      ),
    };
    this.providerRegistry = next;
    if (holder) {
      this.fillAccountModels(holder, updatedAccount);
    }
    this.deps.onRegistryChange();
    void this.store.saveProviderRegistry(next).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      log.settings.warning(`the synced provider models could not be saved: ${message}`);
    });
  }

  private buildModelRow(
    account: ProviderAccount,
    model: ModelEntry,
    isDefault: boolean,
    catalogManaged: boolean,
    catalogEntry: ProviderCatalogModel | null,
  ): HTMLElement {
    const row = document.createElement('div');
    row.className = 'provider-model';
    const name = document.createElement('span');
    name.className = 'provider-model-name';
    name.textContent = model.id;
    name.title = catalogEntry?.name && catalogEntry.name !== model.id ? `${catalogEntry.name} (${model.id})` : model.id;

    const presetLabel = presetOfAccount(account)?.label ?? account.label;
    let contextControl: HTMLElement;
    let visionControl: HTMLElement;
    if (catalogManaged) {
      const badge = document.createElement('span');
      badge.className = 'model-context-badge';
      badge.textContent = model.contextWindow ? formatContextWindow(model.contextWindow) : '–';
      badge.title = model.contextWindow ?
        `${fullAmount(model.contextWindow)} tokens (from ${presetLabel}).` :
        `Context size comes from ${presetLabel} when the catalog syncs.`;
      contextControl = badge;
      const visionBadge = document.createElement('span');
      visionBadge.className = 'model-vision-badge';
      visionBadge.textContent = 'Vision';
      visionBadge.dataset.enabled = String(model.vision);
      visionBadge.title = model.vision ?
        `Vision supported (reported by ${presetLabel}).` :
        `Text only (reported by ${presetLabel}).`;
      visionControl = visionBadge;
    } else {
      const contextInput = document.createElement('input');
      contextInput.type = 'text';
      contextInput.className = 'model-context-input';
      contextInput.placeholder = 'Context';
      contextInput.spellcheck = false;
      contextInput.autocomplete = 'off';
      // The two controls of the row commit in place: the card keeps its open edits and its focus.
      // So each reads the stored entry of the model live, and each shows its new state itself.
      const storedEntry = (): ModelEntry | undefined =>
        this.accountById(account.id)?.models.find((entry) => entry.id === model.id);
      const showContext = (tokens: number | undefined): void => {
        contextInput.value = formatContextInput(tokens);
        contextInput.title = tokens ?
          `${fullAmount(tokens)} tokens. Enter a token count such as 200k or 1M.` :
          'Context window in tokens, for example 200k, 1M, or 128000.';
      };
      showContext(model.contextWindow);
      contextInput.addEventListener('change', () => {
        const stored = storedEntry();
        const raw = contextInput.value.trim();
        if (raw.length === 0) {
          if (stored?.contextWindow) {
            this.setModelContextWindow(account.id, model.id, undefined);
            showContext(undefined);
          }
          return;
        }
        const parsed = parseContextWindow(raw);
        if (!parsed) {
          this.showProviderStatus('The context size must be a positive token count, such as 200k or 1M.', true);
          showContext(stored?.contextWindow);
          return;
        }
        if (parsed !== stored?.contextWindow) {
          this.setModelContextWindow(account.id, model.id, parsed);
        }
        showContext(parsed);
      });
      contextControl = contextInput;
      // The vision flag latches as a pill: filled when the model reads images, quiet when it does not.
      const visionToggle = document.createElement('button');
      visionToggle.type = 'button';
      visionToggle.className = 'model-vision-toggle';
      visionToggle.textContent = 'Vision';
      visionToggle.setAttribute('aria-pressed', String(model.vision));
      visionToggle.title = 'The model reads image parts: pasted, dropped, and screenshotted pictures reach it.';
      visionToggle.addEventListener('click', () => {
        const vision = !storedEntry()?.vision;
        this.setModelVision(account.id, model.id, vision);
        visionToggle.setAttribute('aria-pressed', String(vision));
      });
      visionControl = visionToggle;
    }
    // The Use pill latches on the default pair and never unlatches on itself: another Use moves the latch.
    const useButton = document.createElement('button');
    useButton.type = 'button';
    useButton.className = 'model-use';
    useButton.textContent = isDefault ? 'In use' : 'Use';
    useButton.setAttribute('aria-pressed', String(isDefault));
    useButton.addEventListener('click', () => {
      if (isDefault) {
        return;
      }
      this.makeDefault(account.id, model.id);
    });
    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'provider-remove';
    removeButton.textContent = '×';
    removeButton.title = `Remove ${model.id}`;
    removeButton.addEventListener('click', () => {
      this.removeModel(account.id, model.id);
    });
    row.append(name, contextControl, visionControl, useButton, removeButton);
    return row;
  }

  private accountById(id: string): ProviderAccount | null {
    return this.providerRegistry.accounts.find((account) => account.id === id) ?? null;
  }

  /** Rewrites one account in the registry. */
  private withAccount(id: string, rewrite: (account: ProviderAccount) => ProviderAccount, successText: string): void {
    const account = this.accountById(id);
    if (!account) {
      return;
    }
    this.persistRegistry(
      {
        ...this.providerRegistry,
        accounts: this.providerRegistry.accounts.map((candidate) =>
          candidate.id === id ? rewrite(candidate) : candidate,
        ),
      },
      successText,
    );
  }

  /** Stores the edited account. The cycle settings ride along: a field the user cleared leaves the
   * record with the save, and a field that holds no valid value refuses the save. */
  private saveAccount(
    id: string,
    label: string,
    baseUrl: string,
    apiKey: string,
    cycle: { readonly plan: ProviderPlan | null; readonly error: string | null } | null,
  ): void {
    if (baseUrl.length === 0) {
      this.showProviderStatus('The endpoint base URL is required.', true);
      return;
    }
    if (cycle?.error) {
      this.showProviderStatus(cycle.error, true);
      return;
    }
    const plan = cycle?.plan ?? null;
    this.providerCatalogs.delete(id);
    this.withAccount(
      id,
      (account) => {
        const { plan: _storedPlan, ...rest } = account;
        return { ...rest, label, baseUrl, apiKey, ...(plan ? { plan } : {}) };
      },
      'Saved.',
    );
    const updated = this.accountById(id);
    if (updated && presetOfAccount(updated)?.models) {
      void this.loadProviderCatalog(id, true);
    }
  }

  /** Adds one model on a catalog-backed account, prefilling vision and context size from the live catalog. */
  private async addCatalogModel(id: string, model: string): Promise<void> {
    const trimmed = model.trim();
    if (trimmed.length === 0) {
      this.showProviderStatus('The model id is required.', true);
      return;
    }
    const catalog = await this.loadProviderCatalog(id);
    const live = catalog.models.find((entry) => entry.id === trimmed);
    // Without the live facts the model starts as text without a window, and the next good sync fills them in.
    const added = this.addModel(id, trimmed, live?.vision ?? false, live?.contextWindow);
    if (added && !live) {
      this.showProviderStatus(
        catalog.error ?
          `The model "${trimmed}" was added without its context size: ${catalog.error}` :
          `The model "${trimmed}" is not in the catalog of ${this.accountById(id)?.label ?? 'the provider'}. It was added as a text model without a context size.`,
        true,
      );
    }
  }

  private addModel(id: string, model: string, vision: boolean, contextWindow?: number): boolean {
    const trimmed = model.trim();
    if (trimmed.length === 0) {
      this.showProviderStatus('The model id is required.', true);
      return false;
    }
    const account = this.accountById(id);
    if (!account) {
      return false;
    }
    if (account.models.some((candidate) => candidate.id === trimmed)) {
      this.showProviderStatus(`The model "${trimmed}" already exists on this account.`, true);
      return false;
    }
    const entry: ModelEntry = {
      id: trimmed,
      vision,
      ...(contextWindow ? { contextWindow } : {}),
    };
    this.persistRegistry(
      {
        accounts: this.providerRegistry.accounts.map((candidate) =>
          candidate.id === id ? { ...candidate, models: [...candidate.models, entry] } : candidate,
        ),
        defaultProviderId: this.providerRegistry.defaultProviderId ?? id,
        defaultModel: this.providerRegistry.defaultModel ?? trimmed,
      },
      'Model added.',
    );
    return true;
  }

  /** Updates the context window of one manually configured model. The row of the model stays in place. */
  private setModelContextWindow(id: string, modelId: string, contextWindow: number | undefined): void {
    const account = this.accountById(id);
    if (!account) {
      return;
    }
    this.withAccountModels(
      id,
      account.models.map((model) => {
        if (model.id !== modelId) {
          return model;
        }
        const { contextWindow: _old, ...rest } = model;
        return { ...rest, ...(contextWindow ? { contextWindow } : {}) };
      }),
      contextWindow ? 'Context size saved.' : 'Context size cleared.',
    );
  }

  /** Flips the vision flag of one model. The chats of the model follow at their next send. */
  private setModelVision(id: string, modelId: string, vision: boolean): void {
    const account = this.accountById(id);
    if (!account) {
      return;
    }
    this.withAccountModels(
      id,
      account.models.map((model) => (model.id === modelId ? { ...model, vision } : model)),
      vision ? 'Vision on.' : 'Vision off.',
    );
  }

  /** Stores the next models of one account. The cards stay in place, so the card keeps the open
   * edits of its other fields and the focus of the control that committed. That control shows its
   * new state itself. */
  private withAccountModels(id: string, models: readonly ModelEntry[], successText: string): void {
    const account = this.accountById(id);
    if (!account) {
      return;
    }
    const next: ProviderRegistry = {
      ...this.providerRegistry,
      accounts: this.providerRegistry.accounts.map((candidate) =>
        candidate.id === id ? { ...candidate, models } : candidate,
      ),
    };
    this.providerRegistry = next;
    this.deps.onRegistryChange();
    void this.store
      .saveProviderRegistry(next)
      .then(() => {
        this.showProviderStatus(successText, false);
      })
      .catch((error: unknown) => {
        this.showProviderStatus(error instanceof Error ? error.message : String(error), true);
      });
  }

  private removeModel(id: string, model: string): void {
    const account = this.accountById(id);
    if (!account) {
      return;
    }
    const models = account.models.filter((candidate) => candidate.id !== model);
    const wasDefault = this.providerRegistry.defaultModel === model;
    const nextDefault = wasDefault ? (models[0]?.id ?? null) : this.providerRegistry.defaultModel;
    this.persistRegistry(
      {
        ...this.providerRegistry,
        accounts: this.providerRegistry.accounts.map((candidate) =>
          candidate.id === id ? { ...candidate, models } : candidate,
        ),
        defaultModel: nextDefault,
      },
      'Model removed.',
    );
  }

  private makeDefault(id: string, model: string): void {
    this.persistRegistry({ ...this.providerRegistry, defaultProviderId: id, defaultModel: model }, 'Default set.');
  }

  /** Makes one account the default provider, with its effective model as the default model. */
  private makeDefaultProvider(id: string): void {
    const account = this.accountById(id);
    if (!account) {
      return;
    }
    this.persistRegistry(
      {
        ...this.providerRegistry,
        defaultProviderId: id,
        defaultModel: effectiveDefaultModel(this.providerRegistry, account),
      },
      'Default set.',
    );
  }

  private removeProvider(id: string): void {
    const accounts = this.providerRegistry.accounts.filter((account) => account.id !== id);
    const wasDefault = this.providerRegistry.defaultProviderId === id;
    const nextDefaultAccount = wasDefault ? (accounts[0] ?? null) : effectiveDefaultAccount(this.providerRegistry);
    const nextDefaultModel =
      nextDefaultAccount ? effectiveDefaultModel(this.providerRegistry, nextDefaultAccount) : null;
    this.persistRegistry(
      {
        accounts,
        defaultProviderId: nextDefaultAccount?.id ?? null,
        defaultModel: nextDefaultModel,
      },
      'Provider removed.',
    );
  }

  private showProviderStatus(message: string, isError: boolean): void {
    this.providerStatus.textContent = message;
    this.providerStatus.className = isError ? 'status error' : 'status';
    this.providerStatus.hidden = false;
  }
}
