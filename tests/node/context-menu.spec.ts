/**
 * Specs for the position of the child menu of one context menu entry: beside its entry, inside
 * the viewport. And specs for the rule that closes the open menu.
 */

import { expect } from 'chai';
import { childMenuPosition, closesMenu } from '../../dist/renderer/context-menu.js';

/** One viewport, one child menu, and one frame: the offset of the first entry of a menu in its root. */
const VIEWPORT = { width: 1200, height: 800 };
const SIZE = { width: 200, height: 120 };
const FRAME = 5;

/** Every placement rule: the box of the entry, and where the child lands. */
const PLACEMENTS: readonly {
  readonly name: string;
  readonly entry: { readonly left: number; readonly right: number; readonly top: number };
  readonly place: { readonly left: number; readonly top: number };
}[] = [
  {
    name: 'The child sits at the right of its entry, with its first entry on the line of the entry.',
    entry: { left: 20, right: 180, top: 100 },
    place: { left: 180, top: 95 },
  },
  {
    name: 'The child sits at the left of its entry when the viewport holds no room at the right.',
    entry: { left: 980, right: 1140, top: 100 },
    place: { left: 780, top: 95 },
  },
  {
    name: 'The child stays past the left margin when its entry spans the viewport.',
    entry: { left: 10, right: 1190, top: 300 },
    place: { left: 6, top: 295 },
  },
  {
    name: 'The child ends at the bottom margin when its height runs past it.',
    entry: { left: 20, right: 180, top: 700 },
    place: { left: 180, top: 674 },
  },
];

/** Every rule that closes the open menu or leaves it: the event of the page, where its target lands,
 * and the answer. A menu entry can hold the focus, so a key can land inside the menu. */
const DISMISSALS: readonly {
  readonly name: string;
  readonly event: { readonly type: string; readonly key?: string };
  readonly targetInside: boolean;
  readonly closes: boolean;
}[] = [
  {
    name: 'An Escape key closes the menu from the entry that holds the focus.',
    event: { type: 'keydown', key: 'Escape' },
    targetInside: true,
    closes: true,
  },
  {
    name: 'An Escape key closes the menu from a target outside it.',
    event: { type: 'keydown', key: 'Escape' },
    targetInside: false,
    closes: true,
  },
  {
    name: 'Another key leaves the menu open from inside it.',
    event: { type: 'keydown', key: 'a' },
    targetInside: true,
    closes: false,
  },
  {
    name: 'Another key leaves the menu open from outside it.',
    event: { type: 'keydown', key: 'a' },
    targetInside: false,
    closes: false,
  },
  {
    name: 'A pointer press outside the menu closes it.',
    event: { type: 'pointerdown' },
    targetInside: false,
    closes: true,
  },
  {
    name: 'A pointer press inside the menu leaves it open.',
    event: { type: 'pointerdown' },
    targetInside: true,
    closes: false,
  },
];

describe('the child menu of one context menu entry', () => {
  for (const { name, entry, place } of PLACEMENTS) {
    it(name, () => {
      expect(childMenuPosition(entry, SIZE, VIEWPORT, FRAME)).to.deep.equal(place);
    });
  }
});

describe('the rule that closes the open context menu', () => {
  for (const { name, event, targetInside, closes } of DISMISSALS) {
    it(name, () => {
      expect(closesMenu(event, targetInside)).to.equal(closes);
    });
  }
});
