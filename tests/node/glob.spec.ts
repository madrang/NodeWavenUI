/**
 * Specs for the glob matching of the folder listing: `*` stays inside one name, `**` crosses
 * folders, `?` matches one character, a pattern without a separator matches the file name at any
 * depth, and every other character matches itself.
 */

import { expect } from 'chai';
import { matchesGlob } from '../../dist/shared/glob.js';

/** One glob and the paths it matches and the paths it refuses. */
const GLOBS: ReadonlyArray<{
  readonly pattern: string;
  readonly matched: readonly string[];
  readonly refused: readonly string[];
}> = [
  {
    pattern: '*.ts',
    matched: ['a.ts', 'src/a.ts', 'src/deep/b.ts'],
    refused: ['a.tsx', 'a.ts/map', 'src'],
  },
  { pattern: 'src/*.ts', matched: ['src/a.ts'], refused: ['a.ts', 'src/deep/a.ts', 'lib/src/a.ts'] },
  {
    pattern: 'src/**/*.ts',
    matched: ['src/a.ts', 'src/deep/a.ts', 'src/deep/deeper/b.ts'],
    refused: ['a.ts', 'lib/a.ts'],
  },
  { pattern: '**/*.ts', matched: ['a.ts', 'deep/a.ts', 'deep/deep/b.ts'], refused: ['a.js', 'a.ts/x.ts.bak'] },
  { pattern: '**', matched: ['a.ts', 'deep/a.ts', 'deep/deep/x'], refused: [] },
  { pattern: 'a?.ts', matched: ['ab.ts', 'src/ab.ts'], refused: ['a.ts', 'abc.ts'] },
  { pattern: 'src', matched: ['src', 'lib/src'], refused: ['src/a.ts', 'xsrc'] },
  { pattern: 'a.b.ts', matched: ['a.b.ts', 'lib/a.b.ts'], refused: ['axb.ts'] },
  { pattern: 'a+b.ts', matched: ['a+b.ts'], refused: ['aab.ts', 'ab.ts'] },
];

describe('the glob of a folder listing', () => {
  for (const { pattern, matched, refused } of GLOBS) {
    it(`reads the glob "${pattern}"`, () => {
      for (const path of matched) {
        expect(matchesGlob(path, pattern), `${path} matches`).to.equal(true);
      }
      for (const path of refused) {
        expect(matchesGlob(path, pattern), `${path} refuses`).to.equal(false);
      }
    });
  }
});
