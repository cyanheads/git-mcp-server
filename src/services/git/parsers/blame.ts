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

  const sign = tzMatch[1] === '-' ? -1 : 1;
  const hours = Number.parseInt(tzMatch[2] ?? '0', 10);
  const minutes = Number.parseInt(tzMatch[3] ?? '0', 10);
  const offsetMinutes = sign * (hours * 60 + minutes);
  const shifted = new Date((epochSeconds + offsetMinutes * 60) * 1000);

  const yyyy = shifted.getUTCFullYear().toString().padStart(4, '0');
  const mm = (shifted.getUTCMonth() + 1).toString().padStart(2, '0');
  const dd = shifted.getUTCDate().toString().padStart(2, '0');
  const hh = shifted.getUTCHours().toString().padStart(2, '0');
  const min = shifted.getUTCMinutes().toString().padStart(2, '0');
  const ss = shifted.getUTCSeconds().toString().padStart(2, '0');
  const tzFormatted = `${tzMatch[1]}${tzMatch[2]}:${tzMatch[3]}`;

  return `${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}${tzFormatted}`;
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
  const rawLines = stdout.split(/\r?\n/);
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
