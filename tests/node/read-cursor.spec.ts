/**
 * Specs for the pages of the read tool: a cursor round-trips through its opaque string and
 * refuses damage, a page holds whole rows up to the character budget, the cursor of a page
 * continues at the row after it, and the last page carries no cursor.
 */

import { expect } from 'chai';
import { decodeCursor, encodeCursor, pageOf, READ_PAGE_CHARS, type ReadCursor } from '../../dist/worker/read-cursor.js';

/** One cursor of each action that pages. */
const CURSORS: readonly ReadCursor[] = [
  { action: 'read', path: '/work/note.md', row: 2000 },
  { action: 'lines', path: '/work/note.md', row: 40, startLine: 2, endLine: 120 },
  { action: 'window', path: '/work/note.md', row: 12, startLine: 10, endLine: 30 },
  { action: 'folder', path: '/work', row: 300, pattern: '**/*.ts' },
];

/** Strings that are no cursor of the read tool. */
const DAMAGED: readonly string[] = [
  '',
  'not-a-cursor',
  Buffer.from('[]', 'utf-8').toString('base64url'),
  Buffer.from('{"action":"read"}', 'utf-8').toString('base64url'),
  Buffer.from('{"action":"read","path":"/work","row":-1}', 'utf-8').toString('base64url'),
  Buffer.from('{"action":"read","path":"/work","row":"3"}', 'utf-8').toString('base64url'),
  Buffer.from('{"action":"lines","path":"/work","row":3,"startLine":"2"}', 'utf-8').toString('base64url'),
];

describe('the cursor of a page', () => {
  for (const cursor of CURSORS) {
    it(`round-trips the cursor of a ${cursor.action} page`, () => {
      expect(decodeCursor(encodeCursor(cursor))).to.deep.equal(cursor);
    });
  }

  for (const text of DAMAGED) {
    it(`refuses the damaged cursor "${text}"`, () => {
      expect(decodeCursor(text)).to.equal(null);
    });
  }

  it('keeps the cursor opaque: the string holds no path', () => {
    expect(encodeCursor({ action: 'read', path: '/work/note.md', row: 1 })).to.not.include('note.md');
  });
});

describe('the pages of one read', () => {
  /** Rows that each hold all but one character of a fifth of the budget, so a page holds five. */
  const row = 'x'.repeat(READ_PAGE_CHARS / 5 - 1);
  const rows = Array.from({ length: 12 }, (_value, index) => `${index} ${row}`.slice(0, row.length));

  it('cut whole rows at the budget, and the last page carries no cursor', () => {
    const pages: string[][] = [];
    let cursor: ReadCursor | null = null;
    // A loop with a floor, so a cursor that never ends fails the test instead of hanging it.
    for (let count = 0; count < 10; count += 1) {
      const page = pageOf(rows, { action: 'read', path: '/work/note.md' }, cursor);
      pages.push([...page.rows]);
      expect(page.rows.join('\n').length).to.be.at.most(READ_PAGE_CHARS);
      cursor = page.next;
      if (!cursor) {
        break;
      }
    }
    expect(pages.map((page) => page.length)).to.deep.equal([5, 5, 2]);
    expect(pages.flat()).to.deep.equal(rows);
  });

  it('starts the next page at the row after the last row of the page before', () => {
    const first = pageOf(rows, { action: 'read', path: '/work/note.md' }, null);
    expect(first.next?.row).to.equal(5);
    const second = pageOf(rows, { action: 'read', path: '/work/note.md' }, first.next);
    expect(second.rows[0]).to.equal(rows[5]);
  });

  it('cuts one row that is over the budget on its own, names the cut, and ends the page', () => {
    const long = `${'y'.repeat(READ_PAGE_CHARS + 25)}`;
    const page = pageOf([long, 'after'], { action: 'read', path: '/work/note.md' }, null);
    expect(page.rows).to.have.lengthOf(1);
    expect(page.rows[0]).to.include('… (the row holds 25 more characters, and the read cut it)');
    expect(page.next?.row).to.equal(1);
  });

  it('reads a cursor past the last row as an empty page with no cursor', () => {
    const page = pageOf(rows, { action: 'read', path: '/work/note.md' }, { action: 'read', path: '/work/note.md', row: 12 });
    expect(page.rows).to.deep.equal([]);
    expect(page.next).to.equal(null);
  });
});
