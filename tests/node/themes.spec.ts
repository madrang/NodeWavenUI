/**
 * Specs for the shared theme facts: the id guard keeps a path separator out of a theme id, because
 * the worker core joins the stored id to a themes folder of the app root.
 */

import { expect } from 'chai';
import { isThemeId } from '../../dist/shared/themes.js';

describe('the shared theme facts', () => {
  it('reads a non-empty string without a path separator as a theme id.', () => {
    expect(isThemeId('legacy-phosphor')).to.equal(true);
    expect(isThemeId('My Theme')).to.equal(true);
    for (const value of ['', 'light/gray', 'light\\gray', null, 7, undefined]) {
      expect(isThemeId(value), String(value)).to.equal(false);
    }
  });
});
