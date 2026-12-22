/**
 * @fileoverview Directories git could not read, from the stderr of a listing or
 * comparison that still exits 0: git skips what it cannot open and answers as
 * if nothing were there.
 * @module services/git/parsers/unread-directories
 */

/** A path git could not read, and the reason it gave. */
export interface UnreadPath {
  cause: string;
  path: string;
}

/** A directory whose untracked files git skips. */
const UNOPENED_DIRECTORY = /^warning: could not open directory '(.*)': (.+)$/gm;
/** A directory whose attributes git could not look up while comparing a file in it. */
const UNREAD_ATTRIBUTES = /^warning: unable to access '((?:.*\/)?\.gitattributes)': (.+)$/gm;
/** A tracked file git could not inspect, so took for unchanged: its bare path and the system's reason. */
const UNINSPECTED_FILE =
  /^(?!(?:warning|error|fatal|hint): )(.+): (Permission denied|Operation not permitted|Input\/output error)$/gm;

function matchPaths(stderr: string, pattern: RegExp): UnreadPath[] {
  return Array.from(stderr.matchAll(pattern), ([, unread = '', cause = '']) => ({
    path: unread,
    cause,
  }));
}

/** Joins `"path" (cause)` pairs. */
export function listCauses(entries: readonly UnreadPath[]): string {
  return entries.map((entry) => `${JSON.stringify(entry.path)} (${entry.cause})`).join(', ');
}

/** Directories git could not open while it looked for untracked files, each with a trailing slash. */
export function parseUnopenedDirectories(stderr: string): UnreadPath[] {
  return matchPaths(stderr, UNOPENED_DIRECTORY);
}

/**
 * Files git printed as unreadable while it still answered: tracked files it could not
 * inspect and `.gitattributes` files it could not open. A clean filter writes to the same
 * stream, and the user's global attributes file can carry that name too, so check each
 * path before claiming anything about it.
 */
export function parseUnreadFiles(stderr: string): UnreadPath[] {
  return [UNINSPECTED_FILE, UNREAD_ATTRIBUTES].flatMap((pattern) => matchPaths(stderr, pattern));
}
