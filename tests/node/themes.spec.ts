/**
 * Specs for the shared theme facts and the palette rules. The id guard keeps a path separator out
 * of a theme id, because the worker core joins the stored id to a themes folder of the app root.
 * The palette rules read the style sheets of the source tree, which the build copies verbatim:
 * every built-in palette clears its margins, the rules that hold the set together, the fixed
 * palette of the launcher, and the color literals the sheets may carry.
 */

import { expect } from 'chai';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkPaletteContrast,
  contrastRatio,
  PALETTE_BACKGROUNDS,
  readPaletteColors,
  type PaletteColors,
  type PaletteFloors,
  type Rgb,
} from '../../dist/shared/palette-contrast.js';
import { EN } from '../../dist/renderer/locale/en.js';
import { isThemeId } from '../../dist/shared/themes.js';

/** The source root of the repository. */
const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The renderer sources: the pages and the style sheets the build copies. */
const renderer = join(sourceRoot, 'src', 'renderer');

/** The built-in palettes: the name of each file of the themes folder. */
const BUILT_INS: readonly string[] = readdirSync(join(renderer, 'themes'))
  .filter((name) => name.endsWith('.css'))
  .map((name) => name.slice(0, -'.css'.length))
  .sort();

/** The margins the built-in palettes hold over the floor of a user theme. */
const BUILT_IN_MARGINS: PaletteFloors = {
  text: 4.5,
  muted: 4.6,
  accent: 4.8,
  error: 4.6,
  chart: 4.6,
  onAccent: 5.5,
  borderPage: 2.5,
  borderSurface: 2.0,
  controlBorder: 3.0,
};

/** The text of the strong accent on the gray pair: the property it equals, or a color. */
const GRAY_PAIR_TEXT: Readonly<Record<string, string>> = { 'dark-gray': '--bg', 'light-gray': '#ffffff' };

/** The colors of the built-in palettes, by palette name. */
const PALETTES = new Map<string, PaletteColors>(
  BUILT_INS.map((name): [string, PaletteColors] => [
    name,
    readPaletteColors(readFileSync(join(renderer, 'themes', `${name}.css`), 'utf8')),
  ]),
);

/** Reads one built-in palette. */
function paletteOf(name: string): PaletteColors {
  const colors = PALETTES.get(name);
  if (!colors) {
    throw new Error(`The themes folder holds no palette named "${name}".`);
  }
  return colors;
}

/** Reads one color of one built-in palette. */
function colorOf(name: string, property: string): Rgb {
  const color = paletteOf(name).get(property);
  if (!color) {
    throw new Error(`The palette "${name}" sets no ${property}.`);
  }
  return color;
}

/** Tells whether two colors are one. */
function same(first: Rgb, second: Rgb): boolean {
  return first.r === second.r && first.g === second.g && first.b === second.b;
}

/** Orders the properties of a palette by name. */
function byName(first: readonly [string, Rgb], second: readonly [string, Rgb]): number {
  return first[0] < second[0] ? -1 : 1;
}

/** Every style sheet under one folder, by path from the renderer root and without the palettes. */
function sheetsUnder(folder: string): string[] {
  return readdirSync(folder, { recursive: true })
    .map(String)
    .filter((path) => path.endsWith('.css') && !path.startsWith('themes'))
    .sort();
}

/** The lines inside the rule blocks of one style sheet, without the comments and the selectors. */
function declarationsOf(css: string): string[] {
  const declarations: string[] = [];
  let depth = 0;
  for (const line of css.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')) {
    const text = line.trim();
    if (depth > 0 && text && !text.startsWith('}') && !text.startsWith('@') && !text.endsWith('{')) {
      declarations.push(text.replace(/;$/, ''));
    }
    depth += (text.match(/\{/g) ?? []).length - (text.match(/\}/g) ?? []).length;
  }
  return declarations;
}

describe('the shared theme facts', () => {
  it('reads a non-empty string without a path separator as a theme id.', () => {
    expect(isThemeId('legacy-phosphor')).to.equal(true);
    expect(isThemeId('My Theme')).to.equal(true);
    for (const value of ['', 'light/gray', 'light\\gray', null, 7, undefined]) {
      expect(isThemeId(value), String(value)).to.equal(false);
    }
  });
});

describe('the built-in palettes', () => {
  for (const name of BUILT_INS) {
    it(`clear the palette margins in ${name}`, () => {
      const verdict = checkPaletteContrast(paletteOf(name), BUILT_IN_MARGINS);
      expect(verdict, `${name} holds every color the check reads`).to.not.equal(null);
      expect(
        verdict?.failures.map(
          (failure) => `${failure.subject} on ${failure.background} reads ${failure.ratio} under ${failure.floor}`,
        ),
      ).to.deep.equal([]);
    });
  }

  it('set the ok color, the warning color, and the control border', () => {
    for (const name of BUILT_INS) {
      for (const property of ['--ok', '--warning', '--border-strong']) {
        expect(paletteOf(name).has(property), `${name} sets ${property}`).to.equal(true);
      }
    }
  });

  it('take the accent as their first chart color', () => {
    for (const name of BUILT_INS) {
      expect(same(colorOf(name, '--chart-1'), colorOf(name, '--accent')), name).to.equal(true);
    }
  });

  it('give the gray pair a strong accent that takes one text: the page color on Dark Gray, white on Light Gray', () => {
    const white: Rgb = { r: 255, g: 255, b: 255 };
    for (const [name, text] of Object.entries(GRAY_PAIR_TEXT)) {
      expect(same(colorOf(name, '--on-accent'), text === '--bg' ? colorOf(name, '--bg') : white), name).to.equal(
        true,
      );
    }
  });

  it('ring a latched pill in the color of its label where the strong accent reads under 3.5:1 on the surface', () => {
    for (const name of BUILT_INS) {
      const near = contrastRatio(colorOf(name, '--accent-strong'), colorOf(name, '--surface')) < 3.5;
      expect(paletteOf(name).has('--latched-ring'), name).to.equal(near);
      if (near) {
        expect(same(colorOf(name, '--latched-ring'), colorOf(name, '--on-accent')), name).to.equal(true);
      }
    }
  });

  it('keep the state colors and the control border out of the bare root of the default theme', () => {
    // A page on the bare root leaves the three unset, so a user theme that sets none of them keeps
    // the fallbacks of the rules that read them.
    const css = readFileSync(join(renderer, 'themes', 'dark-gray.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const OPTIONAL = ['--ok', '--warning', '--border-strong'];
    const blocks = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g)).map((match) => ({
      selectors: (match[1] ?? '').split(',').map((selector) => selector.trim()),
      declared: OPTIONAL.filter((name) => new RegExp(`\\s*${name}\\s*:`).test(match[2] ?? '')),
    }));
    expect(blocks.length).to.be.above(0);
    for (const block of blocks) {
      expect(block.declared, block.selectors.join(', ')).to.deep.equal(block.selectors.includes(':root') ? [] : OPTIONAL);
    }
  });
});

describe('the fixed palette of the launcher', () => {
  it('is the default palette without its chart colors', () => {
    const launcher = [...readPaletteColors(readFileSync(join(renderer, 'launcher.css'), 'utf8'))].sort(byName);
    const dark = [...paletteOf('dark-gray')].filter(([name]) => !name.startsWith('--chart-')).sort(byName);
    expect(launcher).to.deep.equal(dark);
  });
});

describe('the style sheets of the pages', () => {
  /** One color literal in the value of a declaration. */
  const LITERAL = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(/i;

  /** A property of the fixed palette of the launcher, or a badge color of a file format. */
  const PALETTE_PROPERTY =
    /^--(bg|text|muted|surface|field|border|accent|on-accent|accent-strong|error|ok|warning|border-strong|icon-color|icon-ink): #[0-9a-f]{6}$/;

  /** The sheets whose palette properties may hold a literal. */
  const PALETTE_SHEETS: readonly string[] = ['launcher.css', 'icons.css'];

  /** A shadow paints a translucent black that no palette variable names. */
  const SHADOW = /^(--shadow|box-shadow):/;

  /** The declarations outside the palettes that keep a literal: the ink of a badge, the quiet zone
   * of the QR code, and the scrim of the rail. */
  const KEPT: readonly { readonly sheet: string; readonly declaration: RegExp }[] = [
    { sheet: 'icons.css', declaration: /^stroke: var\(--icon-ink, #ffffff\)$/ },
    { sheet: join('views', 'settings', 'styles.css'), declaration: /^background: #fff$/ },
    { sheet: join('remote', 'remote.css'), declaration: /^background: rgb\(0 0 0 \/ 0\.45\)$/ },
  ];

  it('carry no color literal apart from the palettes, the shadows, the badge colors of the file formats, and the kept declarations', () => {
    const offenders: string[] = [];
    for (const sheet of sheetsUnder(renderer)) {
      const kept = KEPT.filter((entry) => entry.sheet === sheet);
      for (const declaration of declarationsOf(readFileSync(join(renderer, sheet), 'utf8'))) {
        if (!LITERAL.test(declaration)) {
          continue;
        }
        const allowed =
          SHADOW.test(declaration) ||
          (PALETTE_SHEETS.includes(sheet) && PALETTE_PROPERTY.test(declaration)) ||
          kept.some((entry) => entry.declaration.test(declaration));
        if (!allowed) {
          offenders.push(`${sheet}: ${declaration}`);
        }
      }
    }
    expect(offenders).to.deep.equal([]);
  });
});

describe('the contrast note of the theme selector', () => {
  it('names every background of the check in the dictionary, and nothing more', () => {
    const names = EN.settings.workspaceSection.contrastBackgrounds;
    expect(Object.keys(names).sort()).to.deep.equal([...PALETTE_BACKGROUNDS].sort());
    for (const name of Object.values(names)) {
      expect(name.trim().length, name).to.be.above(0);
    }
  });
});
