/**
 * @fileoverview Pure parser for `git blame --porcelain`. Carries commit
 * metadata forward across repeated occurrences of the same commit hash, where
 * git omits header lines after the first line attributed to that commit.
 * @module services/git/parsers/blame
 */

import type { BlameCommit, BlameLine, BlameResult } from '../types.js';

const BLAME_HEADER_RE = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/;

/** Formats a Unix timestamp (seconds) and git timezone offset (`+HHMM`/`-HHMM`) to ISO 8601. */
export function formatUnixTimestampWithTz(epochSeconds: number, tz: string): string {
  const tzMatch = /^([+-])(\d{2})(\d{2})$/.exec(tz.trim());
  if (!tzMatch) {
    return new Date(epochSeconds * 1000).toISOString();
  }

  const [, sign = '+', hours = '00', minutes = '00'] = tzMatch;
  const offsetSeconds = (sign === '-' ? -1 : 1) * (Number(hours) * 3600 + Number(minutes) * 60);
  // The wall-clock time in that zone is the UTC time shifted by its offset.
  const local = new Date((epochSeconds + offsetSeconds) * 1000).toISOString().slice(0, 19);
  return `${local}${sign}${hours}:${minutes}`;
}

interface MutableCommitMeta {
  author: string;
  authorEmail: string;
  authorTime: number;
  authorTz: string;
  hash: string;
  summary: string;
}

/**
 * Parses `git blame --porcelain` stdout into deduplicated commit metadata and
 * per-line attribution records.
 */
export function parseBlamePorcelain(stdout: string): BlameResult {
  // Header lines end in `\n`; a content line keeps the file's own bytes, a CRLF file's `\r` included.
  const rawLines = stdout.split('\n');
  const commitMap = new Map<string, MutableCommitMeta>();
  const lines: BlameLine[] = [];

  let activeHash: string | undefined;
  let activeFinalLine = 0;

  for (const rawLine of rawLines) {
    if (activeHash === undefined) {
      if (rawLine.length === 0) continue;
      const match = BLAME_HEADER_RE.exec(rawLine);
      if (!match?.[1] || !match[3]) continue;

      activeHash = match[1];
      activeFinalLine = Number.parseInt(match[3], 10);
      if (!commitMap.has(activeHash)) {
        commitMap.set(activeHash, {
          hash: activeHash,
          author: '',
          authorEmail: '',
          authorTime: 0,
          authorTz: '+0000',
          summary: '',
        });
      }
      continue;
    }

    if (rawLine.startsWith('\t')) {
      lines.push({
        line: activeFinalLine,
        hash: activeHash,
        content: rawLine.slice(1),
      });
      activeHash = undefined;
      continue;
    }

    const meta = commitMap.get(activeHash);
    if (!meta) continue;

    if (rawLine.startsWith('author ')) {
      meta.author = rawLine.slice('author '.length);
    } else if (rawLine.startsWith('author-mail ')) {
      const mail = rawLine.slice('author-mail '.length).trim();
      meta.authorEmail = mail.startsWith('<') && mail.endsWith('>') ? mail.slice(1, -1) : mail;
    } else if (rawLine.startsWith('author-time ')) {
      meta.authorTime = Number.parseInt(rawLine.slice('author-time '.length), 10) || 0;
    } else if (rawLine.startsWith('author-tz ')) {
      meta.authorTz = rawLine.slice('author-tz '.length).trim();
    } else if (rawLine.startsWith('summary ')) {
      meta.summary = rawLine.slice('summary '.length);
    }
  }

  const commits: BlameCommit[] = [];
  for (const meta of commitMap.values()) {
    commits.push({
      hash: meta.hash,
      shortHash: meta.hash.slice(0, 7),
      author: meta.author,
      authorEmail: meta.authorEmail,
      date: formatUnixTimestampWithTz(meta.authorTime, meta.authorTz),
      summary: meta.summary,
    });
  }

  const firstLine = lines[0]?.line ?? 0;
  const lastLine = lines.at(-1)?.line ?? 0;

  return {
    commits,
    lines,
    range: {
      start: firstLine,
      end: lastLine,
    },
  };
}
