/**
 * @fileoverview Parser for `git clean` preview/removal output (`Would remove` /
 * `Removing` lines) and git C-style quoted path unescaping.
 * @module services/git/parsers/clean
 */

import type { CleanResult } from '../types.js';

/**
 * Unescapes a git C-quoted path (wrapped in double quotes when containing
 * non-ASCII bytes, tabs, quotes, or backslashes). Decodes octal `\NNN` byte
 * sequences as UTF-8. Unquoted inputs are returned unchanged.
 */
export function unescapeGitCQuotedPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) {
    return raw;
  }

  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  let i = 0;

  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next !== undefined && next >= '0' && next <= '7') {
        const oct = inner.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(Number.parseInt(oct, 8));
          i += 4;
          continue;
        }
      }

      switch (next) {
        case 'a':
          bytes.push(0x07);
          i += 2;
          continue;
        case 'b':
          bytes.push(0x08);
          i += 2;
          continue;
        case 'f':
          bytes.push(0x0c);
          i += 2;
          continue;
        case 'n':
          bytes.push(0x0a);
          i += 2;
          continue;
        case 'r':
          bytes.push(0x0d);
          i += 2;
          continue;
        case 't':
          bytes.push(0x09);
          i += 2;
          continue;
        case 'v':
          bytes.push(0x0b);
          i += 2;
          continue;
        case '"':
          bytes.push(0x22);
          i += 2;
          continue;
        case '\\':
          bytes.push(0x5c);
          i += 2;
          continue;
        default:
          break;
      }
    }

    const encoded = Buffer.from(ch ?? '', 'utf8');
    for (const byte of encoded) {
      bytes.push(byte);
    }
    i += 1;
  }

  return Buffer.from(bytes).toString('utf8');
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
