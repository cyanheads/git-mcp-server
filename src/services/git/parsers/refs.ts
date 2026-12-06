/**
 * @fileoverview Pure parsers for `for-each-ref` (branches, tags, recovery refs),
 * `config -z --get-regexp '^remote\.'`, NUL-delimited `stash list`,
 * `worktree list --porcelain` (both `-z` and newline fallback), and `reflog`.
 * @module services/git/parsers/refs
 */

import path from 'node:path';
import type {
  BranchRef,
  RecoveryKind,
  RecoveryRef,
  ReflogEntry,
  RemoteRef,
  StashRef,
  TagRef,
  WorktreeRef,
} from '../types.js';

/** Canonical prefix for server-owned pinned recovery references. */
export const RECOVERY_REF_PREFIX = 'refs/git-mcp-server/recovery/';

/** ASCII Record Separator (0x1E) terminating `for-each-ref`, `stash`, and `reflog` records. */
const RECORD_SEP = String.fromCharCode(0x1e);

/**
 * `for-each-ref` format string for branches.
 * Fields separated by `%00`, records terminated by `%1e` (ASCII RS, safe even
 * when adjacent optional fields are empty).
 */
export const BRANCH_FOR_EACH_REF_FORMAT =
  '%(refname)%00%(refname:short)%00%(HEAD)%00%(objectname)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:iso-strict)%00%(contents:subject)%1e';

/**
 * `for-each-ref` format string for tags.
 * Safe with multi-line tag annotation bodies and empty lightweight-tag fields
 * because `%1e` (ASCII RS) terminates each record.
 */
export const TAG_FOR_EACH_REF_FORMAT =
  '%(refname:short)%00%(objecttype)%00%(objectname)%00%(*objectname)%00%(*objecttype)%00%(taggername)%00%(creatordate:iso-strict)%00%(contents:subject)%00%(contents:body)%1e';

/** `for-each-ref` format string for recovery references. */
export const RECOVERY_FOR_EACH_REF_FORMAT = '%(refname)%00%(objectname)%00%(contents:subject)%1e';

/** `git stash list` NUL-delimited format string terminated by ASCII RS (`%x1e`). */
export const STASH_LIST_FORMAT = '%gd%x00%H%x00%gs%x00%aI%x1e';

/** `git reflog` NUL-delimited format string terminated by ASCII RS (`%x1e`). */
export const REFLOG_FORMAT = '%gd%x00%H%x00%h%x00%gs%x00%gD%x00%cI%x1e';

/** Splits ASCII-RS-terminated (`%1e` / `%x1e`) output into per-record NUL-split field arrays. */
function splitRecordSepRecords(stdout: string): string[][] {
  if (stdout.length === 0) return [];
  const rawRecords = stdout.split(RECORD_SEP);
  const records: string[][] = [];

  for (const raw of rawRecords) {
    // `for-each-ref` / `git log` appends `\n` after each formatted record.
    const trimmed = raw.startsWith('\n')
      ? raw.slice(1)
      : raw.startsWith('\r\n')
        ? raw.slice(2)
        : raw;
    if (trimmed.length === 0) continue;
    records.push(trimmed.split('\0'));
  }

  return records;
}

/** Parses `%(upstream:track)` such as `[ahead 2, behind 1]` or `[gone]`. */
function parseUpstreamTrack(track: string): {
  ahead?: number;
  behind?: number;
  upstreamGone?: boolean;
} {
  const trimmed = track.trim();
  if (trimmed.length === 0) return {};

  if (trimmed === '[gone]') {
    return { upstreamGone: true };
  }

  const aheadMatch = /ahead\s+(\d+)/.exec(trimmed);
  const behindMatch = /behind\s+(\d+)/.exec(trimmed);
  const ahead = aheadMatch?.[1] !== undefined ? Number.parseInt(aheadMatch[1], 10) : undefined;
  const behind = behindMatch?.[1] !== undefined ? Number.parseInt(behindMatch[1], 10) : undefined;

  return {
    ...(ahead !== undefined ? { ahead } : {}),
    ...(behind !== undefined ? { behind } : {}),
  };
}

/** Parses `for-each-ref` output formatted with `BRANCH_FOR_EACH_REF_FORMAT`. */
export function parseBranchesForEachRef(stdout: string): BranchRef[] {
  const branches: BranchRef[] = [];

  for (const fields of splitRecordSepRecords(stdout)) {
    const fullRef = fields[0] ?? '';
    const shortName = fields[1] ?? '';
    const headMarker = (fields[2] ?? '').trim();
    const head = fields[3] ?? '';
    const upstreamRaw = (fields[4] ?? '').trim();
    const trackRaw = fields[5] ?? '';
    const date = (fields[6] ?? '').trim();
    const subject = fields[7] ?? '';

    if (shortName.length === 0 || head.length === 0) continue;
    // Skip symbolic remote HEAD pointers like `refs/remotes/origin/HEAD`.
    if (fullRef.startsWith('refs/remotes/') && fullRef.endsWith('/HEAD')) continue;

    let remote: string | undefined;
    if (fullRef.startsWith('refs/remotes/')) {
      const rest = fullRef.slice('refs/remotes/'.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 0) {
        remote = rest.slice(0, slashIdx);
      }
    }

    const track = parseUpstreamTrack(trackRaw);

    branches.push({
      name: shortName,
      current: headMarker === '*',
      ...(remote !== undefined ? { remote } : {}),
      head,
      ...(upstreamRaw.length > 0 ? { upstream: upstreamRaw } : {}),
      ...(track.ahead !== undefined ? { ahead: track.ahead } : {}),
      ...(track.behind !== undefined ? { behind: track.behind } : {}),
      ...(track.upstreamGone ? { upstreamGone: true } : {}),
      date,
      subject,
    });
  }

  return branches;
}

/** Parses `for-each-ref` output formatted with `TAG_FOR_EACH_REF_FORMAT`. */
export function parseTagsForEachRef(stdout: string): TagRef[] {
  const tags: TagRef[] = [];

  for (const fields of splitRecordSepRecords(stdout)) {
    const name = fields[0] ?? '';
    const objectType = (fields[1] ?? '').trim();
    const objectName = (fields[2] ?? '').trim();
    const peeledName = (fields[3] ?? '').trim();
    const peeledType = (fields[4] ?? '').trim();
    const tagger = (fields[5] ?? '').trim();
    const date = (fields[6] ?? '').trim();
    const subject = (fields[7] ?? '').trim();
    const body = (fields[8] ?? '').trim();

    if (name.length === 0 || objectName.length === 0) continue;

    const annotated = objectType === 'tag';
    const target = annotated && peeledName.length > 0 ? peeledName : objectName;
    const targetType = annotated && peeledType.length > 0 ? peeledType : objectType || 'commit';

    tags.push({
      name,
      target,
      targetType,
      annotated,
      ...(annotated && tagger.length > 0 ? { tagger } : {}),
      ...(date.length > 0 ? { date } : {}),
      ...(subject.length > 0 ? { subject } : {}),
      ...(body.length > 0 ? { body } : {}),
    });
  }

  return tags;
}

/**
 * Parses `git config -z --get-regexp '^remote\.'` output into `RemoteRef[]`
 * with credentials redacted through the supplied `redactUrl` callback.
 */
export function parseRemotesConfigZ(
  stdout: string,
  redactUrl: (url: string) => string = (u) => u,
): RemoteRef[] {
  if (stdout.length === 0) return [];

  const remoteMap = new Map<string, { fetchUrl?: string; pushUrl?: string }>();
  const entries = stdout.split('\0');

  for (const entry of entries) {
    if (entry.length === 0) continue;
    const nlIdx = entry.indexOf('\n');
    if (nlIdx === -1) continue;

    const key = entry.slice(0, nlIdx);
    const value = entry.slice(nlIdx + 1);
    if (!key.startsWith('remote.')) continue;

    const rest = key.slice('remote.'.length);
    const lastDot = rest.lastIndexOf('.');
    if (lastDot <= 0) continue;

    const remoteName = rest.slice(0, lastDot);
    const prop = rest.slice(lastDot + 1).toLowerCase();
    if (prop !== 'url' && prop !== 'pushurl') continue;

    const existing = remoteMap.get(remoteName) ?? {};
    if (prop === 'url' && existing.fetchUrl === undefined) {
      existing.fetchUrl = redactUrl(value);
    } else if (prop === 'pushurl' && existing.pushUrl === undefined) {
      existing.pushUrl = redactUrl(value);
    }
    remoteMap.set(remoteName, existing);
  }

  const remotes: RemoteRef[] = [];
  for (const [name, urls] of remoteMap.entries()) {
    const fetchUrl = urls.fetchUrl ?? '';
    const pushUrl = urls.pushUrl ?? fetchUrl;
    if (fetchUrl.length === 0 && pushUrl.length === 0) continue;
    remotes.push({ name, fetchUrl, pushUrl });
  }

  return remotes;
}

/** Parses `git stash list` output formatted with `STASH_LIST_FORMAT`. */
export function parseStashList(stdout: string): StashRef[] {
  const stashes: StashRef[] = [];

  for (const fields of splitRecordSepRecords(stdout)) {
    const selector = (fields[0] ?? '').trim();
    const hash = (fields[1] ?? '').trim();
    const rawSubject = fields[2] ?? '';
    const date = (fields[3] ?? '').trim();

    if (selector.length === 0 || hash.length === 0) continue;

    let branch = '';
    let message = rawSubject;
    const prefixMatch = /^(?:WIP on|On)\s+([^:]+):\s*(.*)$/.exec(rawSubject);
    if (prefixMatch?.[1] !== undefined) {
      branch = prefixMatch[1];
      message = prefixMatch[2] ?? '';
    }

    stashes.push({
      selector,
      hash,
      branch,
      message,
      date,
    });
  }

  return stashes;
}

/** Parses `git reflog` output formatted with `REFLOG_FORMAT`. */
export function parseReflogOutput(stdout: string): ReflogEntry[] {
  const entries: ReflogEntry[] = [];

  for (const fields of splitRecordSepRecords(stdout)) {
    const selector = (fields[0] ?? '').trim();
    const hash = (fields[1] ?? '').trim();
    const shortHash = (fields[2] ?? '').trim() || hash.slice(0, 7);
    const rawSubject = fields[3] ?? '';
    const date = (fields[5] ?? '').trim();

    if (selector.length === 0 || hash.length === 0) continue;

    const colonIdx = rawSubject.indexOf(':');
    const action = colonIdx === -1 ? rawSubject.trim() : rawSubject.slice(0, colonIdx).trim();
    const message = colonIdx === -1 ? '' : rawSubject.slice(colonIdx + 1).trim();

    entries.push({
      selector,
      hash,
      shortHash,
      action,
      message,
      date,
    });
  }

  return entries;
}

/**
 * Parses `git worktree list --porcelain` output in either `-z` NUL-delimited
 * mode (git ≥ 2.36) or newline-delimited fallback mode (git < 2.36).
 */
export function parseWorktreeListPorcelain(
  stdout: string,
  currentRoot: string,
  nullSeparated: boolean,
): WorktreeRef[] {
  if (stdout.length === 0) return [];

  const normalizedCurrent = path.resolve(currentRoot);
  const tokens = nullSeparated ? stdout.split('\0') : stdout.split(/\r?\n/);

  const worktrees: WorktreeRef[] = [];
  let current: {
    bare: boolean;
    branch?: string;
    detached: boolean;
    head: string;
    locked: boolean;
    lockReason?: string;
    path: string;
    prunable: boolean;
  } | null = null;

  const flush = (): void => {
    if (!current || current.path.length === 0) return;
    const isCurrent = path.resolve(current.path) === normalizedCurrent;
    worktrees.push({
      path: current.path,
      head: current.head,
      ...(current.branch !== undefined ? { branch: current.branch } : {}),
      detached: current.detached,
      bare: current.bare,
      locked: current.locked,
      ...(current.lockReason !== undefined ? { lockReason: current.lockReason } : {}),
      prunable: current.prunable,
      current: isCurrent,
    });
    current = null;
  };

  for (const token of tokens) {
    if (token.length === 0) {
      flush();
      continue;
    }

    if (token.startsWith('worktree ')) {
      flush();
      current = {
        path: token.slice('worktree '.length),
        head: '',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
      continue;
    }

    if (!current) continue;

    if (token.startsWith('HEAD ')) {
      current.head = token.slice('HEAD '.length).trim();
    } else if (token.startsWith('branch ')) {
      const rawBranch = token.slice('branch '.length).trim();
      current.branch = rawBranch.startsWith('refs/heads/')
        ? rawBranch.slice('refs/heads/'.length)
        : rawBranch;
    } else if (token === 'detached') {
      current.detached = true;
    } else if (token === 'bare') {
      current.bare = true;
    } else if (token === 'locked') {
      current.locked = true;
    } else if (token.startsWith('locked ')) {
      current.locked = true;
      const reason = token.slice('locked '.length).trim();
      if (reason.length > 0) current.lockReason = reason;
    } else if (token === 'prunable' || token.startsWith('prunable ')) {
      current.prunable = true;
    }
  }

  flush();
  return worktrees;
}

const RECOVERY_REF_NAME_RE =
  /^refs\/git-mcp-server\/recovery\/(\d+)-([a-z0-9_]+)-(files|tip|stash|tag)-([0-9a-f]+)$/;

/** Parsed metadata encoded in a recovery ref name. */
export interface ParsedRecoveryRefName {
  epochMs: number;
  kind: RecoveryKind;
  shortHash: string;
  tool: string;
}

/**
 * Parses `refs/git-mcp-server/recovery/<epoch-ms>-<tool>-<kind>-<shortHash>`
 * into its structured fields, or `null` if the ref name does not match.
 */
export function parseRecoveryRefName(refName: string): ParsedRecoveryRefName | null {
  const match = RECOVERY_REF_NAME_RE.exec(refName);
  if (!match?.[1] || !match[2] || !match[3] || !match[4]) {
    return null;
  }

  const epochMs = Number.parseInt(match[1], 10);
  if (!Number.isFinite(epochMs)) return null;

  return {
    epochMs,
    tool: match[2],
    kind: match[3] as RecoveryKind,
    shortHash: match[4],
  };
}

/**
 * Parses `for-each-ref` output formatted with `RECOVERY_FOR_EACH_REF_FORMAT`,
 * returning entries sorted newest first by embedded epoch timestamp.
 */
export function parseRecoveryRefs(stdout: string, filterTool?: string): RecoveryRef[] {
  const parsed: Array<{ epochMs: number; entry: RecoveryRef }> = [];

  for (const fields of splitRecordSepRecords(stdout)) {
    const ref = (fields[0] ?? '').trim();
    const hash = (fields[1] ?? '').trim();
    const subject = (fields[2] ?? '').trim();

    if (ref.length === 0 || hash.length === 0) continue;
    const meta = parseRecoveryRefName(ref);
    if (!meta) continue;
    if (filterTool !== undefined && meta.tool !== filterTool) continue;

    parsed.push({
      epochMs: meta.epochMs,
      entry: {
        ref,
        hash,
        date: new Date(meta.epochMs).toISOString(),
        tool: meta.tool,
        kind: meta.kind,
        subject,
      },
    });
  }

  parsed.sort((a, b) => b.epochMs - a.epochMs);
  return parsed.map((item) => item.entry);
}
