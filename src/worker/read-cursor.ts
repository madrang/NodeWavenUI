/**
 * The pages of the read tool, after the pagination of the MCP standard (revision 2026-07-28): the
 * cursor is an opaque string, the tool sets the size of a page, and an answer with no cursor ends
 * the read. A page holds whole rows up to a budget of characters.
 */

/** The characters one page holds at most. */
export const READ_PAGE_CHARS = 50000;

/** What one cursor carries: the call it continues, and the row of that call its page stopped at. */
export interface ReadCursor {
  readonly action: string;
  readonly path: string;
  /** The index of the first row the next page returns. */
  readonly row: number;
  /** The glob of a folder listing. */
  readonly pattern?: string;
  /** The first line of the range a page cuts: the line an exact range starts at, or the first line
   * of a window. */
  readonly startLine?: number;
  /** The last line of the range a page cuts: the line an exact range ends at, or the last line of a
   * window. */
  readonly endLine?: number;
}

/** The call one cursor continues, without its row. */
export type ReadCursorCall = Omit<ReadCursor, 'row'>;

/** One page of rows, and the cursor of the page after it, or null at the end. */
export interface ReadPage {
  readonly rows: readonly string[];
  readonly next: ReadCursor | null;
}

/** True when a value is a record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

/** Writes one cursor as the opaque string a call passes back. */
export function encodeCursor(cursor: ReadCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf-8').toString('base64url');
}

/**
 * Reads one cursor string.
 *
 * @param text The cursor argument of a call.
 * @returns The cursor, or null when the string is no cursor of this tool.
 */
export function decodeCursor(text: string): ReadCursor | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, 'base64url').toString('utf-8'));
  } catch {
    return null;
  }
  if (
    !isRecord(value) || typeof value['action'] !== 'string' || typeof value['path'] !== 'string' ||
    typeof value['row'] !== 'number' || !Number.isInteger(value['row']) || value['row'] < 0 ||
    (Object.hasOwn(value, 'pattern') && typeof value['pattern'] !== 'string') ||
    (Object.hasOwn(value, 'startLine') && typeof value['startLine'] !== 'number') ||
    (Object.hasOwn(value, 'endLine') && typeof value['endLine'] !== 'number')
  ) {
    return null;
  }
  const pattern = value['pattern'];
  const startLine = value['startLine'];
  const endLine = value['endLine'];
  return {
    action: value['action'],
    path: value['path'],
    row: value['row'],
    ...(typeof pattern === 'string' ? { pattern } : {}),
    ...(typeof startLine === 'number' ? { startLine } : {}),
    ...(typeof endLine === 'number' ? { endLine } : {}),
  };
}

/**
 * Cuts the rows of one call into the page one cursor names: whole rows up to the character budget,
 * from the row the cursor names, or from the first row. A row that is over the budget on its own
 * is cut at the budget, its marker names the cut, and the page ends there.
 *
 * @param rows Every row of the call, in order.
 * @param resume The call the next cursor continues.
 * @param cursor The cursor of the call, or null for the first page.
 * @returns The page, and the cursor of the next one or null at the end.
 */
export function pageOf(rows: readonly string[], resume: ReadCursorCall, cursor: ReadCursor | null): ReadPage {
  const page: string[] = [];
  let size = 0;
  let index = cursor?.row ?? 0;
  while (index < rows.length) {
    const row = rows[index] ?? '';
    if (row.length > READ_PAGE_CHARS) {
      page.push(
        `${row.slice(0, READ_PAGE_CHARS)}\n… (the row holds ${row.length - READ_PAGE_CHARS} more characters, and the read cut it)`,
      );
      index += 1;
      break;
    }
    // The first row of a page always fits: a page never comes back empty while rows remain.
    if (page.length > 0 && size + row.length + 1 > READ_PAGE_CHARS) {
      break;
    }
    page.push(row);
    size += row.length + 1;
    index += 1;
  }
  return { rows: page, next: index < rows.length ? { ...resume, row: index } : null };
}

/** The line that ends a page before the last, with the cursor of the next page. */
export function nextCursorLine(next: ReadCursor): string {
  return `(the read stops here. Pass cursor "${encodeCursor(next)}" with the same call to read the next page.)`;
}
