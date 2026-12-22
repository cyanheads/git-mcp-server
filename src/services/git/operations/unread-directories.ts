/**
 * @fileoverview The notice for directories `git status` or `git diff` could not fully
 * read, shared by the status and diff-stats reads.
 * @module services/git/operations/unread-directories
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  listCauses,
  parseUnopenedDirectories,
  parseUnreadFiles,
} from '../parsers/unread-directories.js';

/** Whether something in the working tree at `root` stands at `file` and cannot be read. */
async function isUnreadable(root: string, file: string): Promise<boolean> {
  try {
    await fs.access(path.join(root, file), fs.constants.R_OK);
    return false;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/**
 * Says which directories under `root` a git listing or comparison could not fully read,
 * from its stderr, or `undefined` when it read them all. git leaves a tracked file it
 * cannot inspect out of the result, and `git diff <commit>` lists one as deleted.
 */
export async function describeUnreadDirectories(
  root: string,
  stderr: string,
): Promise<string | undefined> {
  const directories = new Map(
    parseUnopenedDirectories(stderr).map((entry) => [entry.path, entry] as const),
  );
  for (const file of parseUnreadFiles(stderr)) {
    const directory = `${path.posix.dirname(file.path)}/`;
    if (directories.has(directory) || !(await isUnreadable(root, file.path))) continue;
    directories.set(directory, { ...file, path: directory });
  }
  if (directories.size === 0) return undefined;
  return `git could not read everything under ${listCauses([...directories.values()])}, so changes there may be missing or shown as deletions.`;
}
