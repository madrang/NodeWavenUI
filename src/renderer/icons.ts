/**
 * The icon set of the app: one module the workspace window and the phone page share. Every icon
 * is inline SVG on a 24 by 24 grid. The icon strokes in the color of its container, so the style
 * sheets of the page reach every part: `.accent` fills one detail with the accent of the theme,
 * `.badge` fills the square of a file format with its color, and `.glyph` strokes the mark of the
 * format with its ink. The style rules live in `icons.css`, and both pages link that sheet.
 * A static page names its icon with a `data-icon` attribute, and `mountIcons` fills it in. A
 * module that builds DOM calls `createIcon`.
 */

import type { PathRuleMode } from '../shared/permissions.js';

/** The markup inside the root element of each icon. */
const ICON_MARKUP = {
  // The sections of the rail.
  events:
    '<circle class="accent" cx="5" cy="6" r="1.75"/><path d="M9.5 6H20"/><circle class="accent" cx="5" cy="12" r="1.75"/><path d="M9.5 12H20"/><circle class="accent" cx="5" cy="18" r="1.75"/><path d="M9.5 18H20"/>',
  files:
    '<path class="accent" d="M17 11v2a2 2 0 0 0 2 2h2z"/><path d="M3 6a2 2 0 0 1 2-2h4l2 2h4.5"/><path d="M3 6v10a2 2 0 0 0 2 2h2"/><path d="M17 11v2a2 2 0 0 0 2 2h2"/><path d="M13 11h4l4 4v5a2 2 0 0 1-2 2h-6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z"/>',
  tasks:
    '<path class="accent-line" d="M4 7l2 2 4-4"/><path d="M14 7h6"/><path class="accent-line" d="M4 17l2 2 4-4"/><path d="M14 17h6"/>',
  schedule: '<circle cx="12" cy="12" r="8"/><path class="accent-line" d="M12 8v4l3 2"/>',
  settings:
    '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/><circle cx="12" cy="12" r="3"/>',
  // The actions of the editor view and of the file tab of the phone.
  save: '<path class="accent" d="M7 21v-6.5a1.5 1.5 0 0 1 1.5-1.5h7a1.5 1.5 0 0 1 1.5 1.5V21z"/><path d="M7 3v4.5a1.5 1.5 0 0 0 1.5 1.5h3A1.5 1.5 0 0 0 13 7.5V3"/><path d="M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/>',
  task:
    '<path class="accent-line" d="M9 13l2 2 4-4"/><path d="M9 4h6M9 4a2 2 0 0 0-2 2H5v15h14V6h-2a2 2 0 0 0-2-2M9 4a2 2 0 0 1 6 0"/>',
  edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  // The entries of the files tree.
  workspace:
    '<rect class="accent" x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  ts: '<rect class="badge" x="2" y="2" width="20" height="20" rx="5"/><path class="glyph" d="M5.3 8h5M7.8 8v8.5M18.4 10a2 2 0 0 0-2-1.8h-1a2 2 0 0 0 0 4h1.2a2 2 0 0 1 0 4h-1a2 2 0 0 1-2-1.8"/>',
  js: '<rect class="badge" x="2" y="2" width="20" height="20" rx="5"/><path class="glyph" d="M5.8 8h4.5M10.3 8v6a2.5 2.5 0 0 1-5 0v-.5M18.4 10a2 2 0 0 0-2-1.8h-1a2 2 0 0 0 0 4h1.2a2 2 0 0 1 0 4h-1a2 2 0 0 1-2-1.8"/>',
  json:
    '<rect class="badge" x="2" y="2" width="20" height="20" rx="5"/><path class="glyph" d="M9 8H8.5A1.5 1.5 0 0 0 7 9.5v1.75A1.75 1.75 0 0 1 5.25 13 1.75 1.75 0 0 1 7 14.75v1.75A1.5 1.5 0 0 0 8.5 17.5H9M15 8h.5A1.5 1.5 0 0 1 17 9.5v1.75a1.75 1.75 0 0 0 1.75 1.75A1.75 1.75 0 0 0 17 14.75v1.75a1.5 1.5 0 0 1-1.5 1.5H15"/>',
  md: '<rect class="badge" x="2" y="2" width="20" height="20" rx="5"/><path class="glyph" d="M4.5 16.5v-9l3.25 4.5 3.25-4.5v9M16.75 7.5v9M14.5 13.5l2.25 2.5 2.25-2.5"/>',
  html:
    '<rect class="badge" x="2" y="2" width="20" height="20" rx="5"/><path class="glyph" d="M9.5 8.5l-4 3.5 4 3.5M14.5 8.5l4 3.5-4 3.5"/>',
  css: '<rect class="badge" x="2" y="2" width="20" height="20" rx="5"/><path class="glyph" d="M10 6.5l-1.5 11M15.5 6.5l-1.5 11M6 10h12M5 14h12"/>',
  // The access levels of the known paths.
  'access-allow': '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  'access-ask-write': '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  'access-ask': '<path d="M9.5 9.5a2.5 2.5 0 0 1 5 0c0 1.5-2.5 2-2.5 4M12 17.5h.01"/>',
  'access-deny': '<circle cx="12" cy="12" r="8"/><path d="M6.3 6.3l11.4 11.4"/>',
} as const satisfies Readonly<Record<string, string>>;

/** The name of one icon of the set. */
export type IconName = keyof typeof ICON_MARKUP;

/** The name of every icon of the set. */
export const ICON_NAMES: readonly IconName[] = Object.keys(ICON_MARKUP).filter(isIconName);

/** The icon of each file extension the set knows, in lowercase. An extension outside the table reads as the plain file. */
const EXTENSION_ICONS: ReadonlyMap<string, IconName> = new Map([
  ['ts', 'ts'],
  ['tsx', 'ts'],
  ['mts', 'ts'],
  ['cts', 'ts'],
  ['js', 'js'],
  ['jsx', 'js'],
  ['mjs', 'js'],
  ['cjs', 'js'],
  ['json', 'json'],
  ['md', 'md'],
  ['markdown', 'md'],
  ['html', 'html'],
  ['htm', 'html'],
  ['css', 'css'],
]);

/** The access level of one known path as the files tree shows it: the icon of the mode, and the
 * label of the mode in the settings list. */
const ACCESS_LEVELS: Readonly<Record<PathRuleMode, { readonly icon: IconName; readonly label: string }>> = {
  allow: { icon: 'access-allow', label: 'Free read and write' },
  'ask-write': { icon: 'access-ask-write', label: 'Ask on write' },
  ask: { icon: 'access-ask', label: 'Ask on read and write' },
  deny: { icon: 'access-deny', label: 'Deny' },
};

/** True when one value names an icon of the set. */
export function isIconName(value: unknown): value is IconName {
  return typeof value === 'string' && Object.hasOwn(ICON_MARKUP, value);
}

/**
 * Builds one icon of the set.
 *
 * @param name The icon.
 * @returns The root element of the inline SVG. The `icon` class carries the style of the set, and
 * `icon-<name>` reaches one icon alone.
 */
export function createIcon(name: IconName): SVGSVGElement {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  icon.classList.add('icon', `icon-${name}`);
  // The root is an SVG element, so the parser reads the parts in the SVG namespace. The markup
  // comes from the table above, never from a file or a request.
  icon.innerHTML = ICON_MARKUP[name];
  return icon;
}

/**
 * Fills the icons a page names: every element with a `data-icon` attribute gets the icon of its
 * value. An element that holds its icon already keeps it, so a second call changes nothing.
 *
 * @param root The node to search. The document, or the content of one template.
 */
export function mountIcons(root: ParentNode): void {
  for (const element of root.querySelectorAll<HTMLElement>('[data-icon]')) {
    const name = element.dataset.icon;
    if (isIconName(name) && !element.querySelector(':scope > .icon')) {
      element.append(createIcon(name));
    }
  }
}

/**
 * Reads the icon of one entry of the files tree: the folder, the badge of the extension, or the
 * plain file.
 *
 * @param name The name of the entry.
 * @param directory True for a folder.
 * @returns The icon.
 */
export function fileIconKind(name: string, directory: boolean): IconName {
  if (directory) {
    return 'folder';
  }
  const dot = name.lastIndexOf('.');
  return EXTENSION_ICONS.get(dot < 0 ? '' : name.slice(dot + 1).toLowerCase()) ?? 'file';
}

/**
 * Builds the access indicator of one root row of the files tree: the icon of the access mode,
 * with the label of the mode as its tooltip.
 *
 * @param mode The access mode of the known path.
 * @returns The indicator element.
 */
export function createAccessIndicator(mode: PathRuleMode): HTMLSpanElement {
  const level = ACCESS_LEVELS[mode];
  const indicator = document.createElement('span');
  indicator.className = 'rail-access';
  indicator.dataset.access = mode;
  indicator.title = `Agent access: ${level.label}`;
  indicator.setAttribute('aria-label', indicator.title);
  indicator.append(createIcon(level.icon));
  return indicator;
}
