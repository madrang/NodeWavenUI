/**
 * The frame token of a webview address. The workspace page writes it into the address that a
 * frame loads, and the main process reads it back. The guest preload reads it too, from the
 * search of the address of its document. A sandboxed preload cannot import a module, so the
 * preload carries its own copy of the name.
 */

/** The name of the query parameter that carries the frame token. */
const FRAME_TOKEN = 'nvframe';

/**
 * Adds the frame token to one address. The token joins the query before the fragment.
 *
 * @param url The frame address.
 * @param id The frame id, which the token carries.
 * @returns The address with the token.
 */
export function withFrameToken(url: string, id: number): string {
  const fragmentAt = url.indexOf('#');
  const head = fragmentAt === -1 ? url : url.slice(0, fragmentAt);
  const fragment = fragmentAt === -1 ? '' : url.slice(fragmentAt);
  return `${head}${head.includes('?') ? '&' : '?'}${FRAME_TOKEN}=${id}${fragment}`;
}

/**
 * Reads the frame token of one address.
 *
 * @param url The address a webview loads.
 * @returns The frame id that the token carries, or null when the address carries none.
 */
export function frameTokenOf(url: string): number | null {
  let text: string | null;
  try {
    text = new URL(url).searchParams.get(FRAME_TOKEN);
  } catch {
    return null;
  }
  const token = Number(text);
  return Number.isInteger(token) && token > 0 ? token : null;
}
