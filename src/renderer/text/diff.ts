/**
 * The diff model of the text stack: it reads one unified diff into the lines a view renders,
 * through the jsdiff parser. The DOM renderer of the stack builds on the model (`render.ts`), and
 * the specs cover the model alone.
 */

import { parsePatch } from '../libs/diff/index.js';

/** The kind of one line of a rendered diff. */
export type DiffLineKind = 'file' | 'hunk' | 'add' | 'remove' | 'context' | 'note';

/** One line of a rendered diff: its kind, its marker, and its text without the marker. */
export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly marker: string;
  readonly text: string;
}

/** The change one patch carries and the paths it names. */
export interface DiffChange {
  readonly path: string;
  /** The change of the patch. A missing value is an edit of the content. */
  readonly change?: string;
  /** The destination of a move, or the source of a copy. */
  readonly target?: string | null;
}

/**
 * Names the paths of one patch the way a review reads them. An edit names its file alone. Each
 * other change names what it does, so a patch that changes no line still says its meaning.
 *
 * @param patch The change of the patch and its paths.
 * @returns The line the review shows above the diff.
 */
export function describeChange(patch: DiffChange): string {
  if (patch.change === 'move' && patch.target) {
    return `Move ${patch.path} to ${patch.target}`;
  }
  if (patch.change === 'delete') {
    return `Delete ${patch.path}`;
  }
  if (patch.change === 'copy' && patch.target) {
    return `Copy ${patch.target} to ${patch.path}`;
  }
  if (patch.change === 'create') {
    return `Create ${patch.path} as an empty file`;
  }
  return patch.path;
}

/**
 * Reads one unified diff into its lines.
 *
 * @param patch The unified diff text.
 * @param path The path of the file the patch changes. It heads a section that names no file.
 * @returns The lines in file order: one file head, then each hunk head and its lines.
 */
export function readDiff(patch: string, path: string): DiffLine[] {
  const lines: DiffLine[] = [];
  for (const file of parsePatch(patch)) {
    const name = file.newFileName ?? file.oldFileName ?? path;
    // A move names two files in its header, so the head reads the one the file moves from. The
    // prefixes `a/` and `b/` of a git diff alone do not make two names: they head every edit.
    const from = file.oldFileName?.replace(/^a\//, '');
    const to = file.newFileName?.replace(/^b\//, '');
    lines.push({ kind: 'file', marker: '', text: from && from !== to ? `${file.oldFileName} → ${name}` : name });
    for (const hunk of file.hunks) {
      lines.push({
        kind: 'hunk',
        marker: '@@',
        text: ` -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      });
      for (const line of hunk.lines) {
        const marker = line.charAt(0);
        const text = line.slice(1);
        if (marker === '+') {
          lines.push({ kind: 'add', marker, text });
        } else if (marker === '-') {
          lines.push({ kind: 'remove', marker, text });
        } else if (marker === '\\') {
          lines.push({ kind: 'note', marker, text });
        } else {
          lines.push({ kind: 'context', marker: ' ', text });
        }
      }
    }
  }
  return lines;
}
