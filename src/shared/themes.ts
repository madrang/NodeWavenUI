/**
 * The theme facts every process of the app shares. The registry itself lives in the pages
 * (`src/renderer/theme.ts`), because its discovery reads the folders of the app root, and the worker
 * core reads the same folders to name the theme of the phone page (`src/worker/remote-server.ts`).
 * A file `my-color.css` of a themes folder carries the theme id "my-color".
 */

/** The theme the app uses when the settings store holds no theme or an unknown one. Every page of the app links its file as the boot theme. */
export const DEFAULT_THEME_ID = 'dark-gray';

/** The folder of the built-in themes, relative to the app root: the renderer build. */
export const BUILT_IN_THEMES_FOLDER = 'dist/renderer/themes';

/** The folder of the themes of the user, relative to the app root. A file named like a built-in replaces it. */
export const USER_THEMES_FOLDER = 'themes';

/**
 * Checks that a value can name a theme. A theme id is the name of one CSS file of a themes folder,
 * so no path separator rides in it.
 *
 * @param value The value to check. It can have any type.
 * @returns True when the value is a non-empty string without a slash or a backslash.
 */
export function isThemeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('/') && !value.includes('\\');
}
