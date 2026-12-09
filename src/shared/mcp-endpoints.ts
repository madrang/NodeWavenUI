/**
 * The MCP endpoint configuration: the remote servers the app connects to as an MCP client.
 * The endpoint list persists in the `mcp-endpoints` record of the workspace storage.
 */

/** How one endpoint surfaces its tools to the chat agent. */
export type McpEndpointMode = 'native' | 'preloaded' | 'none' | 'disabled';

/** The transport of one endpoint. */
export type McpEndpointTransport =
  | { readonly kind: 'http'; readonly url: string; readonly token?: string } |
  { readonly kind: 'stdio'; readonly command: string; readonly args?: readonly string[] };

/** One configured MCP server endpoint. */
export interface McpEndpoint {
  readonly id: string;
  readonly label: string;
  readonly transport: McpEndpointTransport;
  readonly mode: McpEndpointMode;
}

/** The persisted endpoint list of the workspace. */
export interface McpEndpoints {
  readonly endpoints: readonly McpEndpoint[];
}

const ENDPOINT_MODES: ReadonlySet<string> = new Set(['native', 'preloaded', 'none', 'disabled']);

function isTransport(value: unknown): value is McpEndpointTransport {
  if (typeof value !== 'object' || !value) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'http') {
    return (
      typeof candidate.url === 'string' &&
      candidate.url.length > 0 &&
      (typeof candidate.token === 'undefined' || typeof candidate.token === 'string')
    );
  }
  if (candidate.kind === 'stdio') {
    return (
      typeof candidate.command === 'string' &&
      candidate.command.length > 0 &&
      (typeof candidate.args === 'undefined' ||
        (Array.isArray(candidate.args) && candidate.args.every((arg) => typeof arg === 'string')))
    );
  }
  return false;
}

/**
 * Checks that a value is a valid McpEndpoint.
 * Use this guard where the endpoint list arrives without type backing, above all from the persisted record.
 *
 * @param value The value to check. It can have any type.
 * @returns True when the value satisfies the endpoint shape.
 */
export function isMcpEndpoint(value: unknown): value is McpEndpoint {
  if (typeof value !== 'object' || !value) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.label === 'string' &&
    candidate.label.length > 0 &&
    isTransport(candidate.transport) &&
    typeof candidate.mode === 'string' &&
    ENDPOINT_MODES.has(candidate.mode)
  );
}

/**
 * Checks that a value is a valid McpEndpoints record.
 *
 * @param value The value to check. It can have any type.
 * @returns True when the value satisfies the record shape.
 */
export function isMcpEndpoints(value: unknown): value is McpEndpoints {
  if (typeof value !== 'object' || !value) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return Array.isArray(candidate.endpoints) && candidate.endpoints.every((endpoint) => isMcpEndpoint(endpoint));
}

/**
 * Sanitizes one endpoint label into a tool name prefix: lowercase letters, digits, and dashes.
 * The prefix joins the tool name with a dot, so saved child-window code can address the tools programmatically.
 *
 * @param label The label to sanitize.
 * @returns The sanitized prefix, or "mcp" when the label holds no usable character.
 */
export function sanitizeEndpointLabel(label: string): string {
  const sanitized = label
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/-{2,}/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
  return sanitized.length > 0 ? sanitized : 'mcp';
}

/**
 * Reads the label collisions of the tool prefix: the first native endpoint of one sanitized
 * prefix keeps it, and every later native endpoint with the same prefix blocks, because both
 * would name their tools `<prefix>.<tool>` and the second set would answer no call. The other
 * modes build no prefixed agent tools, so they never collide.
 *
 * @param endpoints The configured endpoints, in order. The first of one prefix wins.
 * @returns The refusal message per blocked endpoint id.
 */
export function endpointLabelCollisions(endpoints: readonly McpEndpoint[]): ReadonlyMap<string, string> {
  const collisions = new Map<string, string>();
  const owners = new Map<string, string>();
  for (const endpoint of endpoints) {
    if (endpoint.mode !== 'native') {
      continue;
    }
    const prefix = sanitizeEndpointLabel(endpoint.label);
    const owner = owners.get(prefix);
    if (owner) {
      collisions.set(
        endpoint.id,
        `The label "${endpoint.label}" sanitizes to "${prefix}", the same tool prefix as "${owner}". Rename one endpoint.`,
      );
      continue;
    }
    owners.set(prefix, endpoint.label);
  }
  return collisions;
}

/** One image a vision model sees, as base64 data without the data-url prefix. */
export interface McpImage {
  readonly data: string;
  readonly mimeType: string;
}

/** The live state of one endpoint connection. */
export interface McpServerState {
  readonly id: string;
  readonly label: string;
  readonly mode: McpEndpoint['mode'];
  readonly state: 'connecting' | 'connected' | 'error' | 'dormant';
  readonly error: string | null;
  readonly toolNames: readonly string[];
  readonly resourceUris: readonly string[];
}

/** One agent tool descriptor that the native mode contributes to the chat tool list. */
export interface McpNativeTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly endpointId: string;
}

/** One native tool call result: the text the model reads and the images a vision model sees. */
export interface McpCallResult {
  readonly isError: boolean;
  readonly text: string;
  readonly images: readonly McpImage[];
}
