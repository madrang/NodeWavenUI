/**
 * Specs for the diff model: a unified diff reads into its file head, hunk heads, and lines, each
 * with its marker and its text without the marker, and a section that names no file falls back to
 * the given path. The head of a move names both of its paths, and the change line names each
 * change of a patch.
 */

import { expect } from 'chai';
import { describeChange, readDiff } from '../../dist/renderer/text/diff.js';

const PATCH = [
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,2 +1,3 @@',
  ' const kept = 1;',
  '-const old = 2;',
  '+const fresh = 2;',
  '+const added = 3;',
  '\\ No newline at end of file',
].join('\n');

describe('the diff model', () => {
  it('reads one unified diff into its lines, with the markers off the text', () => {
    expect(readDiff(PATCH, '/work/src/app.ts')).to.deep.equal([
      { kind: 'file', marker: '', text: 'b/src/app.ts' },
      { kind: 'hunk', marker: '@@', text: ' -1,2 +1,3 @@' },
      { kind: 'context', marker: ' ', text: 'const kept = 1;' },
      { kind: 'remove', marker: '-', text: 'const old = 2;' },
      { kind: 'add', marker: '+', text: 'const fresh = 2;' },
      { kind: 'add', marker: '+', text: 'const added = 3;' },
      // The note keeps the space after its marker, the way the review view renders it.
      { kind: 'note', marker: '\\', text: ' No newline at end of file' },
    ]);
  });

  it('heads a section that names no file with the given path', () => {
    const lines = readDiff('@@ -1,1 +1,1 @@\n-old\n+new', '/work/note.txt');
    expect(lines).to.deep.equal([
      { kind: 'file', marker: '', text: '/work/note.txt' },
      { kind: 'hunk', marker: '@@', text: ' -1,1 +1,1 @@' },
      { kind: 'remove', marker: '-', text: 'old' },
      { kind: 'add', marker: '+', text: 'new' },
    ]);
  });

  it('reads the head of a move as the path the file moves from and the one it moves to', () => {
    // A move that changes no line holds no hunk, so its head is the whole diff.
    const move = ['--- src/app.ts', '+++ lib/app.ts'].join('\n');
    expect(readDiff(move, '/work/src/app.ts')).to.deep.equal([
      { kind: 'file', marker: '', text: 'src/app.ts → lib/app.ts' },
    ]);
  });
});

/** One change of a patch and the line the review shows for it. */
const CHANGE_LINES: ReadonlyArray<{
  readonly name: string;
  readonly patch: { readonly path: string; readonly change?: string; readonly target?: string | null };
  readonly line: string;
}> = [
  { name: 'a record that stores no change', patch: { path: '/work/note.txt' }, line: '/work/note.txt' },
  { name: 'an edit', patch: { path: '/work/note.txt', change: 'edit', target: null }, line: '/work/note.txt' },
  { name: 'a creation', patch: { path: '/work/new.txt', change: 'create' }, line: 'Create /work/new.txt as an empty file' },
  { name: 'a deletion', patch: { path: '/work/old.txt', change: 'delete' }, line: 'Delete /work/old.txt' },
  {
    name: 'a move',
    patch: { path: '/work/a.ts', change: 'move', target: '/work/lib/b.ts' },
    line: 'Move /work/a.ts to /work/lib/b.ts',
  },
  {
    name: 'a copy',
    patch: { path: '/work/copy.ts', change: 'copy', target: '/work/a.ts' },
    line: 'Copy /work/a.ts to /work/copy.ts',
  },
];

describe('the change line of one patch', () => {
  for (const { name, patch, line } of CHANGE_LINES) {
    it(`names ${name}`, () => {
      expect(describeChange(patch)).to.equal(line);
    });
  }
});
