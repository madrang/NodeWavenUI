/**
 * The pages of the read tool, after the pagination of the MCP standard (revision 2026-07-28): the
 * cursor is an opaque string, the tool sets the size of a page, and an answer with no cursor ends
 * the read. A page holds whole rows up to a budget of characters. The string of a cursor holds the
 * row of the next page and a short print of its call, so a model copies it whole.
 */

import { createHash } from 'node:crypto';

/** The characters one page holds at most. */
export const READ_PAGE_CHARS = 50000;

/** The hexadecimal digits of the print of a cursor. */
export const CURSOR_PRINT_DIGITS = 8;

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

/** What the string of one cursor carries: the row of the next page, and the print that binds the
 * row to its call. */
export interface DecodedCursor {
  readonly row: number;
  readonly print: string;
}

/** The string of one cursor: the digits of the row, a dot, and the print. */
const CURSOR_TEXT = new RegExp(`^(\\d{1,16})\\.([0-9a-f]{${CURSOR_PRINT_DIGITS}})$`, 'i');

/** The quotes, the backticks, and the period that a model can keep around a cursor it copies out
 * of the sentence that prints it. A cursor starts with a digit and ends with a hexadecimal digit,
 * so the strip leaves a cursor whole. */
const CURSOR_WRAP = /^["'`]+|["'`.]+$/g;

/** The print of one cursor: a short digest of its call and of its row. The string of a cursor holds
 * the print in place of the call, so the string stays short enough for a model to copy whole, and
 * the cursor of another call, or with another row, reads as another print. */
export function cursorPrint(cursor: ReadCursor): string {
  const fields = JSON.stringify([
    cursor.action,
    cursor.path,
    cursor.pattern ?? null,
    cursor.startLine ?? null,
    cursor.endLine ?? null,
    cursor.row,
  ]);
  return createHash('sha256').update(fields, 'utf-8').digest('hex').slice(0, CURSOR_PRINT_DIGITS);
}

/** Writes one cursor as the opaque string a call passes back. */
export function encodeCursor(cursor: ReadCursor): string {
  return `${cursor.row}.${cursorPrint(cursor)}`;
}

/**
 * Reads one cursor string.
 *
 * @param text The cursor argument of a call.
 * @returns The row and the print the string carries, or null when the string is no cursor of this tool.
 */
export function decodeCursor(text: string): DecodedCursor | null {
  const match = CURSOR_TEXT.exec(text.replace(/\s+/g, '').replace(CURSOR_WRAP, ''));
  if (!match) {
    return null;
  }
  const row = Number(match[1]);
  return Number.isSafeInteger(row) ? { row, print: (match[2] ?? '').toLowerCase() } : null;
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
