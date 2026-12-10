/**
 * The contrast check of a theme palette.
 *
 * The theme registry runs it on every theme file it reads, so the settings pane marks a theme that
 * reads under the palette floor. The spec runs it on every built-in palette, against the margins
 * the palette rules hold. The module reads the custom properties of one file that hold a literal
 * color, computes the WCAG contrast ratio of each pair the palette rules name, and lists the pairs
 * that read under their floor. A file that lacks a required property, or that sets one to a color
 * the check cannot read, gets no verdict. The module stays platform-free.
 */

/** One color in sRGB. Each channel runs from 0 to 255. */
export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** The custom properties of one theme file that hold a literal color, by property name. */
export type PaletteColors = ReadonlyMap<string, Rgb>;

/** A background that mixes the surface into the page, or is one of the two. */
export type PlainBackground = 'page' | 'surface' | 'field' | 'code' | 'rail';

/** The backgrounds the palette rules name, by the key the pages translate. */
export type PaletteBackground = PlainBackground | 'filterChip' | 'taskBadge' | 'removeHover' | 'closeHover' | 'strongAccent';

/** Every plain background. */
export const PLAIN_BACKGROUNDS: readonly PlainBackground[] = ['page', 'surface', 'field', 'code', 'rail'];

/** Every background key, for a spec that walks the dictionaries. */
export const PALETTE_BACKGROUNDS: readonly PaletteBackground[] = [
  ...PLAIN_BACKGROUNDS,
  'filterChip',
  'taskBadge',
  'removeHover',
  'closeHover',
  'strongAccent',
];

/** The floors one check holds, as contrast ratios. */
export interface PaletteFloors {
  /** The text color on every background. */
  readonly text: number;
  /** The muted color on every background. */
  readonly muted: number;
  /** The accent color on the plain backgrounds and on its tints. */
  readonly accent: number;
  /** The error color on the plain backgrounds and on its hover tints. */
  readonly error: number;
  /** The ok color, the warning color, and the chart colors. */
  readonly chart: number;
  /** The text on the strong accent. */
  readonly onAccent: number;
  /** The border on the page. */
  readonly borderPage: number;
  /** The border on the surface and on the field. */
  readonly borderSurface: number;
  /** The border of the controls. */
  readonly controlBorder: number;
}

/** The floor the settings pane holds a user theme to. */
export const PALETTE_FLOOR: PaletteFloors = {
  text: 4.5,
  muted: 4.5,
  accent: 4.5,
  error: 4.5,
  chart: 4.5,
  onAccent: 4.5,
  borderPage: 2.5,
  borderSurface: 2.0,
  controlBorder: 3.0,
};

/** One pair that reads under its floor. */
export interface PaletteFailure {
  /** The property that reads under its floor, as the theme file names it. */
  readonly subject: string;
  /** The background the property reads on. */
  readonly background: PaletteBackground;
  /** The contrast ratio of the pair, rounded to two decimals. */
  readonly ratio: number;
  /** The floor of the pair. */
  readonly floor: number;
}

/** The verdict of one palette: the pairs under their floor. A palette that clears every floor holds none. */
export interface PaletteContrast {
  readonly failures: readonly PaletteFailure[];
}

/** The count of chart colors a palette carries. */
const CHART_COLORS = 6;

/** The properties every palette sets. A file that lacks one gets no verdict. */
const REQUIRED: readonly string[] = [
  '--bg',
  '--surface',
  '--field',
  '--text',
  '--muted',
  '--accent',
  '--accent-strong',
  '--on-accent',
  '--error',
  '--border',
];

/** The backgrounds that take no code. */
const OFF_CODE: readonly PlainBackground[] = ['page', 'surface', 'field', 'rail'];

/** The weight of the surface in the code background. */
const CODE_WEIGHT = 0.55;

/** The weight of the surface in the rail background. */
const RAIL_WEIGHT = 0.4;

/** The weight of the accent in the tint of the active filter chip, over the rail background. */
const FILTER_CHIP_WEIGHT = 0.1;

/** The weight of the accent in the tint of a task badge, over the surface. */
const TASK_BADGE_WEIGHT = 0.18;

/** The weight of the error color in the hover tint of a Remove button, over the surface. */
const REMOVE_HOVER_WEIGHT = 0.16;

/** The weight of the error color in the hover tint of the tab close button, over the surface. */
const CLOSE_HOVER_WEIGHT = 0.18;

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGB_FUNCTION = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i;
const COMMENT = /\/\*[\s\S]*?\*\//g;
const DECLARATION = /(--[a-z0-9-]+)\s*:\s*([^;]*)/gi;

/**
 * Reads the two hexadecimal digits of one channel.
 *
 * @param digits The two digits.
 * @returns The channel, from 0 to 255.
 */
function channel(digits: string): number {
  return Number.parseInt(digits, 16);
}

/**
 * Reads one literal color: a short or a long hex value, or an `rgb()` function with no alpha.
 *
 * @param value The declared value of one property.
 * @returns The color, or null when the value names no flat color.
 */
export function parseColor(value: string): Rgb | null {
  const text = value.trim();
  const hex = HEX.exec(text);
  if (hex?.[1]) {
    const digits = hex[1];
    const full = digits.length === 3 ? [...digits].map((digit) => digit + digit).join('') : digits;
    return { r: channel(full.slice(0, 2)), g: channel(full.slice(2, 4)), b: channel(full.slice(4, 6)) };
  }
  const functional = RGB_FUNCTION.exec(text);
  if (functional) {
    const color = { r: Number(functional[1]), g: Number(functional[2]), b: Number(functional[3]) };
    const inRange = (part: number): boolean => part >= 0 && part <= 255;
    return inRange(color.r) && inRange(color.g) && inRange(color.b) ? color : null;
  }
  return null;
}

/**
 * Mixes one color into another the way `color-mix(in srgb, color weight%, background)` paints
 * over an opaque background.
 *
 * @param color The color the mix takes at its weight.
 * @param background The color the mix takes for the rest.
 * @param weight The weight of the color, from 0 to 1.
 * @returns The mixed color.
 */
export function mixColors(color: Rgb, background: Rgb, weight: number): Rgb {
  const blend = (from: number, to: number): number => Math.round(from * weight + to * (1 - weight));
  return { r: blend(color.r, background.r), g: blend(color.g, background.g), b: blend(color.b, background.b) };
}

/**
 * Computes the WCAG contrast ratio of two colors.
 *
 * @param first The one color.
 * @param second The other color.
 * @returns The ratio, from 1 to 21.
 */
export function contrastRatio(first: Rgb, second: Rgb): number {
  const channel = (value: number): number => {
    const scaled = value / 255;
    return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (color: Rgb): number =>
    0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
  const one = luminance(first);
  const other = luminance(second);
  return (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05);
}

/**
 * Reads the custom properties of one style sheet that hold a literal color. A property that the
 * sheet sets to a value the check cannot read, or to two different colors, stays out.
 *
 * @param css The text of one theme file.
 * @returns The colors, by property name.
 */
export function readPaletteColors(css: string): PaletteColors {
  const colors = new Map<string, Rgb>();
  const dropped = new Set<string>();
  for (const match of css.replace(COMMENT, '').matchAll(DECLARATION)) {
    const name = (match[1] ?? '').toLowerCase();
    const parsed = parseColor(match[2] ?? '');
    const held = colors.get(name);
    const same = Boolean(parsed && held && held.r === parsed.r && held.g === parsed.g && held.b === parsed.b);
    if (parsed && !dropped.has(name) && (same || !held)) {
      colors.set(name, parsed);
    } else {
      dropped.add(name);
      colors.delete(name);
    }
  }
  return colors;
}

/**
 * Checks one palette against a set of floors. The pairs are the ones the palette rules name: the
 * text and the muted color on every background, the accent and the error color off the code
 * background and on their tints, the state colors and the chart colors on the plain backgrounds,
 * the text on the strong accent, and the borders.
 *
 * @param colors The colors of one theme file.
 * @param floors The floors the palette clears.
 * @returns The pairs under their floor, or null when the palette lacks a required color.
 */
export function checkPaletteContrast(colors: PaletteColors, floors: PaletteFloors): PaletteContrast | null {
  if (REQUIRED.some((subject) => !colors.has(subject))) {
    return null;
  }
  const page = colors.get('--bg') as Rgb;
  const surface = colors.get('--surface') as Rgb;
  const field = colors.get('--field') as Rgb;
  const strong = colors.get('--accent-strong') as Rgb;
  const onAccent = colors.get('--on-accent') as Rgb;
  const border = colors.get('--border') as Rgb;
  const plain: Record<PlainBackground, Rgb> = {
    page,
    surface,
    field,
    code: mixColors(surface, page, CODE_WEIGHT),
    rail: mixColors(surface, page, RAIL_WEIGHT),
  };
  const failures: PaletteFailure[] = [];
  const compare = (
    subject: string,
    color: Rgb,
    background: PaletteBackground,
    over: Rgb,
    floor: number,
  ): void => {
    const ratio = Math.round(contrastRatio(color, over) * 100) / 100;
    if (ratio < floor) {
      failures.push({ subject, background, ratio, floor });
    }
  };
  const onPlain = (subject: string, floor: number, backgrounds: readonly PlainBackground[]): void => {
    const color = colors.get(subject);
    if (color) {
      for (const background of backgrounds) {
        compare(subject, color, background, plain[background], floor);
      }
    }
  };
  const onTint = (
    subject: string,
    floor: number,
    background: PaletteBackground,
    over: PlainBackground,
    weight: number,
  ): void => {
    const color = colors.get(subject);
    if (color) {
      compare(subject, color, background, mixColors(color, plain[over], weight), floor);
    }
  };
  onPlain('--text', floors.text, PLAIN_BACKGROUNDS);
  onPlain('--muted', floors.muted, PLAIN_BACKGROUNDS);
  onPlain('--accent', floors.accent, OFF_CODE);
  onPlain('--error', floors.error, OFF_CODE);
  onPlain('--ok', floors.chart, OFF_CODE);
  onPlain('--warning', floors.chart, OFF_CODE);
  for (let index = 1; index <= CHART_COLORS; index += 1) {
    onPlain(`--chart-${index}`, floors.chart, PLAIN_BACKGROUNDS);
  }
  onTint('--accent', floors.accent, 'filterChip', 'rail', FILTER_CHIP_WEIGHT);
  onTint('--accent', floors.accent, 'taskBadge', 'surface', TASK_BADGE_WEIGHT);
  onTint('--error', floors.error, 'removeHover', 'surface', REMOVE_HOVER_WEIGHT);
  onTint('--error', floors.error, 'closeHover', 'surface', CLOSE_HOVER_WEIGHT);
  compare('--on-accent', onAccent, 'strongAccent', strong, floors.onAccent);
  onPlain('--border', floors.borderPage, ['page']);
  onPlain('--border', floors.borderSurface, ['surface', 'field']);
  // A theme that sets no control border paints its controls with the plain border.
  const control = colors.get('--border-strong') ?? border;
  for (const background of OFF_CODE) {
    compare('--border-strong', control, background, plain[background], floors.controlBorder);
  }
  return { failures };
}
