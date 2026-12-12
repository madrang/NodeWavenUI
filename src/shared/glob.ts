/**
 * The glob matching of the read tool: the pattern of a folder listing. `*` matches inside one
 * name, `**` matches across folders, `?` matches one character, and a pattern without a separator
 * matches the file name at any depth. Every other character matches itself.
 */

/**
 * Reads one glob as the regular expression that matches a whole path against it.
 *
 * @param pattern The glob.
 * @returns The expression, anchored at both ends.
 */
export function globToRegExp(pattern: string): RegExp {
  const parts: string[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (char === '?') {
      parts.push('[^/]');
    } else if (char !== '*') {
      parts.push(char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    } else if (pattern.charAt(index + 1) !== '*') {
      parts.push('[^/]*');
    } else if (pattern.charAt(index + 2) === '/') {
      // `**` crosses folders, and a separator beside it belongs to the group: `a/**/b` matches `a/b`.
      index += 2;
      parts.push('(?:[^/]*/)*');
    } else {
      index += 1;
      parts.push('.*');
    }
  }
  return new RegExp(`^${parts.join('')}$`);
}

/**
 * True when one path matches one glob. A pattern without a separator matches the file name of the
 * path at any depth, and a pattern with a separator matches the whole path.
 *
 * @param path The path, relative to the listed folder, with `/` between its names.
 * @param pattern The glob.
 */
export function matchesGlob(path: string, pattern: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return globToRegExp(pattern).test(pattern.includes('/') ? path : name);
}
