/**
 * @fileoverview Parser for `git status --porcelain=v2 --branch -z` and
 * in-progress sequencer marker detection (`MERGE_HEAD`, `rebase-merge/`,
 * `rebase-apply/`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`).
 * @module services/git/parsers/status
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ConflictEntry,
  ConflictKind,
  FileChangeKind,
  GitStatusResult,
  InProgressOperation,
  StatusEntry,
} from '../types.js';

const CHANGE_CHAR_MAP: ReadonlyMap<string, FileChangeKind> = new Map([
  ['A', 'added'],
  ['M', 'modified'],
  ['D', 'deleted'],
  ['R', 'renamed'],
  ['C', 'copied'],
  ['T', 'type-changed'],
]);

const CONFLICT_XY_MAP: ReadonlyMap<string, ConflictKind> = new Map([
  ['UU', 'both-modified'],
  ['AA', 'both-added'],
  ['DU', 'deleted-by-us'],
  ['UD', 'deleted-by-them'],
  ['AU', 'added-by-us'],
  ['UA', 'added-by-them'],
  ['DD', 'both-deleted'],
]);

/**
 * Extracts the trailing path field after `fieldCount` space-separated header
 * tokens, preserving any spaces inside the path itself.
 */
function sliceAfterFields(record: string, fieldCount: number): { fields: string[]; rest: string } {
  const fields: string[] = [];
  let cursor = 0;

  for (let i = 0; i < fieldCount; i += 1) {
    const spaceIdx = record.indexOf(' ', cursor);
    if (spaceIdx === -1) {
      return { fields, rest: '' };
    }
    fields.push(record.slice(cursor, spaceIdx));
    cursor = spaceIdx + 1;
  }

  return { fields, rest: record.slice(cursor) };
}

/**
 * Parses output from `git status --porcelain=v2 --branch -z` into structured
 * branch metadata, staged/unstaged changes, untracked files, and conflicts.
 */
export function parseStatusPorcelainV2(
  stdout: string,
  options: {
    includeUntracked?: boolean;
    stashCount?: number;
    operation?: InProgressOperation;
  } = {},
): GitStatusResult {
  const includeUntracked = options.includeUntracked ?? true;
  const tokens = stdout.split('\0');

  let branch: string | null = null;
  let head: string | null = null;
  let upstream: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;
  let sawBranchAb = false;

  const staged: StatusEntry[] = [];
  const unstaged: StatusEntry[] = [];
  const untracked: string[] = [];
  const conflicts: ConflictEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.length === 0) continue;

    if (token.startsWith('# ')) {
      if (token.startsWith('# branch.oid ')) {
        const oid = token.slice('# branch.oid '.length);
        head = oid === '(initial)' ? null : oid;
      } else if (token.startsWith('# branch.head ')) {
        const name = token.slice('# branch.head '.length);
        branch = name === '(detached)' ? null : name;
      } else if (token.startsWith('# branch.upstream ')) {
        upstream = token.slice('# branch.upstream '.length);
      } else if (token.startsWith('# branch.ab ')) {
        sawBranchAb = true;
        const match = /^\+(\d+)\s+-(\d+)$/.exec(token.slice('# branch.ab '.length));
        if (match?.[1] !== undefined && match[2] !== undefined) {
          ahead = Number.parseInt(match[1], 10);
          behind = Number.parseInt(match[2], 10);
        }
      }
      continue;
    }

    if (token.startsWith('1 ')) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const { fields, rest: filePath } = sliceAfterFields(token, 8);
      const xy = fields[1];
      if (!xy || xy.length < 2 || filePath.length === 0) continue;
      const x = xy[0] ?? '.';
      const y = xy[1] ?? '.';
      const stagedChange = CHANGE_CHAR_MAP.get(x);
      if (stagedChange) {
        staged.push({ path: filePath, change: stagedChange });
      }
      const unstagedChange = CHANGE_CHAR_MAP.get(y);
      if (unstagedChange) {
        unstaged.push({ path: filePath, change: unstagedChange });
      }
      continue;
    }

    if (token.startsWith('2 ')) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0
      const { fields, rest: filePath } = sliceAfterFields(token, 9);
      const origPath = tokens[i + 1];
      i += 1;
      const xy = fields[1];
      if (!xy || xy.length < 2 || filePath.length === 0) continue;
      const x = xy[0] ?? '.';
      const y = xy[1] ?? '.';
      const stagedChange = CHANGE_CHAR_MAP.get(x);
      if (stagedChange) {
        staged.push({
          path: filePath,
          change: stagedChange,
          ...(origPath !== undefined && origPath.length > 0 ? { from: origPath } : {}),
        });
      }
      const unstagedChange = CHANGE_CHAR_MAP.get(y);
      if (unstagedChange) {
        unstaged.push({ path: filePath, change: unstagedChange });
      }
      continue;
    }

    if (token.startsWith('u ')) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const { fields, rest: filePath } = sliceAfterFields(token, 10);
      const xy = fields[1] ?? '';
      if (filePath.length === 0) continue;
      const kind = CONFLICT_XY_MAP.get(xy) ?? 'both-modified';
      conflicts.push({ path: filePath, kind });
      continue;
    }

    if (token.startsWith('? ')) {
      if (includeUntracked) {
        const filePath = token.slice(2);
        if (filePath.length > 0) {
          untracked.push(filePath);
        }
      }
    }
  }

  const upstreamGone = upstream !== undefined && !sawBranchAb ? true : undefined;
  const isClean =
    staged.length === 0 &&
    unstaged.length === 0 &&
    conflicts.length === 0 &&
    (!includeUntracked || untracked.length === 0);

  return {
    branch,
    head,
    ...(upstream !== undefined ? { upstream } : {}),
    ...(ahead !== undefined ? { ahead } : {}),
    ...(behind !== undefined ? { behind } : {}),
    ...(upstreamGone ? { upstreamGone: true } : {}),
    isClean,
    staged,
    unstaged,
    untracked,
    conflicts,
    stashCount: options.stashCount ?? 0,
    ...(options.operation !== undefined ? { operation: options.operation } : {}),
  };
}

/** Reads a small marker file trimmed, returning `undefined` when absent. */
async function readTrimmedFile(filePath: string): Promise<string | undefined> {
  try {
    const content = await fs.readFile(filePath, 'utf8');
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/** Checks whether a filesystem path exists. */
async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Parses a positive integer from a git sequencer step file. */
function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Inspects git-dir marker files (`rebase-merge/`, `rebase-apply/`,
 * `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`) to detect an active
 * multi-step sequencer operation.
 */
export async function detectInProgressOperation(
  gitDir: string,
): Promise<InProgressOperation | undefined> {
  const rebaseMergeDir = path.join(gitDir, 'rebase-merge');
  if (await pathExists(rebaseMergeDir)) {
    const [msgnum, end, onto] = await Promise.all([
      readTrimmedFile(path.join(rebaseMergeDir, 'msgnum')),
      readTrimmedFile(path.join(rebaseMergeDir, 'end')),
      readTrimmedFile(path.join(rebaseMergeDir, 'onto')),
    ]);
    const step = parseOptionalPositiveInt(msgnum);
    const total = parseOptionalPositiveInt(end);
    return {
      kind: 'rebase',
      ...(step !== undefined ? { step } : {}),
      ...(total !== undefined ? { total } : {}),
      ...(onto !== undefined ? { onto } : {}),
    };
  }

  const rebaseApplyDir = path.join(gitDir, 'rebase-apply');
  if (await pathExists(rebaseApplyDir)) {
    const [next, last, onto] = await Promise.all([
      readTrimmedFile(path.join(rebaseApplyDir, 'next')),
      readTrimmedFile(path.join(rebaseApplyDir, 'last')),
      readTrimmedFile(path.join(rebaseApplyDir, 'onto')),
    ]);
    const step = parseOptionalPositiveInt(next);
    const total = parseOptionalPositiveInt(last);
    return {
      kind: 'rebase',
      ...(step !== undefined ? { step } : {}),
      ...(total !== undefined ? { total } : {}),
      ...(onto !== undefined ? { onto } : {}),
    };
  }

  if (await pathExists(path.join(gitDir, 'MERGE_HEAD'))) {
    return { kind: 'merge' };
  }

  if (await pathExists(path.join(gitDir, 'CHERRY_PICK_HEAD'))) {
    return { kind: 'cherry-pick' };
  }

  if (await pathExists(path.join(gitDir, 'REVERT_HEAD'))) {
    return { kind: 'revert' };
  }

  return undefined;
}
