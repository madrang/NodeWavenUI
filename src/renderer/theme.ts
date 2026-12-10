/**
 * The theme registry of the app.
 * The themes are CSS files, discovered at startup from two folders: the built-in `dist/renderer/themes`
 * folder and the user-owned `themes` folder in the app root. A file `my-color.css` carries the theme id
 * "my-color" and must set the palette variables under `:root[data-theme='my-color']` (see the built-in
 * files for the variable list). Every text color of the built-in palettes reads at 4.5:1 or more on the
 * page, the surface, the field, and the tints of its own color. The border reads at 2.5:1 on the page.
 * The registry checks every theme file it reads against the palette floor (`src/shared/palette-contrast.ts`),
 * and the settings pane marks a theme whose palette reads under it. A user file named like a built-in
 * overrides it. The workspace settings
 * store holds the chosen theme id, and an absent or unknown id falls back to "dark-gray". No platform
 * API for system colors exists, so the app owns its palette. Every page calls `initializeTheme` before
 * it renders, because the discovery reads the filesystem over the bridge. The native UI of the app
 * takes the color scheme of the theme, because the popup of a select and the picker of a date field
 * paint from it.
 */

import { readBridge } from '../shared/bridge.js';
import { checkPaletteContrast, PALETTE_FLOOR, readPaletteColors, type PaletteContrast } from '../shared/palette-contrast.js';
import { BUILT_IN_THEMES_FOLDER, DEFAULT_THEME_ID, USER_THEMES_FOLDER } from '../shared/themes.js';
import { joinPath, listDirectoryNames, readTextFile } from './file-system.js';
import { log } from './logger.js';
import { readAppRootPath } from './node-context.js';

/** One registered theme. */
export interface ThemeDefinition {
  readonly id: string;
  readonly label: string;
  /**
   * The verdict of the palette file against the palette floor: the pairs that read under it, and
   * none when the palette clears it. `initializeTheme` sets it for every file it reads. Null means
   * that the file holds no palette the check can read. It stays absent for a theme whose file the
   * page links already.
   */
  contrast?: PaletteContrast | null;
}

/** One discovered theme: the id, the label, the absolute file it came from, and whether the user folder owns it. */
interface DiscoveredTheme {
  readonly id: string;
  readonly label: string;
  readonly file: string;
  readonly fromUserFolder: boolean;
}

/** One themes folder the discovery reads. */
interface ThemeFolder {
  readonly directory: string;
  readonly warnOnFailure: boolean;
  readonly fromUserFolder: boolean;
}

/** Every registered theme, in id order. `initializeTheme` fills it. */
export const THEMES: ThemeDefinition[] = [];

/** The theme the app uses when the settings store holds no theme or an unknown one. The shared module holds it, because the worker core names the same default to the phone page. */
export { DEFAULT_THEME_ID };

/** The local storage key that mirrors the applied theme, so same-origin app pages follow the active theme. */
export const THEME_MIRROR_KEY = 'app-theme';

/**
 * Lists the CSS file names of one themes folder.
 *
 * @param directory The absolute folder path.
 * @param warnOnFailure True for the built-in folder, whose absence means a broken install. A missing user folder is the normal case.
 * @returns The file names sorted, or an empty list when the folder is missing or unreadable.
 */
async function listThemeFiles(directory: string, warnOnFailure: boolean): Promise<readonly string[]> {
  const names = await listDirectoryNames(directory);
  if (!names) {
    if (warnOnFailure) {
      log.theme.warning(`the themes folder "${directory}" could not be read.`);
    }
    return [];
  }
  return names.filter((name) => name.endsWith('.css')).sort();
}

/** Builds the display label of a theme id: "legacy-phosphor" becomes "Legacy Phosphor". */
function labelOf(id: string): string {
  return id
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * Checks that a value names a registered theme.
 *
 * @param value The value to check. It can have any type.
 * @returns True when a theme carries the id.
 */
export function isKnownThemeId(value: unknown): value is string {
  return typeof value === 'string' && THEMES.some((theme) => theme.id === value);
}

/**
 * Resolves a stored value into a theme id, with the default applied.
 *
 * @param stored The stored value from the workspace settings, or null.
 * @returns The theme id, "dark-gray" when the stored value is absent or unknown.
 */
export function resolveThemeId(stored: string | null): string {
  return isKnownThemeId(stored) ? stored : DEFAULT_THEME_ID;
}

/**
 * Sets one theme on the document and mirrors it. The native color scheme stays with the caller,
 * because `initializeTheme` runs its two sets before every theme file sits in the page.
 *
 * @param themeId The theme id. An unknown id applies the default.
 */
function setDocumentTheme(themeId: string): void {
  const resolved = resolveThemeId(themeId);
  document.documentElement.dataset.theme = resolved;
  localStorage.setItem(THEME_MIRROR_KEY, resolved);
}

/**
 * Applies one theme to the document, mirrors it, and hands its color scheme to the native UI, so
 * same-origin app pages follow the active theme.
 *
 * @param themeId The theme id. An unknown id applies the default.
 */
export function applyTheme(themeId: string): void {
  setDocumentTheme(themeId);
  syncNativeColorScheme();
}

/**
 * Hands the `color-scheme` the theme sets on the root to the native UI of the app. The popup of a
 * select and the picker of a date field are native widgets that paint with the colors of that
 * scheme, so no page style reaches them. A field with candidates of its own takes the shared pick
 * list (`src/renderer/pick-list/pick-list.ts`), which the palette styles.
 */
function syncNativeColorScheme(): void {
  const scheme = getComputedStyle(document.documentElement).colorScheme === 'dark' ? 'dark' : 'light';
  void readBridge()?.app.setColorScheme(scheme);
}

/**
 * Discovers the themes from the built-in folder and the user folder, fills the registry, injects
 * the style elements, and applies the default theme. A user file named like a built-in replaces
 * the built-in entry and lands after the static link, so it overrides it.
 */
export async function initializeTheme(): Promise<void> {
  setDocumentTheme(DEFAULT_THEME_ID);
  const root = await readAppRootPath();
  if (!root) {
    log.theme.warning('the app root could not be read, the theme discovery found nothing.');
    syncNativeColorScheme();
    return;
  }
  const folders: readonly ThemeFolder[] = [
    { directory: joinPath(root, BUILT_IN_THEMES_FOLDER), warnOnFailure: true, fromUserFolder: false },
    { directory: joinPath(root, USER_THEMES_FOLDER), warnOnFailure: false, fromUserFolder: true },
  ];
  const byId = new Map<string, DiscoveredTheme>();
  for (const folder of folders) {
    for (const name of await listThemeFiles(folder.directory, folder.warnOnFailure)) {
      const id = name.slice(0, -'.css'.length);
      if (id.length > 0) {
        byId.set(id, {
          id,
          label: labelOf(id),
          file: joinPath(folder.directory, name),
          fromUserFolder: folder.fromUserFolder,
        });
      }
    }
  }
  const discovered = [...byId.values()].sort((first, second) =>
    first.id < second.id ? -1 : first.id > second.id ? 1 : 0,
  );
  THEMES.length = 0;
  THEMES.push(...discovered.map((theme) => ({ id: theme.id, label: theme.label })));
  setDocumentTheme(localStorage.getItem(THEME_MIRROR_KEY) ?? DEFAULT_THEME_ID);
  const linked = new Set(
    Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).map((link) => link.getAttribute('href')),
  );
  for (const theme of discovered) {
    const name = theme.file.slice(theme.file.lastIndexOf('/') + 1);
    if (!theme.fromUserFolder && linked.has(`themes/${name}`)) {
      continue;
    }
    const text = await readTextFile(theme.file);
    if (!text) {
      log.theme.warning(`the theme file "${theme.file}" could not be loaded.`);
      continue;
    }
    const registered = THEMES.find((entry) => entry.id === theme.id);
    if (registered) {
      registered.contrast = checkPaletteContrast(readPaletteColors(text), PALETTE_FLOOR);
    }
    const style = document.createElement('style');
    style.dataset.themeFile = name;
    style.textContent = text;
    document.head.append(style);
  }
  // The theme files land after the two sets above, so the native UI takes the color scheme here.
  syncNativeColorScheme();
}
