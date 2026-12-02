/**
 * The `permission-request` custom element: one card for one pending permission request.
 * Any surface can drop the element in and listen for its resolve event, so the chat tabs, a future
 * notification center, or a settings page all reuse the same card.
 *
 * Usage: set the `request` property, listen for the `permission-resolve` event
 * with `{ id, approve, remember, scope, comment }` in the detail, and forward it to `PermissionGate.resolveRequest`.
 * The card carries an optional explanation beside Deny: its text reaches the agent with the denial.
 */

import type { PermissionRequestInfo } from './permission-gate.js';
import type { PermissionRememberScope } from '../shared/core-api.js';
import { isChatAgentSource } from '../shared/permissions.js';
import { parseShellCommand } from '../shared/shell-command.js';

/** The resolve detail of the permission-request element. */
export interface PermissionResolveDetail {
  readonly id: number;
  readonly approve: boolean;
  /** True for a choice the core remembers, in the workspace or in the chat. */
  readonly remember: boolean;
  readonly scope: PermissionRememberScope;
  /** The explanation of a denial, for the agent. Empty on an approval, and when the user wrote none. */
  readonly comment: string;
}

/** The choice of one card: the request only, or remembered for the workspace or for the chat. */
type RememberChoice = 'once' | PermissionRememberScope;

/** Reads what a remembered workspace choice of one request covers: the command line of a run, the
 * path of a read, or the tool. */
function subjectOf(info: PermissionRequestInfo): string {
  if (info.command) {
    return 'command';
  }
  return info.action === 'read' ? 'path' : 'tool';
}

/** One pending permission request card. */
export class PermissionRequestElement extends HTMLElement {
  private info: PermissionRequestInfo | null = null;

  /** Registers the element once. */
  static define(): void {
    if (!customElements.get('permission-request')) {
      customElements.define('permission-request', PermissionRequestElement);
    }
  }

  /** The request the card shows. Setting it re-renders the card. */
  set request(info: PermissionRequestInfo) {
    this.info = info;
    this.dataset.requestId = String(info.id);
    this.render();
  }

  private dispatchResolve(approve: boolean, scope: RememberChoice, comment = ''): void {
    const info = this.info;
    if (!info) {
      return;
    }
    this.dispatchEvent(
      new CustomEvent<PermissionResolveDetail>('permission-resolve', {
        detail: { id: info.id, approve, remember: scope !== 'once', scope: scope === 'once' ? 'workspace' : scope, comment },
      }),
    );
  }

  /** Builds the parsed display of one command target: the stages stacked, the program of each
   * stage emphasized. The raw command joins as one muted line below only when the rows drop or
   * move a part of it, so a command the rows show whole reads once. The shell stays the authority:
   * the parse shows what will run, it never rewrites it. */
  private buildCommandBlock(command: string): HTMLElement {
    const block = document.createElement('div');
    block.className = 'permission-request-command';
    // Every part the rows show, so their text compares with the command.
    const shown: string[] = [];
    for (const stage of parseShellCommand(command)) {
      const row = document.createElement('div');
      row.className = 'permission-command-stage';
      const program = document.createElement('span');
      program.className = 'permission-command-program';
      program.textContent = stage.program.text;
      row.append(program);
      shown.push(program.textContent);
      for (const arg of stage.args) {
        const word = document.createElement('span');
        word.className = arg.expansion ? 'permission-command-arg expansion' : 'permission-command-arg';
        word.textContent = arg.text;
        row.append(word);
        shown.push(word.textContent);
      }
      for (const redirect of stage.redirects) {
        const chip = document.createElement('span');
        chip.className = 'permission-command-redirect';
        chip.textContent = `${redirect.kind} ${redirect.target}`;
        row.append(chip);
        shown.push(chip.textContent);
      }
      block.append(row);
      if (stage.operator) {
        const operator = document.createElement('div');
        operator.className = 'permission-command-operator';
        operator.textContent = stage.operator;
        block.append(operator);
        shown.push(stage.operator);
      }
    }
    // Whitespace sets the words apart and nothing more, so the comparison drops it.
    const compact = (text: string): string => text.replace(/\s+/g, '');
    if (compact(shown.join('')) !== compact(command)) {
      const raw = document.createElement('div');
      raw.className = 'permission-command-raw';
      raw.textContent = command;
      block.append(raw);
    }
    return block;
  }

  private render(): void {
    const info = this.info;
    this.replaceChildren();
    if (!info) {
      return;
    }
    const line = document.createElement('p');
    line.className = 'permission-request-line';
    // The verb reads naturally against the target text the gate builds, for example
    // "The agent asks to read file /tmp/note.md." A command card shows its command once, in the
    // block below, so its line names the action alone.
    const verb = info.action === 'read' ? 'read' : info.action === 'run' ? 'run' : 'use';
    line.textContent = info.command ?
      `The ${info.principal} asks to ${verb} this command.` :
      `The ${info.principal} asks to ${verb} ${info.target}.`;
    const detail = document.createElement('p');
    detail.className = 'permission-request-detail';
    detail.textContent = info.detail;
    // The detail of a command request repeats its command line. The block shows that line, so the
    // detail stays out then.
    const detailRepeatsCommand = info.command ? info.detail === `command ${info.command}` : false;
    const remember = document.createElement('label');
    remember.className = 'permission-request-remember';
    // The choice of the card: the request only, a rule for what the card shows, or the memory of
    // the chat. A call that no chat sent has no chat to remember for.
    const scope = document.createElement('select');
    scope.className = 'permission-request-scope';
    scope.title = 'Once answers this request only. Always stores a rule for this command, this path, or this tool. The chat choice covers the same call inside this chat only, and it dies with the chat.';
    const choices: readonly (readonly [RememberChoice, string])[] = [
      ['once', 'Once'],
      ['workspace', `Always: this ${subjectOf(info)}`],
      ...(isChatAgentSource(info.source) ? [['chat', `Always in this chat: this ${subjectOf(info)}`] as const] : []),
    ];
    for (const [value, label] of choices) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      scope.append(option);
    }
    remember.append(scope);
    const choice = (): RememberChoice => (scope.value === 'workspace' || scope.value === 'chat' ? scope.value : 'once');
    const approve = document.createElement('button');
    approve.type = 'button';
    approve.className = 'primary';
    approve.textContent = 'Approve';
    approve.addEventListener('click', () => {
      this.dispatchResolve(true, choice());
    });
    // The explanation of the denial sits beside the Deny button, and the two travel together when
    // the row wraps. Enter in the field denies with its text, like the button.
    const comment = document.createElement('input');
    comment.type = 'text';
    comment.className = 'permission-request-comment';
    comment.placeholder = 'Explain the denial (optional)';
    comment.title = 'The explanation reaches the agent with the denial.';
    comment.setAttribute('aria-label', 'Explanation of the denial');
    const deny = document.createElement('button');
    deny.type = 'button';
    deny.textContent = 'Deny';
    deny.addEventListener('click', () => {
      this.dispatchResolve(false, choice(), comment.value.trim());
    });
    comment.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        deny.click();
      }
    });
    const denial = document.createElement('div');
    denial.className = 'permission-request-deny';
    denial.append(deny, comment);
    const actions = document.createElement('div');
    actions.className = 'permission-request-actions';
    actions.append(remember, approve, denial);
    const commandBlock = info.command ? this.buildCommandBlock(info.command) : null;
    this.append(line, ...(commandBlock ? [commandBlock] : []), ...(detailRepeatsCommand ? [] : [detail]), actions);
  }
}
