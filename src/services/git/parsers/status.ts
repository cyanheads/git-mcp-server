/**
 * @fileoverview Parser for `git status --porcelain=v2 --branch -z`, the
 * git-dir marker file reader, and in-progress sequencer marker detection
 * (`MERGE_HEAD`, `rebase-merge/`, `rebase-apply/`, `CHERRY_PICK_HEAD`,
 * `REVERT_HEAD`, `sequencer/todo`).
 * @module services/git/parsers/status
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathExists } from '../path-exists.js';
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

    const ordinary = token.startsWith('1 ');
    if (ordinary || token.startsWith('2 ')) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0
      const { fields, rest: filePath } = sliceAfterFields(token, ordinary ? 8 : 9);
      let origPath: string | undefined;
      if (!ordinary) {
        i += 1;
        origPath = tokens[i];
      }
      if (filePath.length === 0) continue;
      const [x = '', y = ''] = fields[1] ?? '';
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

/**
 * Reads a marker file inside `gitDir` (`sequencer/todo`, `rebase-merge/onto`,
 * …) trimmed, returning `null` when it is absent or empty.
 */
export async function readGitDirMarker(
  gitDir: string,
  relativePath: string,
): Promise<string | null> {
  try {
    const trimmed = (await fs.readFile(path.join(gitDir, relativePath), 'utf8')).trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/** Parses a positive integer from a git sequencer step file. */
function parseOptionalPositiveInt(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Inspects git-dir marker files (`rebase-merge/`, `rebase-apply/`,
 * `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `sequencer/todo`) to detect
 * an active multi-step sequencer operation.
 */
export async function detectInProgressOperation(
  gitDir: string,
): Promise<InProgressOperation | undefined> {
  // `rebase-merge/` numbers its steps in `msgnum`/`end`; the apply backend's `rebase-apply/` in `next`/`last`.
  for (const [dirName, stepFile, totalFile] of [
    ['rebase-merge', 'msgnum', 'end'],
    ['rebase-apply', 'next', 'last'],
  ] as const) {
    if (!(await pathExists(path.join(gitDir, dirName)))) continue;
    const [rawStep, rawTotal, onto] = await Promise.all([
      readGitDirMarker(gitDir, `${dirName}/${stepFile}`),
      readGitDirMarker(gitDir, `${dirName}/${totalFile}`),
      readGitDirMarker(gitDir, `${dirName}/onto`),
    ]);
    const step = parseOptionalPositiveInt(rawStep);
    const total = parseOptionalPositiveInt(rawTotal);
    return {
      kind: 'rebase',
      ...(step !== undefined ? { step } : {}),
      ...(total !== undefined ? { total } : {}),
      ...(onto !== null ? { onto } : {}),
    };
  }

  for (const [marker, kind] of [
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ] as const) {
    if (await pathExists(path.join(gitDir, marker))) return { kind };
  }

  /**
   * A multi-commit cherry-pick or revert can stop with only `sequencer/` left
   * (a `noCommit` conflict, an empty commit, a merge without a mainline). git
   * still counts it as in progress and names it by the first todo command.
   */
  const command = (await readGitDirMarker(gitDir, 'sequencer/todo'))?.split(/\s/, 1)[0];
  if (command === 'pick') return { kind: 'cherry-pick' };
  if (command === 'revert') return { kind: 'revert' };
  return undefined;
}
