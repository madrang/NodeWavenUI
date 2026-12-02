/**
 * The permission gate of the worker core: the stateful side of the permission model.
 * It loads and persists the user rules through the settings store of the worker, queues undecided
 * requests, and reports every change so each surface renders the same queue and answers through
 * the `permission.resolve` channel. A remembered choice lives in a stored rule, or in the memory
 * of the gate for one chat. A request waits forever. The caller promise settles only when
 * a surface resolves the request. The first resolve of one request wins, and a repeated resolve
 * of a settled request changes nothing.
 */

import {
  chatIdOfAgentSource,
  decidePermission,
  matchingRuleDecision,
  type PermissionDecision,
  type PermissionRule,
  type PermissionTarget,
  type PrincipalKind,
} from '../shared/permissions.js';
import type { CorePendingPermission, PermissionRememberScope } from '../shared/core-api.js';
import { log } from './logger.js';

/** The rule persistence the gate needs. The settings store of the worker implements it. */
export interface PermissionRuleStore {
  loadPermissionRules(): Promise<readonly PermissionRule[]>;
  savePermissionRules(rules: readonly PermissionRule[]): Promise<void>;
}

/** One queued request with the promise that waits for a surface decision. */
interface PendingPermissionRequest {
  readonly info: CorePendingPermission;
  readonly target: PermissionTarget;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

function describeTarget(target: PermissionTarget): string {
  if (target.kind === 'window') {
    return `window ${target.url}`;
  }
  if (target.kind === 'file') {
    return `file ${target.path}`;
  }
  if (target.kind === 'command') {
    return `command ${target.command}`;
  }
  if (target.kind === 'tool') {
    return `tool ${target.name}`;
  }
  return `storage "${target.storageId}" key "${target.key}"`;
}

function resourceOfTarget(target: PermissionTarget): string {
  if (target.kind === 'window') {
    return 'window';
  }
  if (target.kind === 'file') {
    return 'file';
  }
  if (target.kind === 'command') {
    return 'command';
  }
  if (target.kind === 'tool') {
    return 'tool';
  }
  return `storage:${target.storageId}`;
}

/** The subject of one request, so a stored rule covers the call the card showed and nothing wider:
 * the path of a file, the command line of a run. A window or a tool call names no finer subject. */
function subjectOfTarget(target: PermissionTarget): Pick<PermissionRule, 'pathPrefix'> {
  if (target.kind === 'file') {
    return { pathPrefix: target.path };
  }
  if (target.kind === 'command') {
    return { pathPrefix: target.command };
  }
  return {};
}

/** The key one chat remembers a choice under: the kind of the target, the action, and the subject
 * of the call when it has one. The choice covers the call the card showed in the chat and no
 * other: that command line, or that path. */
function chatChoiceKey(action: string, target: PermissionTarget): string {
  // The subject is a path or a command line, and the tools refuse an empty one before the gate.
  const subject = subjectOfTarget(target).pathPrefix;
  return subject ? `${target.kind}:${action}:${subject}` : `${target.kind}:${action}`;
}

/** Decides guarded calls and holds the request queue and the rule list of one workspace. */
export class WorkerPermissionGate {
  private readonly store: PermissionRuleStore;
  private readonly changeListener: () => void;
  private rules: PermissionRule[] = [];
  private rulesLoaded = false;
  private rulesLoading: Promise<void> | null = null;
  /** The choices the chats remembered, in memory only: the chat id, then the key of the call and
   * its effect. A chat that closes drops its choices. */
  private readonly chatChoices = new Map<number, Map<string, 'allow' | 'deny'>>();
  private readonly pending = new Map<number, PendingPermissionRequest>();
  /** The listeners each change of the gate calls: a request queued or resolved, and a rule stored
   * or dropped. The engine holds the clock of a task on them. */
  private readonly listeners = new Set<() => void>();
  private nextRequestId = 1;

  constructor(store: PermissionRuleStore, changeListener: () => void) {
    this.store = store;
    this.changeListener = changeListener;
  }

  /**
   * Checks one guarded call and waits for a surface decision when the pipeline ends on `ask`.
   *
   * @param principal The principal that wants to act.
   * @param action The action, for example `evaluate` or `write`.
   * @param target The target of the action.
   * @param detail The detail the surfaces show next to the request.
   * @param source The origin of the call, for example the MCP session id, so the surfaces route the request.
   * @param preauthorized True when a rule at a higher layer already allowed the call, so the ask defaults turn into allow.
   * @throws Error when the pipeline denies the call or a surface rejects the request.
   */
  async check(
    principal: PrincipalKind,
    action: string,
    target: PermissionTarget,
    detail: string,
    source: string | null = null,
    preauthorized = false,
  ): Promise<void> {
    await this.ensureRules();
    const decision = this.decide(principal, action, target, source, preauthorized);
    if (decision === 'allow') {
      return;
    }
    if (decision === 'deny') {
      // The refusal names what did not happen and the next step, so the model never reads a
      // policy decision as an obstacle to work around.
      const refused = describeTarget(target);
      throw new Error(
        `Permission denied: "${principal}" may not run "${action}" on ${refused}. The call did not run. ` +
          `Do not retry it and do not reach ${refused} another way. Ask the user to change the permission rules if the work needs it.`,
      );
    }
    const targetText = describeTarget(target);
    await new Promise<void>((resolve, reject) => {
      const id = this.nextRequestId;
      this.nextRequestId += 1;
      const info: CorePendingPermission = {
        id,
        principal,
        action,
        target: targetText,
        command: target.kind === 'command' ? target.command : null,
        detail,
        createdAt: Date.now(),
        source,
      };
      this.pending.set(id, { info, target, resolve, reject });
      this.notifyChange();
    });
  }

  /**
   * Lists the queued requests, oldest first.
   *
   * @returns The requests every surface can resolve.
   */
  pendingRequests(): readonly CorePendingPermission[] {
    return [...this.pending.values()].map((request) => request.info);
  }

  /**
   * Resolves one queued request.
   * A remembered workspace choice stores one rule that covers the call the card showed, so the next
   * equal call decides without a request. A remembered chat choice stays in the memory of the gate
   * for the chat whose call asked, and it covers that call alone.
   * A resolve of a settled request changes nothing, so the first answer of any surface wins.
   *
   * @param id The request id.
   * @param approve True approves the call, false rejects it.
   * @param remember True remembers the decision.
   * @param scope Where the remembered choice lives. The default is the workspace.
   * @param comment The explanation of a denial, for the agent. It joins the refusal the agent reads.
   *   An approval carries none.
   */
  async resolveRequest(
    id: number,
    approve: boolean,
    remember: boolean,
    scope: PermissionRememberScope = 'workspace',
    comment = '',
  ): Promise<void> {
    const request = this.pending.get(id);
    if (!request) {
      return;
    }
    this.pending.delete(id);
    if (remember) {
      if (scope === 'chat') {
        const chatId = chatIdOfAgentSource(request.info.source);
        if (chatId) {
          let choices = this.chatChoices.get(chatId);
          if (!choices) {
            choices = new Map();
            this.chatChoices.set(chatId, choices);
          }
          choices.set(chatChoiceKey(request.info.action, request.target), approve ? 'allow' : 'deny');
        }
      } else {
        this.rules.push({
          id: crypto.randomUUID(),
          enabled: true,
          principal: request.info.principal as PermissionRule['principal'],
          resource: resourceOfTarget(request.target),
          actions: [request.info.action],
          effect: approve ? 'allow' : 'deny',
          ...subjectOfTarget(request.target),
        });
        await this.persistRules();
      }
    }
    if (approve) {
      request.resolve();
    } else {
      // The explanation of the user joins the refusal, so the agent reads why and changes its way.
      const explanation = comment ? ` The user explains: ${comment}` : '';
      request.reject(
        new Error(
          `Permission denied: the user rejected "${request.info.principal}" ${request.info.action} on ${request.info.target}.${explanation} ` +
            'The call did not run. Do not retry it. Ask the user how to proceed, or continue with something else.',
        ),
      );
    }
    this.notifyChange();
  }

  /**
   * Lists the persisted rules.
   *
   * @returns The rules in evaluation order.
   */
  listRules(): readonly PermissionRule[] {
    return [...this.rules];
  }

  /**
   * Adds one rule and persists the rule list.
   *
   * @param rule The rule to append at the end of the evaluation order.
   */
  async addRule(rule: PermissionRule): Promise<void> {
    await this.ensureRules();
    this.rules.push(rule);
    await this.persistRules();
    this.notifyChange();
  }

  /**
   * Removes one rule and persists the rule list.
   *
   * @param id The rule id. An unknown id does nothing.
   */
  async removeRule(id: string): Promise<void> {
    await this.ensureRules();
    const next = this.rules.filter((rule) => rule.id !== id);
    if (next.length === this.rules.length) {
      return;
    }
    this.rules = next;
    await this.persistRules();
    this.notifyChange();
  }

  /**
   * Waits until the persisted rules loaded. The first call loads them.
   *
   * @throws StorageError when the store fails.
   */
  ready(): Promise<void> {
    return this.ensureRules();
  }

  /**
   * Subscribes one listener to every change of the gate.
   *
   * @param listener The listener each change calls.
   * @returns The end of the subscription.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Drops the choices one chat remembered. The engine calls it when the chat closes.
   *
   * @param chatId The runtime chat id.
   */
  revokeChatChoices(chatId: number): void {
    this.chatChoices.delete(chatId);
  }

  /**
   * Reads the decision of one guarded call: a stored rule, then the choice the chat remembered,
   * then the defaults. A deny at one of the first two layers holds under any allow. A remembered
   * allow never lifts a default deny.
   *
   * @param principal The principal that wants to act.
   * @param action The action, for example `evaluate` or `write`.
   * @param target The target of the action.
   * @param source The origin of the call, which names the chat for a remembered choice.
   * @param preauthorized True when a rule at a higher layer already allowed the call.
   * @returns The decision.
   */
  private decide(
    principal: PrincipalKind,
    action: string,
    target: PermissionTarget,
    source: string | null,
    preauthorized: boolean,
  ): PermissionDecision {
    const fallback = decidePermission(principal, action, target, [], preauthorized);
    const ruled = matchingRuleDecision(principal, action, target, this.rules);
    const chatId = chatIdOfAgentSource(source);
    const remembered = chatId ? this.chatChoices.get(chatId)?.get(chatChoiceKey(action, target)) : undefined;
    if (ruled === 'deny' || remembered === 'deny') {
      return 'deny';
    }
    if (ruled) {
      return ruled;
    }
    if (remembered === 'allow' && fallback !== 'deny') {
      return 'allow';
    }
    return fallback;
  }

  private ensureRules(): Promise<void> {
    if (this.rulesLoaded) {
      return Promise.resolve();
    }
    this.rulesLoading ??= this.loadRules();
    return this.rulesLoading;
  }

  private async loadRules(): Promise<void> {
    this.rules = [...await this.store.loadPermissionRules()];
    this.rulesLoaded = true;
  }

  private async persistRules(): Promise<void> {
    try {
      await this.store.savePermissionRules(this.rules);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.worker.warning(`the permission rules could not be saved: ${message}`);
    }
  }

  private notifyChange(): void {
    this.changeListener();
    for (const listener of this.listeners) {
      listener();
    }
  }
}
