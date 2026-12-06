/**
 * @fileoverview Pure parser for `git push --porcelain` ref update lines,
 * rejection classification, and `remote:` hook message extraction.
 * @module services/git/parsers/push
 */

import type { PushUpdate, PushUpdateResult } from '../types.js';

/** Typed rejection reason classified from a `!` porcelain push line. */
export type PushRejectionReason =
  | 'non_fast_forward'
  | 'lease_rejected'
  | 'remote_tag_exists'
  | 'remote_rejected';

/** Parsed result of a `git push --porcelain` invocation. */
export interface ParsedPushOutput {
  rejectionReason?: PushRejectionReason;
  remoteMessages: string[];
  updates: PushUpdate[];
}

function classifyFlag(flag: string): PushUpdateResult | undefined {
  switch (flag) {
    case ' ':
      return 'fast-forward';
    case '+':
      return 'forced';
    case '-':
      return 'deleted';
    case '*':
      return 'new';
    case '=':
      return 'up-to-date';
    case '!':
      return 'rejected';
    default:
      return undefined;
  }
}

/**
 * Classifies a `!` rejection summary from `git push --porcelain` into a
 * `git_push` error contract reason.
 */
export function classifyPushRejectionSummary(summary: string): PushRejectionReason {
  const lower = summary.toLowerCase();
  if (lower.includes('stale info')) {
    return 'lease_rejected';
  }
  if (lower.includes('already exists')) {
    return 'remote_tag_exists';
  }
  if (lower.includes('non-fast-forward') || lower.includes('fetch first')) {
    return 'non_fast_forward';
  }
  return 'remote_rejected';
}

/**
 * Extracts `from` and `to` hashes from a range summary like `abc1234..def5678`,
 * or a forced update's `abc1234...def5678 (forced update)`.
 */
function parseRangeSummary(summary: string): { from?: string; to?: string } {
  const match = /^([0-9a-f]{4,64})\.{2,3}([0-9a-f]{4,64})(?: \(.+\))?$/.exec(summary.trim());
  if (!match?.[1] || !match[2]) return {};
  return { from: match[1], to: match[2] };
}

/**
 * Parses `git push --porcelain` stdout and stderr. Extracts per-ref updates,
 * first typed rejection reason (if any), and redacted `remote:` server hook
 * messages.
 */
export function parsePushPorcelain(
  stdout: string,
  stderr: string,
  redactFn: (text: string) => string = (t) => t,
): ParsedPushOutput {
  const updates: PushUpdate[] = [];
  let rejectionReason: PushRejectionReason | undefined;

  for (const line of stdout.split(/\r?\n/)) {
    if (line.length === 0) continue;
    if (line.startsWith('To ') || line === 'Done') continue;

    const firstTab = line.indexOf('\t');
    if (firstTab !== 1) continue;

    const flag = line[0] ?? '';
    const result = classifyFlag(flag);
    if (!result) continue;

    const rest = line.slice(2);
    const secondTab = rest.indexOf('\t');
    if (secondTab === -1) continue;

    const refPair = rest.slice(0, secondTab);
    const summary = redactFn(rest.slice(secondTab + 1).trim());

    const colonIdx = refPair.indexOf(':');
    const rawLocal = colonIdx === -1 ? refPair : refPair.slice(0, colonIdx);
    const rawRemote = colonIdx === -1 ? refPair : refPair.slice(colonIdx + 1);

    const localRef = rawLocal.length > 0 ? rawLocal : undefined;
    const remoteRef = rawRemote.length > 0 ? rawRemote : rawLocal;
    const range = parseRangeSummary(summary);

    if (result === 'rejected' && rejectionReason === undefined) {
      rejectionReason = classifyPushRejectionSummary(summary);
    }

    updates.push({
      ...(localRef !== undefined ? { localRef } : {}),
      remoteRef,
      result,
      ...(range.from !== undefined ? { from: range.from } : {}),
      ...(range.to !== undefined ? { to: range.to } : {}),
      ...(result === 'rejected' && summary.length > 0 ? { reason: summary } : {}),
    });
  }

  const remoteMessages: string[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith('remote:')) continue;
    const msg = redactFn(line.slice('remote:'.length).trim());
    if (msg.length > 0) {
      remoteMessages.push(msg);
    }
  }

  return {
    updates,
    remoteMessages,
    ...(rejectionReason !== undefined ? { rejectionReason } : {}),
  };
}
