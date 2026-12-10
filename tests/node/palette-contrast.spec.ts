/**
 * Specs for the contrast check of a palette: the color reader, the property reader, and the pairs
 * the check names. The built-in palettes have their spec in themes.spec.ts.
 */

import { expect } from 'chai';
import {
  checkPaletteContrast,
  contrastRatio,
  mixColors,
  PALETTE_FLOOR,
  parseColor,
  readPaletteColors,
  type PaletteColors,
  type PaletteFloors,
  type Rgb,
} from '../../dist/shared/palette-contrast.js';

/** A palette of grays that clears the floor by a wide margin. */
const CLEAR: Record<string, string> = {
  '--bg': '#000000',
  '--surface': '#111111',
  '--field': '#0a0a0a',
  '--text': '#ffffff',
  '--muted': '#c8c8c8',
  '--accent': '#ffffff',
  '--accent-strong': '#ffffff',
  '--on-accent': '#000000',
  '--error': '#ff8888',
  '--border': '#808080',
  '--border-strong': '#a0a0a0',
};

/** Builds a palette of the spec: the clear one, with some properties replaced and some dropped. */
function palette(replaced: Record<string, string> = {}, dropped: readonly string[] = []): PaletteColors {
  const css = Object.entries({ ...CLEAR, ...replaced })
    .filter(([name]) => !dropped.includes(name))
    .map(([name, value]) => `${name}: ${value};`)
    .join('\n');
  return readPaletteColors(css);
}

/** Names the pairs that read under the floor: the property on its background. */
function pairsUnder(colors: PaletteColors, floors: PaletteFloors = PALETTE_FLOOR): string[] {
  const verdict = checkPaletteContrast(colors, floors);
  return (verdict?.failures ?? []).map((failure) => `${failure.subject} on ${failure.background}`);
}

describe('the color reader', () => {
  /** One value and the color it names. Null means that the value names no flat color. */
  const READINGS: readonly (readonly [string, Rgb | null])[] = [
    ['#abc', { r: 170, g: 187, b: 204 }],
    ['#AaBbCc', { r: 170, g: 187, b: 204 }],
    ['  #aabbcc  ', { r: 170, g: 187, b: 204 }],
    ['rgb(1, 2, 3)', { r: 1, g: 2, b: 3 }],
    ['#aabbccdd', null],
    ['rgba(0, 0, 0, 1)', null],
    ['rgb(300, 0, 0)', null],
    ['rgb(0 0 0)', null],
    ['#12', null],
    ['var(--accent)', null],
    ['transparent', null],
    ['', null],
  ];

  for (const [value, color] of READINGS) {
    it(`reads ${JSON.stringify(value)} as ${JSON.stringify(color)}`, () => {
      expect(parseColor(value)).to.deep.equal(color);
    });
  }
});

describe('the contrast ratio and the mix', () => {
  const white: Rgb = { r: 255, g: 255, b: 255 };
  const black: Rgb = { r: 0, g: 0, b: 0 };

  it('reads 21 between white and black, 1 between two equal colors, and the same in both orders', () => {
    expect(contrastRatio(white, black)).to.equal(21);
    expect(contrastRatio(white, white)).to.equal(1);
    expect(contrastRatio(black, white)).to.equal(contrastRatio(white, black));
  });

  it('mixes a color into a background at its weight, as color-mix paints it', () => {
    expect(mixColors(white, black, 0.18)).to.deep.equal({ r: 46, g: 46, b: 46 });
    expect(mixColors(white, black, 0)).to.deep.equal(black);
    expect(mixColors(white, black, 1)).to.deep.equal(white);
  });
});

describe('the property reader', () => {
  it('keeps the literal colors of a sheet and skips a comment, a function, and a length', () => {
    const colors = readPaletteColors(
      [
        '/* A comment that names --text: #000000; */',
        ':root {',
        '  --bg: #ffffff;',
        '  --text: var(--bg);',
        '  --muted: rgb(1, 2, 3);',
        '  --pad: 16px;',
        '}',
      ].join('\n'),
    );
    expect(Object.fromEntries(colors)).to.deep.equal({
      '--bg': { r: 255, g: 255, b: 255 },
      '--muted': { r: 1, g: 2, b: 3 },
    });
  });

  it('keeps a property that two blocks set to one color, and drops one that two blocks set to two colors', () => {
    const colors = readPaletteColors(
      [':root { --a: #ffffff; --b: #ffffff; }', ':root[x] { --A: #ffffff; --b: #000000; }'].join('\n'),
    );
    expect(Object.fromEntries(colors)).to.deep.equal({ '--a': { r: 255, g: 255, b: 255 } });
  });
});

describe('the contrast check of a palette', () => {
  it('reads a palette that clears the floor as clear', () => {
    expect(pairsUnder(palette())).to.deep.equal([]);
  });

  it('gives no verdict to a palette that lacks a color the check reads', () => {
    const required = Object.keys(CLEAR).filter((name) => name !== '--border-strong');
    for (const name of required) {
      expect(checkPaletteContrast(palette({}, [name]), PALETTE_FLOOR), name).to.equal(null);
    }
    // The control border and the state colors are optional: the check reads the palette without them.
    expect(checkPaletteContrast(palette({}, ['--border-strong', '--ok', '--warning']), PALETTE_FLOOR)).to.deep.equal({
      failures: [],
    });
  });

  /** One palette under the floor: what changed, and the pairs the check reports. */
  const READINGS: readonly {
    readonly name: string;
    readonly replaced: Record<string, string>;
    readonly dropped?: readonly string[];
    readonly reported: readonly string[];
  }[] = [
    {
      name: 'the muted color reads under the floor on every background',
      replaced: { '--muted': '#5a5a5a' },
      reported: ['page', 'surface', 'field', 'code', 'rail'].map((background) => `--muted on ${background}`),
    },
    {
      name: 'the error color reads under the floor on its hover tints too',
      replaced: { '--error': '#666666' },
      reported: ['page', 'surface', 'field', 'rail', 'removeHover', 'closeHover'].map(
        (background) => `--error on ${background}`,
      ),
    },
    {
      name: 'the accent reads under the floor on the tint of a task badge alone',
      replaced: { '--accent': '#808080' },
      reported: ['--accent on taskBadge'],
    },
    {
      name: 'a chart color reads under the floor on every plain background',
      replaced: { '--chart-2': '#303030' },
      reported: ['page', 'surface', 'field', 'code', 'rail'].map((background) => `--chart-2 on ${background}`),
    },
    {
      name: 'the text on the strong accent reads under the floor',
      replaced: { '--on-accent': '#777777' },
      reported: ['--on-accent on strongAccent'],
    },
    {
      name: 'a border that matches the page reads under the border floors',
      replaced: { '--border': '#000000' },
      reported: ['page', 'surface', 'field'].map((background) => `--border on ${background}`),
    },
    {
      name: 'a theme with no control border reads its plain border against the control floor',
      replaced: { '--border': '#000000' },
      dropped: ['--border-strong'],
      reported: [
        ...['page', 'surface', 'field'].map((background) => `--border on ${background}`),
        ...['page', 'surface', 'field', 'rail'].map((background) => `--border-strong on ${background}`),
      ],
    },
  ];

  for (const reading of READINGS) {
    it(`reports ${reading.name}`, () => {
      expect(pairsUnder(palette(reading.replaced, reading.dropped))).to.deep.equal([...reading.reported]);
    });
  }

  it('compares the ratio it reports, rounded to two decimals, and names the floor of the pair', () => {
    // 4.48 reads under the floor of 4.5, and 4.54 clears it.
    expect(pairsUnder(palette({ '--on-accent': '#777777' }))).to.deep.equal(['--on-accent on strongAccent']);
    expect(pairsUnder(palette({ '--on-accent': '#767676' }))).to.deep.equal([]);
    const [failure, ...rest] = checkPaletteContrast(palette({ '--on-accent': '#777777' }), PALETTE_FLOOR)?.failures ?? [];
    expect(failure).to.deep.equal({ subject: '--on-accent', background: 'strongAccent', ratio: 4.48, floor: 4.5 });
    expect(rest).to.deep.equal([]);
  });

  it('holds the floors the caller names', () => {
    // The gray text on the strong accent reads 4.48. It clears a floor of 4.48 and misses one of 4.5.
    const gray = palette({ '--on-accent': '#777777' });
    expect(pairsUnder(gray, { ...PALETTE_FLOOR, onAccent: 4 })).to.deep.equal([]);
    expect(pairsUnder(gray, { ...PALETTE_FLOOR, onAccent: 4.48 })).to.deep.equal([]);
    expect(pairsUnder(gray, { ...PALETTE_FLOOR, onAccent: 4.5 })).to.deep.equal(['--on-accent on strongAccent']);
    // The margins of the built-in palettes read the clear palette as clear.
    const margins: PaletteFloors = { ...PALETTE_FLOOR, onAccent: 5.5, muted: 4.6 };
    expect(pairsUnder(palette(), margins)).to.deep.equal([]);
  });
});
