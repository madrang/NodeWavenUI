/**
 * Specs for the frame token of a webview address: the writer adds the token to the query before
 * the fragment, and the reader answers the frame id from the query alone.
 */

import { expect } from 'chai';
import { frameTokenOf, withFrameToken } from '../../dist/shared/frame-token.js';

/** One frame address and its frame id, with the address that carries the token. */
const ADDRESSES: ReadonlyArray<{
  readonly url: string;
  readonly id: number;
  readonly loaded: string;
}> = [
  { url: 'app://renderer/graphs.html', id: 3, loaded: 'app://renderer/graphs.html?nvframe=3' },
  { url: 'https://example.com/page?a=1', id: 12, loaded: 'https://example.com/page?a=1&nvframe=12' },
  { url: 'app://renderer/graphs.html#top', id: 5, loaded: 'app://renderer/graphs.html?nvframe=5#top' },
  { url: 'https://example.com/page?a=1#top', id: 40, loaded: 'https://example.com/page?a=1&nvframe=40#top' },
  { url: 'http://127.0.0.1:9781/redirect.html', id: 400, loaded: 'http://127.0.0.1:9781/redirect.html?nvframe=400' },
];

/** One address that carries no usable token, and the reason. */
const TOKENLESS: ReadonlyArray<{
  readonly url: string;
  readonly why: string;
}> = [
  { url: 'https://example.com/target.html', why: 'a redirect dropped the query' },
  { url: 'https://example.com/page?a=1#nvframe=7', why: 'the token sits in the fragment' },
  { url: 'https://example.com/page?nvframe=', why: 'the token is empty' },
  { url: 'https://example.com/page?nvframe=7a', why: 'the token is not a number' },
  { url: 'https://example.com/page?nvframe=0', why: 'no frame carries the id zero' },
  { url: 'graphs.html', why: 'the address does not parse' },
];

describe('the frame token of a webview address', () => {
  for (const { url, id, loaded } of ADDRESSES) {
    it(`adds the token of frame ${id} to the query of "${url}"`, () => {
      const addressed = withFrameToken(url, id);
      expect(addressed).to.equal(loaded);
      expect(frameTokenOf(addressed), 'the reader answers the id').to.equal(id);
    });
  }

  for (const { url, why } of TOKENLESS) {
    it(`reads no token when ${why}`, () => {
      expect(frameTokenOf(url)).to.equal(null);
    });
  }
});
