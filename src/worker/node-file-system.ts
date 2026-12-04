/**
 * Shared filesystem access for the worker core, over node:fs. The helpers mirror the renderer
 * fs module (`src/renderer/file-system.ts`): the read helpers answer with null on every failure,
 * and the caller decides what the failure means. The mutations throw, so a failed write surfaces.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Joins a directory path and a file name into one path.
 * A trailing slash of the directory drops, so the joined path carries exactly one separator.
 *
 * @param directory The absolute directory path.
 * @param file The file or folder name.
 * @returns The joined path.
 */
export function joinPath(directory: string, file: string): string {
  return `${directory.replace(/[\\/]+$/, '')}/${file}`;
}

/**
 * Lists the file and folder names of one directory.
 *
 * @param directory The absolute directory path.
 * @returns The names, or null when the directory cannot be read.
 */
export async function listDirectoryNames(directory: string): Promise<readonly string[] | null> {
  try {
    return await readdir(directory);
  } catch {
    return null;
  }
}

/**
 * Reads one text file.
 *
 * @param path The absolute file path.
 * @returns The file text, or null when the file cannot be read.
 */
export async function readTextFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Reads one file as bytes.
 *
 * @param path The absolute file path.
 * @returns The bytes, or null when the file cannot be read.
 */
export async function readDataFile(path: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(path));
  } catch {
    return null;
  }
}

/**
 * Decodes the bytes of one file as UTF-8 text. Each byte sequence must be valid UTF-8, so a file
 * in another encoding never reads as text with replacement characters. A byte order mark stays
 * in the text, the way `readFile` keeps it.
 *
 * @param data The bytes of the file.
 * @returns The text, or null when the bytes are outside UTF-8.
 */
export function decodeTextFile(data: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return null;
  }
}

/**
 * Reads the SHA-256 digest of the bytes of a file, as lowercase hex. A client that reads a file
 * carries the digest back with its write, so the write refuses a file that changed since the read.
 *
 * @param data The bytes of the file.
 * @returns The digest.
 */
export function fileDigest(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Writes one text file, replacing what it held.
 *
 * @param path The absolute file path.
 * @param text The text to write.
 * @throws Error when the file cannot be written.
 */
export async function writeTextFile(path: string, text: string): Promise<void> {
  await writeFile(path, text, 'utf-8');
}

/**
 * Writes one file from bytes, replacing what it held.
 *
 * @param path The absolute file path.
 * @param data The bytes to write.
 * @throws Error when the file cannot be written.
 */
export async function writeDataFile(path: string, data: Uint8Array): Promise<void> {
  await writeFile(path, data);
}

/**
 * Creates one directory, with every missing parent.
 *
 * @param path The absolute directory path.
 * @throws Error when the directory cannot be created.
 */
export async function makeDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

/**
 * Removes one file or directory tree, also when partly absent.
 *
 * @param path The absolute path.
 * @throws Error when the path cannot be removed.
 */
export async function removePath(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

/**
 * Renames or moves one file or directory.
 *
 * @param from The absolute source path.
 * @param to The absolute target path.
 * @throws Error when the move fails.
 */
export async function renamePath(from: string, to: string): Promise<void> {
  await rename(from, to);
}

/**
 * Reads the real path of one target: a symlink takes the spelling of its target, so a path the
 * permission rules match is the path the fs reads. A target that sits absent keeps its missing
 * tail under the real path of its nearest existing ancestor. A real path that fails to read for
 * another reason answers the target as given.
 *
 * @param path The absolute path.
 * @returns The real path.
 */
export async function realPath(path: string): Promise<string> {
  let current = path;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length === 0 ? real : resolve(real, ...tail);
    } catch (error) {
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
      const parent = dirname(current);
      // Only a missing tail walks up. Any other failure, and the root, answer the path as given.
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === current) {
        return path;
      }
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Reads one path.
 *
 * @param path The absolute path.
 * @returns The stat with its directory flag and its size in bytes, or null when nothing sits there.
 */
export async function statPath(path: string): Promise<{ directory: boolean; size: number } | null> {
  try {
    const info = await stat(path);
    return { directory: info.isDirectory(), size: info.size };
  } catch {
    return null;
  }
}

/**
 * Reads the nearest ancestor of one folder that holds an entry, with the folder itself first: the
 * root of a git repository, which a subfolder of the repository does not repeat.
 *
 * @param path The absolute path of the folder to start from.
 * @param name The name of the entry.
 * @returns The absolute path of the nearest ancestor that holds the entry, or null when none does.
 */
export async function nearestAncestorWith(path: string, name: string): Promise<string | null> {
  let current = resolve(path);
  for (;;) {
    if (await statPath(join(current, name))) {
      return current;
    }
    const parent = dirname(current);
    // The root is its own parent, so the walk ends there.
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}
