/**
 * Specs for the status of the background of the center workspace: the tone of a provider account
 * reads the hold the core reports, and the status of an MCP endpoint reads its live connection
 * state, or its mode while no connection reports one.
 */

import { expect } from 'chai';
import type { CoreProviderState } from '../../dist/shared/core-api.js';
import type { McpEndpoint, McpEndpointMode, McpServerState } from '../../dist/shared/mcp-endpoints.js';

// The renderer logger reads the local storage as its module loads, and the suite runs in Node:
// the page global gets a stub before the view loads.
Object.assign(globalThis, { localStorage: { getItem: () => null } });
const { providerTone, toolStatus } = await import('../../dist/renderer/views/workarea-empty/view.js');

/** A provider state with a closed breaker and no reading: the hold alone tells the rows apart. */
function providerState(hold: CoreProviderState['hold']): CoreProviderState {
  return {
    accountId: 'account',
    breaker: { state: 'closed', failures: 0, trips: 0, retryAt: null, lastError: null },
    usage: null,
    hold,
  };
}

/** The tone of a provider account for every report of the core. */
const PROVIDER_TONES: readonly {
  readonly name: string;
  readonly state: CoreProviderState | null;
  readonly tone: string;
}[] = [
  { name: 'the core reported nothing about', state: null, tone: 'quiet' },
  { name: 'starts a task', state: providerState(null), tone: 'ok' },
  { name: 'waits on its allowance', state: providerState('allowance'), tone: 'warning' },
  { name: 'is tripped', state: providerState('tripped'), tone: 'error' },
];

/** Reads one endpoint of one mode over the HTTP transport. */
function endpoint(mode: McpEndpointMode): McpEndpoint {
  return { id: mode, label: mode, transport: { kind: 'http', url: 'https://host/mcp' }, mode };
}

/** Reads one server report. */
function server(state: McpServerState['state'], toolNames: readonly string[] = [], error: string | null = null): McpServerState {
  return { id: 'native', label: 'native', mode: 'native', state, error, toolNames, resourceUris: [] };
}

/** The status of an MCP endpoint for every report of the connections. */
const TOOL_STATUSES: readonly {
  readonly name: string;
  readonly endpoint: McpEndpoint;
  readonly state: McpServerState | null;
  readonly tone: string;
  readonly text: string;
  readonly title: string;
}[] = [
  {
    name: 'no connection reports a native endpoint',
    endpoint: endpoint('native'),
    state: null,
    tone: 'quiet',
    text: 'dormant',
    title: 'dormant',
  },
  {
    name: 'no connection reports a disabled endpoint',
    endpoint: endpoint('disabled'),
    state: null,
    tone: 'quiet',
    text: 'disabled',
    title: 'disabled',
  },
  {
    name: 'the connection runs',
    endpoint: endpoint('native'),
    state: server('connecting'),
    tone: 'warning',
    text: 'connecting',
    title: 'connecting',
  },
  {
    name: 'the endpoint connects and offers tools',
    endpoint: endpoint('native'),
    state: server('connected', ['search', 'read']),
    tone: 'ok',
    text: 'connected · 2 tools',
    title: 'search, read',
  },
  {
    name: 'the endpoint connects and offers no tool',
    endpoint: endpoint('native'),
    state: server('connected'),
    tone: 'ok',
    text: 'connected',
    title: '',
  },
  {
    name: 'the connection failed',
    endpoint: endpoint('native'),
    state: server('error', [], 'refused by the host'),
    tone: 'error',
    text: 'error: refused by the host',
    title: 'refused by the host',
  },
  {
    name: 'the endpoint connects on request only',
    endpoint: endpoint('none'),
    state: server('dormant'),
    tone: 'quiet',
    text: 'dormant',
    title: 'dormant',
  },
];

describe('the background of the center workspace', () => {
  describe('providerTone', () => {
    for (const row of PROVIDER_TONES) {
      it(`reads the tone ${row.tone} for an account that ${row.name}`, () => {
        expect(providerTone(row.state)).to.equal(row.tone);
      });
    }
  });

  describe('toolStatus', () => {
    for (const row of TOOL_STATUSES) {
      it(`reads the tone ${row.tone} when ${row.name}`, () => {
        expect(toolStatus(row.endpoint, row.state)).to.deep.equal({ tone: row.tone, text: row.text, title: row.title });
      });
    }
  });
});
