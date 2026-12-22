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

/**
 * Builds a format string that ends every field with NUL (`%00` in
 * `for-each-ref`, `%x00` in `log`-family formats). Records are read back by
 * field count rather than by a separator byte, so a commit subject, tag body,
 * or reflog message, which can hold any byte but NUL, can never split one.
 */
function nulFieldFormat(atoms: readonly string[], nul: '%00' | '%x00'): string {
  return atoms.map((atom) => `${atom}${nul}`).join('');
}

/**
 * Splits output of a `nulFieldFormat` format into records of `fieldCount`
 * fields. git ends each record with a newline, which lands at the start of the
 * next record's first field.
 */
function splitNulRecords(stdout: string, fieldCount: number): string[][] {
  const tokens = stdout.split('\0');
  const records: string[][] = [];
  for (let i = 0; i + fieldCount <= tokens.length; i += fieldCount) {
    const [first = '', ...rest] = tokens.slice(i, i + fieldCount);
    records.push([first.replace(/^\n/, ''), ...rest]);
  }
  return records;
}

/**
 * A listed branch or tag whose `name` another ref also uses carries `revision`,
 * git's own unambiguous form (`heads/dup`, `tags/dup`): a branch or tag name
 * input takes `name`, while git may read the bare name as the other ref where it
 * expects a revision.
 */
interface SharedRefName {
  revision?: string;
}

/** Branch parsed from `for-each-ref`. */
export type ListedBranch = BranchRef & SharedRefName;

/** Tag parsed from `for-each-ref`. */
export type ListedTag = TagRef & SharedRefName;

/**
 * Names a ref from its full name and `%(refname:short)`. `:short` lengthens a
 * name other refs share (`heads/dup`), so branches and tags take the name past
 * their namespace. A remote-tracking name is only ever read as a revision and
 * keeps the lengthened form.
 */
function refNaming(fullRef: string, shortName: string): { name: string } & SharedRefName {
  const name = /^refs\/(?:heads|tags)\/(.+)$/.exec(fullRef)?.[1] ?? shortName;
  return { name, ...(name !== shortName ? { revision: shortName } : {}) };
}

const BRANCH_FIELDS = [
  '%(refname)',
  '%(refname:short)',
  '%(HEAD)',
  '%(objectname)',
  '%(upstream:short)',
  '%(upstream:track)',
  '%(committerdate:iso-strict)',
  '%(contents:subject)',
];

/** `for-each-ref` format string for branches, parsed by `parseBranchesForEachRef`. */
export const BRANCH_FOR_EACH_REF_FORMAT = nulFieldFormat(BRANCH_FIELDS, '%00');

const TAG_FIELDS = [
  '%(refname)',
  '%(refname:short)',
  '%(objecttype)',
  '%(objectname)',
  '%(*objectname)',
  '%(*objecttype)',
  '%(taggername)',
  '%(creatordate:iso-strict)',
  '%(contents:subject)',
  '%(contents:body)',
];

/** `for-each-ref` format string for tags, parsed by `parseTagsForEachRef`. */
export const TAG_FOR_EACH_REF_FORMAT = nulFieldFormat(TAG_FIELDS, '%00');

const RECOVERY_FIELDS = ['%(refname)', '%(objectname)', '%(contents:subject)'];

/** `for-each-ref` format string for recovery references, parsed by `parseRecoveryRefs`. */
export const RECOVERY_FOR_EACH_REF_FORMAT = nulFieldFormat(RECOVERY_FIELDS, '%00');

const STASH_FIELDS = ['%gd', '%H', '%gs', '%aI'];

/** `git stash list` format string, parsed by `parseStashList`. */
export const STASH_LIST_FORMAT = nulFieldFormat(STASH_FIELDS, '%x00');

/**
 * Under `--date=iso-strict`, `%gd` renders as `<ref>@{<entry time>}`: when the
 * ref moved. git has no other placeholder for that time; `%cI` is the date of
 * the commit the ref moved to.
 */
const REFLOG_FIELDS = ['%gd', '%H', '%h', '%gs'];

/** `git reflog` format string, parsed by `parseReflogOutput`; run it with `--date=iso-strict`. */
export const REFLOG_FORMAT = nulFieldFormat(REFLOG_FIELDS, '%x00');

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

const REMOTE_TRACKING_PREFIX = 'refs/remotes/';

/** A configured remote and where one of its fetch refspecs writes, with at most one `*`. */
interface FetchDestination {
  pattern: string;
  remote: string;
}

/** Reads every fetch destination out of `config -z --get-regexp` entries. */
function parseFetchDestinationsZ(rawConfig: string): FetchDestination[] {
  return rawConfig.split('\0').flatMap((entry) => {
    // A negative refspec (`^refs/heads/x`) has no destination.
    const [, remote, pattern] = /^remote\.([^\n]+)\.fetch\n[^^:][^:]*:(.+)$/.exec(entry) ?? [];
    return remote !== undefined && pattern !== undefined ? [{ remote, pattern }] : [];
  });
}

/** Whether a fetch refspec with this destination writes `fullRef`. */
function writesRef(pattern: string, fullRef: string): boolean {
  const star = pattern.indexOf('*');
  if (star === -1) return pattern === fullRef;
  const suffix = pattern.slice(star + 1);
  return (
    fullRef.length > pattern.length - 1 &&
    fullRef.startsWith(pattern.slice(0, star)) &&
    fullRef.endsWith(suffix)
  );
}

/**
 * The remote a remote-tracking ref belongs to. A remote's name can hold a slash
 * and its refspec can write anywhere, so the remotes that fetch the ref decide,
 * the one the ref is named after first. A ref no remote fetches any more takes
 * the remote it is named after, or else the first part of its name.
 */
function remoteOfTrackingRef(
  fullRef: string,
  destinations: readonly FetchDestination[],
): string | undefined {
  const rest = fullRef.slice(REMOTE_TRACKING_PREFIX.length);
  const fetching = destinations.filter(({ pattern }) => writesRef(pattern, fullRef));
  const namesake = (fetching.length > 0 ? fetching : destinations)
    .map(({ remote }) => remote)
    .filter((remote) => rest.startsWith(`${remote}/`))
    .sort((a, b) => b.length - a.length)[0];
  const slashIdx = rest.indexOf('/');
  return namesake ?? fetching[0]?.remote ?? (slashIdx > 0 ? rest.slice(0, slashIdx) : undefined);
}

/**
 * Parses `for-each-ref` output formatted with `BRANCH_FOR_EACH_REF_FORMAT`.
 * `rawRemoteConfig`, the NUL-delimited `remote.*` entries, names the remote of
 * each remote-tracking branch; a listing of local branches needs none.
 */
export function parseBranchesForEachRef(stdout: string, rawRemoteConfig = ''): ListedBranch[] {
  const branches: ListedBranch[] = [];
  const destinations = parseFetchDestinationsZ(rawRemoteConfig);

  for (const fields of splitNulRecords(stdout, BRANCH_FIELDS.length)) {
    const [
      fullRef = '',
      shortName = '',
      headMarker = '',
      head = '',
      upstreamRaw = '',
      trackRaw = '',
      date = '',
      subject = '',
    ] = fields;

    if (shortName.length === 0 || head.length === 0) continue;
    // Skip symbolic remote HEAD pointers like `refs/remotes/origin/HEAD`.
    const tracking = fullRef.startsWith(REMOTE_TRACKING_PREFIX);
    if (tracking && fullRef.endsWith('/HEAD')) continue;

    const remote = tracking ? remoteOfTrackingRef(fullRef, destinations) : undefined;

    const track = parseUpstreamTrack(trackRaw);

    branches.push({
      ...refNaming(fullRef, shortName),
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
export function parseTagsForEachRef(stdout: string): ListedTag[] {
  const tags: ListedTag[] = [];

  for (const fields of splitNulRecords(stdout, TAG_FIELDS.length)) {
    const [
      fullRef = '',
      shortName = '',
      objectType = '',
      objectName = '',
      peeledName = '',
      peeledType = '',
      tagger = '',
      date = '',
      rawSubject = '',
      rawBody = '',
    ] = fields;
    const subject = rawSubject.trim();
    const body = rawBody.trim();

    if (fullRef.length === 0 || objectName.length === 0) continue;

    const annotated = objectType === 'tag';
    const target = annotated && peeledName.length > 0 ? peeledName : objectName;
    const targetType = annotated && peeledType.length > 0 ? peeledType : objectType;

    tags.push({
      ...refNaming(fullRef, shortName),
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

  for (const fields of splitNulRecords(stdout, STASH_FIELDS.length)) {
    const [selector = '', hash = '', rawSubject = '', date = ''] = fields;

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

/**
 * Parses `git reflog --date=iso-strict` output formatted with `REFLOG_FORMAT`.
 * Each entry's date comes from its date-form selector, and its `<ref>@{n}`
 * selector is numbered from `firstIndex`, the `--skip` count of the page.
 */
export function parseReflogOutput(stdout: string, firstIndex: number): ReflogEntry[] {
  const entries: ReflogEntry[] = [];

  for (const [i, fields] of splitNulRecords(stdout, REFLOG_FIELDS.length).entries()) {
    const [datedSelector = '', hash = '', shortHash = '', rawSubject = ''] = fields;
    // A ref name cannot contain `@{`, so the last one opens the date.
    const at = datedSelector.lastIndexOf('@{');

    if (at === -1 || hash.length === 0) continue;
    const selector = `${datedSelector.slice(0, at)}@{${firstIndex + i}}`;
    const date = datedSelector.slice(at + 2, -1);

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

/**
 * Parses `for-each-ref` output formatted with `RECOVERY_FOR_EACH_REF_FORMAT`,
 * reading `<epoch-ms>-<tool>-<kind>-<shortHash>` from each ref name, and
 * returns the entries newest first.
 */
export function parseRecoveryRefs(stdout: string, filterTool?: string): RecoveryRef[] {
  const parsed: Array<{ epochMs: number; entry: RecoveryRef }> = [];

  for (const [ref = '', hash = '', subject = ''] of splitNulRecords(
    stdout,
    RECOVERY_FIELDS.length,
  )) {
    const match = RECOVERY_REF_NAME_RE.exec(ref);
    if (match === null || hash.length === 0) continue;
    const [, epoch = '', tool = '', kind = ''] = match;
    if (filterTool !== undefined && tool !== filterTool) continue;

    const epochMs = Number.parseInt(epoch, 10);
    parsed.push({
      epochMs,
      entry: {
        ref,
        hash,
        date: new Date(epochMs).toISOString(),
        tool,
        // The ref-name pattern admits only the four recovery kinds.
        kind: kind as RecoveryKind,
        subject: subject.trim(),
      },
    });
  }

  parsed.sort((a, b) => b.epochMs - a.epochMs);
  return parsed.map((item) => item.entry);
}
