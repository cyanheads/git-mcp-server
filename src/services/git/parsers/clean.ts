/**
 * @fileoverview Parser for `git clean` preview/removal output (`Would remove` /
 * `Removing` lines) and git C-style quoted path unescaping.
 * @module services/git/parsers/clean
 */

import type { CleanResult } from '../types.js';

/** Byte values of git's named C escapes. */
const C_ESCAPE_BYTES: ReadonlyMap<string, number> = new Map([
  ['a', 0x07],
  ['b', 0x08],
  ['f', 0x0c],
  ['n', 0x0a],
  ['r', 0x0d],
  ['t', 0x09],
  ['v', 0x0b],
  ['"', 0x22],
  ['\\', 0x5c],
]);

/**
 * Unescapes a git C-quoted path (wrapped in double quotes when it holds control
 * characters, quotes, backslashes, or, under `core.quotePath`, non-ASCII
 * bytes). Octal `\NNN` escapes are bytes, decoded together as UTF-8 with the
 * text around them. Unquoted inputs are returned unchanged.
 */
export function unescapeGitCQuotedPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) {
    return raw;
  }
  // Splitting on a pattern with one capture group alternates literal text
  // (even indexes) with escape bodies (odd indexes).
  const parts = raw.slice(1, -1).split(/\\([0-7]{3}|[abfnrtv"\\])/);
  const chunks = parts.map((part, i) =>
    i % 2 === 0
      ? Buffer.from(part, 'utf8')
      : Buffer.of(C_ESCAPE_BYTES.get(part) ?? Number.parseInt(part, 8)),
  );
  return Buffer.concat(chunks).toString('utf8');
}

const WOULD_REMOVE_PREFIX = 'Would remove ';
const REMOVING_PREFIX = 'Removing ';

/**
 * Parses `git clean -n` (`Would remove <path>`) or `git clean -f`
 * (`Removing <path>`) output under `LC_ALL=C`. Paths ending with `/` are
 * classified as directories (with the trailing `/` removed).
 */
export function parseCleanOutput(stdout: string, preview: boolean): CleanResult {
  const files: string[] = [];
  const directories: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length === 0) continue;

    let rawPath: string | undefined;
    if (rawLine.startsWith(WOULD_REMOVE_PREFIX)) {
      rawPath = rawLine.slice(WOULD_REMOVE_PREFIX.length);
    } else if (rawLine.startsWith(REMOVING_PREFIX)) {
      rawPath = rawLine.slice(REMOVING_PREFIX.length);
    } else {
      continue;
    }

    const unquoted = unescapeGitCQuotedPath(rawPath);
    if (unquoted.endsWith('/')) {
      directories.push(unquoted.slice(0, -1));
    } else if (unquoted.length > 0) {
      files.push(unquoted);
    }
  }

  return { preview, files, directories };
}
