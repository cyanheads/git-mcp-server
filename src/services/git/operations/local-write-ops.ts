/**
 * @fileoverview Local write domain operations for `git-mcp-server`: staging,
 * committing, restoring, resetting, stashing, cleaning, branch switching,
 * branch management, and tag management. Every mutating operation runs under
 * `withRepoWriteLock(repo.root, ...)`, enforces `GIT_BASE_DIR` containment on
 * paths, captures destructive pre-states before mutating, and reads back actual
 * cryptographic signatures from created git objects.
 * @module services/git/operations/local-write-ops
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import {
  configurationError,
  conflict,
  notFound,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { requireDestructiveConfirmation } from '../confirmation.js';
import {
  classifyGitStderr,
  type GitRunner,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../git-runner.js';
import {
  buildLogFormat,
  mergeDiffStats,
  parseCleanOutput,
  parseLogOutput,
  parseNameStatusZ,
  parseNumstatZ,
  parseStashList,
  STASH_LIST_FORMAT,
} from '../parsers/index.js';
import { captureRef, captureWorkingTreeAndPaths } from '../recovery.js';
import {
  checkTagNeedsMessageForSigning,
  isSigningFailureStderr,
  readCommitSigned,
  readTagSigned,
  runWithSigningFallback,
} from '../signing.js';
import type {
  CleanResult,
  CommitPerson,
  ConflictEntry,
  DiffFileStat,
  GitStatusResult,
  RecoveryEntry,
  RepoSnapshot,
  ResolvedRepo,
  StashRef,
  StatusEntry,
} from '../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../working-directory.js';
import {
  assertMultiModeFields,
  buildSequencerSuggestions,
  getHeadSha,
  getRecentCommits,
  getRepositoryStatus,
  type NextToolSuggestion,
  posixShellQuote,
  resolveRefSha,
  type StatusCounts,
  toStatusCounts,
} from './shared-ops.js';

/**
 * Normalizes model-escaped `\n`, `\r\n`, and `\t` sequences in a commit or
 * merge message when the message contains no real line breaks. Messages that
 * already contain real `\n` or `\r` characters are preserved verbatim so quoted
 * literal `\n` escapes survive untouched.
 */
export function normalizeCommitMessage(message: string): string {
  if (message.includes('\n') || message.includes('\r')) {
    return message;
  }
  return message.replaceAll('\\r\\n', '\n').replaceAll('\\n', '\n').replaceAll('\\t', '\t');
}

/**
 * Writes `content` to a message file inside a private `0700` temporary
 * directory, invokes `fn` with the file path, and always removes the directory
 * in `finally`.
 */
export async function withPrivateTempMessageFile<T>(
  content: string,
  fn: (filePath: string) => Promise<T>,
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-mcp-msg-'));
  try {
    await fs.chmod(dir, 0o700).catch(() => {});
    const filePath = path.join(dir, 'message.txt');
    await fs.writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
    return await fn(filePath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Lists repository-relative paths that differ between two commits or trees. */
export async function listDiffPaths(
  root: string,
  fromRef: string,
  toRef: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const res = await runner.exec(
    ['diff', '--name-only', '-z', '--end-of-options', fromRef, toRef],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    return [];
  }
  return res.stdout.split('\0').filter((p) => p.length > 0);
}

/** Lists all repository-relative file paths present in a tree-ish. */
export async function listTreePaths(
  root: string,
  treeRef: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const res = await runner.exec(
    ['ls-tree', '-r', '-z', '--full-tree', '--end-of-options', treeRef],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    return [];
  }
  const paths: string[] = [];
  for (const token of res.stdout.split('\0')) {
    if (token.length === 0) continue;
    const tabIdx = token.indexOf('\t');
    if (tabIdx !== -1) {
      const filePath = token.slice(tabIdx + 1);
      if (filePath.length > 0) paths.push(filePath);
    }
  }
  return paths;
}

/** Strips leading blank lines that `git show --format=` emits before `-z` stat output. */
function stripLeadingNewlines(text: string): string {
  return text.replace(/^\r?\n+/, '');
}

/** Reads per-file diff statistics for a commit using `git show --numstat` + `--name-status`. */
async function readCommitFiles(
  root: string,
  commitRef: string,
  runner: GitRunner,
  ctx: Context,
): Promise<DiffFileStat[]> {
  const [numstatRes, nameStatusRes] = await Promise.all([
    runner.exec(
      ['show', '--numstat', '-z', '-M', '--format=', '--end-of-options', commitRef],
      { cwd: root, allowNonZeroExit: [128] },
      ctx,
    ),
    runner.exec(
      ['show', '--name-status', '-z', '-M', '--format=', '--end-of-options', commitRef],
      { cwd: root, allowNonZeroExit: [128] },
      ctx,
    ),
  ]);

  const numstat =
    numstatRes.exitCode === 0 ? parseNumstatZ(stripLeadingNewlines(numstatRes.stdout)) : [];
  const nameStatus =
    nameStatusRes.exitCode === 0
      ? parseNameStatusZ(stripLeadingNewlines(nameStatusRes.stdout))
      : [];
  return mergeDiffStats(numstat, nameStatus).files;
}

/** Builds a signature map of staged, unstaged, and conflicted paths for before/after comparison. */
function statusFingerprintMap(status: GitStatusResult): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of status.staged) {
    map.set(`S:${entry.path}`, `${entry.change}:${entry.from ?? ''}`);
  }
  for (const entry of status.unstaged) {
    map.set(`U:${entry.path}`, `${entry.change}:${entry.from ?? ''}`);
  }
  for (const entry of status.conflicts) {
    map.set(`C:${entry.path}`, entry.kind);
  }
  return map;
}

/** Computes sorted paths whose tracked status entries changed between two snapshots. */
function diffStatusChangedPaths(before: GitStatusResult, after: GitStatusResult): string[] {
  const beforeMap = statusFingerprintMap(before);
  const afterMap = statusFingerprintMap(after);
  const changed = new Set<string>();

  for (const [key, val] of beforeMap.entries()) {
    if (afterMap.get(key) !== val) {
      changed.add(key.slice(2));
    }
  }
  for (const [key, val] of afterMap.entries()) {
    if (beforeMap.get(key) !== val) {
      changed.add(key.slice(2));
    }
  }

  return [...changed].sort();
}

// ============================================================================
// git_add
// ============================================================================

export interface StageChangesInput {
  force?: boolean;
  patch?: string;
  paths?: string[];
  trackedOnly?: boolean;
}

export interface StageChangesResult {
  staged: StatusEntry[];
  unstagedRemaining: number;
  untrackedRemaining: number;
}

/** Stages files by pathspec or unified diff patch (`git_add`). */
export async function stageChanges(
  repo: ResolvedRepo,
  input: StageChangesInput,
  ctx: Context,
): Promise<StageChangesResult> {
  const hasPaths = input.paths !== undefined && input.paths.length > 0;
  const hasPatch = input.patch !== undefined;

  if (hasPaths === hasPatch) {
    throw validationError('Pass either paths or patch, not both and not neither.', {
      reason: 'paths_or_patch_required',
    });
  }

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (hasPaths && input.paths) {
      await assertRepoFilePathsInsideBaseDir(repo.root, input.paths, ctx);
      const args: string[] = ['add'];
      if (input.trackedOnly) args.push('-u');
      if (input.force) args.push('-f');
      // NEVER pass `--end-of-options` before `--` on `git add`.
      args.push('--', ...input.paths);
      await runner.exec(args, { cwd: repo.root, isWrite: true }, ctx);
    } else if (input.patch !== undefined) {
      const checkRes = await runner.exec(
        ['apply', '--cached', '--check'],
        { cwd: repo.root, isWrite: true, stdin: input.patch, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (checkRes.exitCode !== 0) {
        const stderr = redactCredentials(checkRes.stderr.trim());
        throw conflict(`Patch does not apply cleanly to the index: ${stderr}`, {
          reason: 'patch_does_not_apply',
          stderr,
        });
      }
      await runner.exec(
        ['apply', '--cached'],
        { cwd: repo.root, isWrite: true, stdin: input.patch },
        ctx,
      );
    }

    const status = await getRepositoryStatus(repo, ctx);
    return {
      staged: status.staged,
      unstagedRemaining: status.unstaged.length,
      untrackedRemaining: status.untracked.length,
    };
  });
}

// ============================================================================
// git_commit
// ============================================================================

export interface CommitChangesInput {
  allowEmpty?: boolean;
  amend?: boolean;
  author?: { email: string; name: string };
  filesToStage?: string[];
  fixup?: string;
  message?: string;
  noVerify?: boolean;
  signoff?: boolean;
  squash?: string;
}

export interface CommitChangesResult {
  amended?: { before: string };
  amendedUpstreamNotice?: string;
  commit: {
    author: CommitPerson;
    hash: string;
    parents: string[];
    shortHash: string;
    subject: string;
  };
  files: DiffFileStat[];
  recovery?: RecoveryEntry[];
  signed: boolean;
  signingWarning?: string;
  status: StatusCounts;
}

/** Creates a commit with message normalization, `-F` temp file, signing fallback, and amend capture (`git_commit`). */
export async function commitChanges(
  repo: ResolvedRepo,
  input: CommitChangesInput,
  ctx: Context,
): Promise<CommitChangesResult> {
  const modeCount =
    (input.amend ? 1 : 0) +
    (input.fixup !== undefined ? 1 : 0) +
    (input.squash !== undefined ? 1 : 0);

  if (modeCount > 1) {
    throw validationError('Use only one of fixup, squash, or amend per commit.', {
      reason: 'fixup_conflict',
    });
  }

  if (input.message === undefined && !input.fixup && !input.amend) {
    throw validationError('A commit message is required unless fixup or amend is set.', {
      reason: 'message_required',
    });
  }

  const normalizedAuthor =
    input.author !== undefined &&
    input.author.name.trim().length > 0 &&
    input.author.email.trim().length > 0
      ? { name: input.author.name.trim(), email: input.author.email.trim() }
      : undefined;

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (input.fixup !== undefined) {
      const fixupSha = await resolveRefSha(repo.root, `${input.fixup}^{commit}`, ctx);
      if (fixupSha === null) {
        throw notFound(`Fixup target "${input.fixup}" could not be resolved.`, {
          reason: 'ref_not_found',
          ref: input.fixup,
        });
      }
    }

    if (input.squash !== undefined) {
      const squashSha = await resolveRefSha(repo.root, `${input.squash}^{commit}`, ctx);
      if (squashSha === null) {
        throw notFound(`Squash target "${input.squash}" could not be resolved.`, {
          reason: 'ref_not_found',
          ref: input.squash,
        });
      }
    }

    if (input.filesToStage && input.filesToStage.length > 0) {
      await assertRepoFilePathsInsideBaseDir(repo.root, input.filesToStage, ctx);
      await runner.exec(
        ['add', '--', ...input.filesToStage],
        { cwd: repo.root, isWrite: true },
        ctx,
      );
    }

    let previousHead: string | undefined;
    let recovery: RecoveryEntry[] | undefined;
    let amendedUpstreamNotice: string | undefined;

    if (input.amend) {
      const headSha = await getHeadSha(repo.root, ctx);
      if (headSha === null) {
        throw validationError('Cannot amend because the repository has no commits yet.', {
          reason: 'nothing_to_commit',
        });
      }
      previousHead = headSha;

      const upstreamRes = await runner.exec(
        ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
        { cwd: repo.root, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (upstreamRes.exitCode === 0) {
        const upstreamRef = upstreamRes.stdout.trim();
        if (upstreamRef.length > 0) {
          const ancRes = await runner.exec(
            ['merge-base', '--is-ancestor', '--end-of-options', headSha, upstreamRef],
            { cwd: repo.root, allowNonZeroExit: [1, 128] },
            ctx,
          );
          if (ancRes.exitCode === 0) {
            amendedUpstreamNotice = `HEAD was already pushed to ${upstreamRef}; publishing this needs git_push with force: 'with-lease'.`;
          }
        }
      }

      const pin = await captureRef({
        root: repo.root,
        tool: 'git_commit',
        kind: 'tip',
        hash: headSha,
        runner,
        ctx,
      });
      recovery = [pin];
    }

    const executeCommit = (msgFilePath?: string) =>
      runWithSigningFallback({
        kind: 'commit',
        phase: 'start',
        ctx,
        run: async (signingFlags) => {
          const args: string[] = ['commit'];
          if (input.amend) args.push('--amend');
          if (msgFilePath !== undefined) {
            args.push('-F', msgFilePath);
          } else if (input.amend) {
            args.push('--no-edit');
          }
          if (input.allowEmpty) args.push('--allow-empty');
          if (input.fixup !== undefined) args.push(`--fixup=${input.fixup}`);
          if (input.squash !== undefined) args.push(`--squash=${input.squash}`);
          if (normalizedAuthor !== undefined) {
            args.push(`--author=${normalizedAuthor.name} <${normalizedAuthor.email}>`);
          }
          if (input.signoff) args.push('--signoff');
          if (input.noVerify) args.push('--no-verify');
          args.push(...signingFlags);

          const res = await runner.exec(
            args,
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1] },
            ctx,
          );

          if (res.exitCode !== 0) {
            const stderrTrimmed = redactCredentials(res.stderr.trim());
            const combined = redactCredentials(`${res.stderr}\n${res.stdout}`.trim());
            const lower = combined.toLowerCase();

            if (isSigningFailureStderr(res.stderr)) {
              throw configurationError(`git commit failed to sign the object: ${stderrTrimmed}`, {
                reason: 'signing_failed',
                stderr: stderrTrimmed,
              });
            }

            if (
              lower.includes('nothing to commit') ||
              lower.includes('nothing added to commit') ||
              lower.includes('no changes added to commit')
            ) {
              throw validationError('Nothing staged to commit.', {
                reason: 'nothing_to_commit',
              });
            }

            if (
              lower.includes('hook declined') ||
              lower.includes('pre-commit') ||
              lower.includes('commit-msg')
            ) {
              throw validationError(`git commit rejected by hook: ${combined}`, {
                reason: 'hook_rejected',
                hookOutput: combined,
              });
            }

            throw classifyGitStderr(res.stderr || res.stdout, {
              command: 'commit',
              cwd: repo.root,
              exitCode: res.exitCode,
            });
          }

          return res;
        },
      });

    const normalizedMessage =
      input.message !== undefined ? normalizeCommitMessage(input.message) : undefined;

    const { signingWarning } =
      normalizedMessage !== undefined
        ? await withPrivateTempMessageFile(normalizedMessage, (filePath) => executeCommit(filePath))
        : await executeCommit();

    const [showRes, files, signed, status] = await Promise.all([
      runner.exec(
        ['show', '-s', `--format=${buildLogFormat()}`, '--end-of-options', 'HEAD'],
        { cwd: repo.root },
        ctx,
      ),
      readCommitFiles(repo.root, 'HEAD', runner, ctx),
      readCommitSigned(repo.root, 'HEAD', runner, ctx),
      getRepositoryStatus(repo, ctx),
    ]);

    const parsedCommit = parseLogOutput(showRes.stdout)[0];
    const headHash = parsedCommit?.hash ?? status.head ?? '';

    return {
      commit: {
        hash: headHash,
        shortHash: parsedCommit?.shortHash ?? headHash.slice(0, 7),
        subject: parsedCommit?.subject ?? '',
        author: parsedCommit?.author ?? { name: '', email: '', date: '' },
        parents: parsedCommit?.parents ?? [],
      },
      files,
      signed,
      ...(signingWarning !== undefined ? { signingWarning } : {}),
      status: toStatusCounts(status),
      ...(previousHead !== undefined ? { amended: { before: previousHead } } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
      ...(amendedUpstreamNotice !== undefined ? { amendedUpstreamNotice } : {}),
    };
  });
}

// ============================================================================
// git_restore
// ============================================================================

export type RestoreTarget = 'staged' | 'worktree' | 'both';

export interface RestorePathsInput {
  paths: string[];
  source?: string;
  target?: RestoreTarget;
}

export interface RestorePathsResult {
  recovery?: RecoveryEntry[];
  restored: string[];
  status: StatusCounts;
  target: RestoreTarget;
}

/** Restores staged index entries and/or working-tree files (`git_restore`). */
export async function restorePaths(
  repo: ResolvedRepo,
  input: RestorePathsInput,
  ctx: Context,
): Promise<RestorePathsResult> {
  const target: RestoreTarget = input.target ?? 'staged';
  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    await assertRepoFilePathsInsideBaseDir(repo.root, input.paths, ctx);

    const [headSha, statusBefore] = await Promise.all([
      getHeadSha(repo.root, ctx),
      getRepositoryStatus(repo, ctx),
    ]);

    let sourceSha: string | undefined;
    if (input.source !== undefined) {
      const resolved = await resolveRefSha(repo.root, input.source, ctx);
      if (resolved === null) {
        throw notFound(`Restore source "${input.source}" could not be resolved.`, {
          reason: 'ref_not_found',
          ref: input.source,
        });
      }
      sourceSha = resolved;
    }

    const writesWorktree = target === 'worktree' || target === 'both';
    let recovery: RecoveryEntry[] | undefined;

    if (writesWorktree) {
      const hasTrackedDirty =
        statusBefore.unstaged.length > 0 ||
        statusBefore.conflicts.length > 0 ||
        (target === 'both' && statusBefore.staged.length > 0);

      let incomingPaths: string[] = [];
      if (sourceSha !== undefined) {
        const diffPaths =
          headSha !== null
            ? await listDiffPaths(repo.root, headSha, sourceSha, runner, ctx)
            : await listTreePaths(repo.root, sourceSha, runner, ctx);
        const explicitPaths = input.paths.filter((p) => p !== '.');
        incomingPaths = [...new Set([...diffPaths, ...explicitPaths])];
      }

      if (hasTrackedDirty || incomingPaths.length > 0) {
        const cap = await captureWorkingTreeAndPaths({
          root: repo.root,
          gitDir: repo.gitDir,
          tool: 'git_restore',
          mode: target,
          includeTracked: hasTrackedDirty,
          incomingPaths,
          runner,
          ctx,
        });
        if (cap !== null) {
          recovery = [cap];
        }
      }
    }

    if (headSha === null && target === 'staged' && sourceSha === undefined) {
      await runner.exec(
        ['rm', '--cached', '-r', '--', ...input.paths],
        { cwd: repo.root, isWrite: true },
        ctx,
      );
    } else {
      const args: string[] = ['restore'];
      if (target === 'staged' || target === 'both') args.push('--staged');
      if (target === 'worktree' || target === 'both') args.push('--worktree');
      if (input.source !== undefined) args.push(`--source=${input.source}`);
      // NEVER pass `--end-of-options` before `--` on `git restore`.
      args.push('--', ...input.paths);
      await runner.exec(args, { cwd: repo.root, isWrite: true }, ctx);
    }

    const statusAfter = await getRepositoryStatus(repo, ctx);
    let restored = diffStatusChangedPaths(statusBefore, statusAfter);
    if (restored.length === 0 && input.paths.some((p) => p !== '.')) {
      restored = [...new Set(input.paths.filter((p) => p !== '.'))];
    }

    return {
      restored,
      target,
      ...(recovery !== undefined ? { recovery } : {}),
      status: toStatusCounts(statusAfter),
    };
  });
}

// ============================================================================
// git_reset
// ============================================================================

export type ResetMode = 'soft' | 'mixed' | 'hard' | 'merge' | 'keep';

export interface ResetRepositoryInput {
  mode?: ResetMode;
  target?: string;
}

export interface ResetRepositoryResult {
  commitsLeft?: number;
  filesAffected: string[];
  head: string;
  mode: ResetMode;
  previousHead: string;
  recovery?: RecoveryEntry[];
}

/** Resets HEAD, index, and/or working tree with pre-operation recovery capture (`git_reset`). */
export async function resetRepository(
  repo: ResolvedRepo,
  input: ResetRepositoryInput,
  ctx: Context,
): Promise<ResetRepositoryResult> {
  const mode: ResetMode = input.mode ?? 'mixed';
  const target = input.target ?? 'HEAD';
  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const [previousHead, statusBefore] = await Promise.all([
      getHeadSha(repo.root, ctx),
      getRepositoryStatus(repo, ctx),
    ]);

    let targetSha: string | null = null;
    if (previousHead === null && target === 'HEAD') {
      targetSha = null;
    } else {
      const resolved = await resolveRefSha(repo.root, `${target}^{commit}`, ctx);
      if (resolved === null) {
        throw notFound(`Reset target "${target}" could not be resolved.`, {
          reason: 'ref_not_found',
          ref: target,
        });
      }
      targetSha = resolved;
    }

    const diffPaths =
      previousHead !== null && targetSha !== null && previousHead !== targetSha
        ? await listDiffPaths(repo.root, previousHead, targetSha, runner, ctx)
        : targetSha !== null && previousHead === null
          ? await listTreePaths(repo.root, targetSha, runner, ctx)
          : [];

    const recovery: RecoveryEntry[] = [];

    if (mode === 'hard' || mode === 'merge') {
      const hasTrackedDirty =
        statusBefore.staged.length > 0 ||
        statusBefore.unstaged.length > 0 ||
        statusBefore.conflicts.length > 0;
      if (hasTrackedDirty || diffPaths.length > 0) {
        const cap = await captureWorkingTreeAndPaths({
          root: repo.root,
          gitDir: repo.gitDir,
          tool: 'git_reset',
          mode,
          includeTracked: hasTrackedDirty,
          incomingPaths: diffPaths,
          runner,
          ctx,
        });
        if (cap !== null) {
          recovery.push(cap);
        }
      }
    } else if (mode === 'keep' && diffPaths.length > 0) {
      const cap = await captureWorkingTreeAndPaths({
        root: repo.root,
        gitDir: repo.gitDir,
        tool: 'git_reset',
        mode,
        includeTracked: false,
        incomingPaths: diffPaths,
        runner,
        ctx,
      });
      if (cap !== null) {
        recovery.push(cap);
      }
    }

    let commitsLeft: number | undefined;
    if (previousHead !== null && targetSha !== null && previousHead !== targetSha) {
      const ancRes = await runner.exec(
        ['merge-base', '--is-ancestor', '--end-of-options', previousHead, targetSha],
        { cwd: repo.root, allowNonZeroExit: [1] },
        ctx,
      );
      if (ancRes.exitCode === 1) {
        const tipPin = await captureRef({
          root: repo.root,
          tool: 'git_reset',
          kind: 'tip',
          hash: previousHead,
          runner,
          ctx,
        });
        recovery.push(tipPin);

        const countRes = await runner.exec(
          ['rev-list', '--count', '--end-of-options', `${targetSha}..${previousHead}`],
          { cwd: repo.root },
          ctx,
        );
        const parsed = Number.parseInt(countRes.stdout.trim(), 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          commitsLeft = parsed;
        }
      }
    }

    const args: string[] = ['reset', `--${mode}`];
    if (targetSha !== null) {
      args.push('--end-of-options', targetSha);
    }
    await runner.exec(args, { cwd: repo.root, isWrite: true }, ctx);

    const [headAfter, statusAfter] = await Promise.all([
      getHeadSha(repo.root, ctx),
      getRepositoryStatus(repo, ctx),
    ]);

    const statusChanged = diffStatusChangedPaths(statusBefore, statusAfter);
    const filesAffected = [...new Set([...diffPaths, ...statusChanged])].sort();

    return {
      mode,
      previousHead: previousHead ?? '',
      head: headAfter ?? '',
      filesAffected,
      ...(recovery.length > 0 ? { recovery } : {}),
      ...(commitsLeft !== undefined ? { commitsLeft } : {}),
    };
  });
}

// ============================================================================
// git_stash
// ============================================================================

export type StashMode = 'push' | 'pop' | 'apply' | 'drop' | 'clear';

export interface StashOperationInput {
  includeUntracked?: boolean;
  keepIndex?: boolean;
  message?: string;
  mode: StashMode;
  path?: string;
  paths?: string[];
  restoreIndex?: boolean;
  stash?: string;
}

export interface StashOperationResult {
  conflictNotice?: string;
  conflicts?: ConflictEntry[];
  dropped?: Array<{ hash: string; selector: string }>;
  mode: StashMode;
  nextToolSuggestions: NextToolSuggestion[];
  recovery?: RecoveryEntry[];
  stash?: { hash: string; message: string; selector: string };
  status: StatusCounts;
}

/** Normalizes bare integer stash selectors (`"0"`, `"2"`) to `stash@{n}`. */
function normalizeStashSelector(raw?: string): string {
  if (raw === undefined) return 'stash@{0}';
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return `stash@{${trimmed}}`;
  }
  return trimmed;
}

/** Lists all current stashes with full commit SHAs and messages. */
async function listStashes(root: string, runner: GitRunner, ctx: Context): Promise<StashRef[]> {
  const res = await runner.exec(
    ['stash', 'list', `--format=${STASH_LIST_FORMAT}`],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    return [];
  }
  return parseStashList(res.stdout);
}

/** Performs stash push, pop, apply, drop, or clear with recovery pins (`git_stash`). */
export async function stashOperation(
  repo: ResolvedRepo,
  input: StashOperationInput,
  ctx: Context,
): Promise<StashOperationResult> {
  const rawRecord = input as unknown as Record<string, unknown>;
  switch (input.mode) {
    case 'push':
      assertMultiModeFields(
        'push',
        rawRecord,
        [],
        ['path', 'mode', 'message', 'includeUntracked', 'keepIndex', 'paths'],
      );
      break;
    case 'pop':
    case 'apply':
      assertMultiModeFields(input.mode, rawRecord, [], ['path', 'mode', 'stash', 'restoreIndex']);
      break;
    case 'drop':
      assertMultiModeFields('drop', rawRecord, [], ['path', 'mode', 'stash']);
      break;
    case 'clear':
      assertMultiModeFields('clear', rawRecord, [], ['path', 'mode']);
      break;
  }

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (input.mode === 'push') {
      if (input.paths && input.paths.length > 0) {
        await assertRepoFilePathsInsideBaseDir(repo.root, input.paths, ctx);
      }
      const args: string[] = ['stash', 'push'];
      if (input.includeUntracked) args.push('--include-untracked');
      if (input.keepIndex) args.push('--keep-index');
      if (input.message !== undefined) args.push('-m', input.message);
      if (input.paths && input.paths.length > 0) args.push('--', ...input.paths);

      const res = await runner.exec(args, { cwd: repo.root, isWrite: true }, ctx);
      if (res.stdout.toLowerCase().includes('no local changes to save')) {
        throw validationError('No local changes to stash.', {
          reason: 'no_local_changes',
        });
      }

      const [stashes, status] = await Promise.all([
        listStashes(repo.root, runner, ctx),
        getRepositoryStatus(repo, ctx),
      ]);
      const created = stashes[0];

      return {
        mode: 'push',
        ...(created !== undefined
          ? {
              stash: {
                selector: created.selector,
                hash: created.hash,
                message: created.message,
              },
            }
          : {}),
        nextToolSuggestions: [],
        status: toStatusCounts(status),
      };
    }

    if (input.mode === 'pop' || input.mode === 'apply') {
      const selector = normalizeStashSelector(input.stash);
      const stashes = await listStashes(repo.root, runner, ctx);
      const matched = stashes.find((s) => s.selector === selector || s.hash === selector);

      let stashHash: string;
      let stashMessage: string;
      let resolvedSelector: string;

      if (matched !== undefined) {
        stashHash = matched.hash;
        stashMessage = matched.message;
        resolvedSelector = matched.selector;
      } else if (input.mode === 'apply') {
        // `apply` also accepts a pinned recovery commit hash directly.
        const sha = await resolveRefSha(repo.root, `${selector}^{commit}`, ctx);
        if (sha === null) {
          throw notFound(`Stash entry "${selector}" was not found.`, {
            reason: 'stash_not_found',
            stash: selector,
          });
        }
        stashHash = sha;
        stashMessage = '';
        resolvedSelector = selector;
      } else {
        throw notFound(`Stash entry "${selector}" was not found.`, {
          reason: 'stash_not_found',
          stash: selector,
        });
      }

      const trackedPaths = await listDiffPaths(repo.root, `${stashHash}^1`, stashHash, runner, ctx);
      const untrackedParent = await resolveRefSha(repo.root, `${stashHash}^3`, ctx);
      const untrackedPaths =
        untrackedParent !== null
          ? await listTreePaths(repo.root, untrackedParent, runner, ctx)
          : [];
      const incomingPaths = [...new Set([...trackedPaths, ...untrackedPaths])];

      const recovery: RecoveryEntry[] = [];
      if (incomingPaths.length > 0) {
        const cap = await captureWorkingTreeAndPaths({
          root: repo.root,
          gitDir: repo.gitDir,
          tool: 'git_stash',
          mode: input.mode,
          includeTracked: false,
          incomingPaths,
          runner,
          ctx,
        });
        if (cap !== null) {
          recovery.push(cap);
        }
      }

      const applyArgs: string[] = ['stash', 'apply'];
      if (input.restoreIndex) applyArgs.push('--index');
      applyArgs.push(resolvedSelector);

      const applyRes = await runner.exec(
        applyArgs,
        { cwd: repo.root, isWrite: true, allowNonZeroExit: [1] },
        ctx,
      );

      const statusAfter = await getRepositoryStatus(repo, ctx);

      if (applyRes.exitCode !== 0) {
        if (statusAfter.conflicts.length > 0) {
          return {
            mode: input.mode,
            stash: { selector: resolvedSelector, hash: stashHash, message: stashMessage },
            conflicts: statusAfter.conflicts,
            nextToolSuggestions: buildSequencerSuggestions(
              'stash',
              statusAfter.conflicts,
              input.path,
            ),
            ...(recovery.length > 0 ? { recovery } : {}),
            status: toStatusCounts(statusAfter),
            conflictNotice:
              'Stash application produced conflicts; the stash entry was kept in the stash list.',
          };
        }

        const combined = redactCredentials(`${applyRes.stderr}\n${applyRes.stdout}`.trim());
        const lower = combined.toLowerCase();
        if (
          lower.includes('not a valid reference') ||
          lower.includes('does not exist') ||
          lower.includes('is not a stash-like commit')
        ) {
          throw notFound(`Stash entry "${resolvedSelector}" was not found: ${combined}`, {
            reason: 'stash_not_found',
            stash: resolvedSelector,
          });
        }
        throw classifyGitStderr(applyRes.stderr || applyRes.stdout, {
          command: 'stash',
          cwd: repo.root,
          exitCode: applyRes.exitCode,
        });
      }

      if (input.mode === 'pop') {
        const stashPin = await captureRef({
          root: repo.root,
          tool: 'git_stash',
          kind: 'stash',
          hash: stashHash,
          runner,
          ctx,
        });
        recovery.push(stashPin);
        await runner.exec(
          ['stash', 'drop', resolvedSelector],
          { cwd: repo.root, isWrite: true },
          ctx,
        );

        return {
          mode: 'pop',
          stash: { selector: resolvedSelector, hash: stashHash, message: stashMessage },
          dropped: [{ selector: resolvedSelector, hash: stashHash }],
          recovery,
          nextToolSuggestions: [],
          status: toStatusCounts(statusAfter),
        };
      }

      return {
        mode: 'apply',
        stash: { selector: resolvedSelector, hash: stashHash, message: stashMessage },
        ...(recovery.length > 0 ? { recovery } : {}),
        nextToolSuggestions: [],
        status: toStatusCounts(statusAfter),
      };
    }

    if (input.mode === 'drop') {
      const selector = normalizeStashSelector(input.stash);
      const stashes = await listStashes(repo.root, runner, ctx);
      const matched = stashes.find((s) => s.selector === selector || s.hash === selector);
      if (matched === undefined) {
        throw notFound(`Stash entry "${selector}" was not found.`, {
          reason: 'stash_not_found',
          stash: selector,
        });
      }

      const pin = await captureRef({
        root: repo.root,
        tool: 'git_stash',
        kind: 'stash',
        hash: matched.hash,
        runner,
        ctx,
      });

      await runner.exec(
        ['stash', 'drop', matched.selector],
        { cwd: repo.root, isWrite: true },
        ctx,
      );
      const statusAfter = await getRepositoryStatus(repo, ctx);

      return {
        mode: 'drop',
        dropped: [{ selector: matched.selector, hash: matched.hash }],
        recovery: [pin],
        nextToolSuggestions: [],
        status: toStatusCounts(statusAfter),
      };
    }

    // mode === 'clear'
    const stashes = await listStashes(repo.root, runner, ctx);
    const recovery: RecoveryEntry[] = [];
    for (const s of stashes) {
      const pin = await captureRef({
        root: repo.root,
        tool: 'git_stash',
        kind: 'stash',
        hash: s.hash,
        runner,
        ctx,
      });
      recovery.push(pin);
    }

    if (stashes.length > 0) {
      await runner.exec(['stash', 'clear'], { cwd: repo.root, isWrite: true }, ctx);
    }

    const statusAfter = await getRepositoryStatus(repo, ctx);
    return {
      mode: 'clear',
      dropped: stashes.map((s) => ({ selector: s.selector, hash: s.hash })),
      ...(recovery.length > 0 ? { recovery } : {}),
      nextToolSuggestions: [],
      status: toStatusCounts(statusAfter),
    };
  });
}

// ============================================================================
// git_clean
// ============================================================================

export interface CleanRepositoryInput {
  confirmed?: boolean;
  directories?: boolean;
  ignored?: boolean;
  paths?: string[];
  preview?: boolean;
}

/** Previews or permanently deletes untracked files/directories (`git_clean`). */
export async function cleanRepository(
  repo: ResolvedRepo,
  input: CleanRepositoryInput,
  ctx: Context,
): Promise<CleanResult> {
  const preview = input.preview ?? true;
  const directories = input.directories ?? false;
  const ignored = input.ignored ?? false;

  if (input.paths && input.paths.length > 0) {
    await assertRepoFilePathsInsideBaseDir(repo.root, input.paths, ctx);
  }

  const runner = getGitRunner();
  const buildCleanArgs = (dryRun: boolean): string[] => {
    const args: string[] = ['clean', dryRun ? '-n' : '-f'];
    if (directories) args.push('-d');
    if (ignored) args.push('-x');
    if (input.paths && input.paths.length > 0) {
      // NEVER pass `--end-of-options` before `--` on `git clean`.
      args.push('--', ...input.paths);
    }
    return args;
  };

  if (preview) {
    const res = await runner.exec(buildCleanArgs(true), { cwd: repo.root, isWrite: false }, ctx);
    return parseCleanOutput(res.stdout, true);
  }

  return withRepoWriteLock(repo.root, async () => {
    const previewRes = await runner.exec(
      buildCleanArgs(true),
      { cwd: repo.root, isWrite: false },
      ctx,
    );
    const previewParsed = parseCleanOutput(previewRes.stdout, true);
    const sortedFiles = [...previewParsed.files].sort();
    const sortedDirs = [...previewParsed.directories].sort();
    const serializedPaths = JSON.stringify(input.paths ?? null);
    const previewDigest = createHash('sha256')
      .update(
        JSON.stringify({
          directories: sortedDirs,
          files: sortedFiles,
          paths: input.paths ?? null,
        }),
      )
      .digest('hex');

    const pathScope = input.paths && input.paths.length > 0 ? input.paths.join(', ') : '<all>';
    const targetKey = `${repo.root}|d=${String(directories)}|x=${String(ignored)}|paths=${serializedPaths}|digest=${previewDigest}`;
    const cliFlags = `-f${directories ? 'd' : ''}${ignored ? 'x' : ''}`;
    const cliPaths =
      input.paths && input.paths.length > 0
        ? ` -- ${input.paths.map(posixShellQuote).join(' ')}`
        : '';
    const allEntries = [...sortedFiles, ...sortedDirs.map((dir) => `${dir}/`)];
    const sample = allEntries.slice(0, 5);
    const sampleSuffix =
      sample.length > 0
        ? ` Sample: ${sample.join(', ')}${allEntries.length > sample.length ? `, (+${allEntries.length - sample.length} more)` : ''}.`
        : '';

    await requireDestructiveConfirmation(ctx, {
      operation: 'git_clean',
      target: targetKey,
      ...(input.confirmed !== undefined ? { confirmed: input.confirmed } : {}),
      message: `Permanently delete ${sortedFiles.length} file(s) and ${sortedDirs.length} directory(ies)${ignored ? ' (including ignored files)' : ''} in ${repo.root} (paths: ${pathScope})?${sampleSuffix} Removed files cannot be recovered.`,
      notConfirmedMessage:
        'Removing untracked files is irreversible; review git_clean with preview: true first, then pass preview: false with confirmed: true.',
      declinedMessage: 'User declined irreversible git_clean deletion; no files were removed.',
      fallbackHint: `Run manually: git -C ${posixShellQuote(repo.root)} clean ${cliFlags}${cliPaths}`,
    });

    const res = await runner.exec(buildCleanArgs(false), { cwd: repo.root, isWrite: true }, ctx);
    return parseCleanOutput(res.stdout, false);
  });
}

// ============================================================================
// git_switch
// ============================================================================

export interface SwitchBranchInput {
  create?: boolean;
  detach?: boolean;
  startPoint?: string;
  target: string;
  track?: boolean;
}

export interface SwitchBranchResult {
  branch: string | null;
  created: boolean;
  head: string;
  previousBranch?: string;
  recovery?: RecoveryEntry[];
  snapshot: {
    isClean: boolean;
    recentCommits: RepoSnapshot['recentCommits'];
    stagedCount: number;
    unstagedCount: number;
  };
  upstream?: string;
}

/** Switches branches or detaches HEAD without force, capturing at-risk untracked/ignored files (`git_switch`). */
export async function switchBranch(
  repo: ResolvedRepo,
  input: SwitchBranchInput,
  ctx: Context,
): Promise<SwitchBranchResult> {
  const create = input.create ?? false;
  const detach = input.detach ?? false;

  if (create && detach) {
    throw validationError('Cannot combine create and detach in git_switch.', {
      reason: 'invalid_combination',
      fields: ['create', 'detach'],
    });
  }

  if (!create && (input.startPoint !== undefined || input.track !== undefined)) {
    const invalidFields = [
      ...(input.startPoint !== undefined ? ['startPoint'] : []),
      ...(input.track !== undefined ? ['track'] : []),
    ];
    throw validationError(`Field(s) ${invalidFields.join(', ')} only apply when create is true.`, {
      reason: 'invalid_combination',
      fields: invalidFields,
    });
  }

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const statusBefore = await getRepositoryStatus(repo, ctx);
    if (statusBefore.operation !== undefined) {
      throw conflict(
        `Cannot switch branches while a ${statusBefore.operation.kind} is in progress.`,
        {
          reason: 'operation_in_progress',
          operation: statusBefore.operation.kind,
        },
      );
    }

    if (create) {
      const existing = await resolveRefSha(repo.root, `refs/heads/${input.target}`, ctx);
      if (existing !== null) {
        throw conflict(`Branch "${input.target}" already exists.`, {
          reason: 'branch_exists',
          branch: input.target,
        });
      }
    }

    // Resolve target commit SHA to probe at-risk untracked/ignored files that switch would overwrite.
    let targetCommitSha: string | null = null;
    if (create) {
      if (input.startPoint !== undefined) {
        targetCommitSha = await resolveRefSha(repo.root, `${input.startPoint}^{commit}`, ctx);
      }
    } else if (detach) {
      targetCommitSha = await resolveRefSha(repo.root, `${input.target}^{commit}`, ctx);
    } else {
      targetCommitSha =
        (await resolveRefSha(repo.root, `refs/heads/${input.target}^{commit}`, ctx)) ??
        (await resolveRefSha(repo.root, `${input.target}^{commit}`, ctx));
      if (targetCommitSha === null) {
        const remoteGuess = await runner.exec(
          ['for-each-ref', '--format=%(objectname)', `refs/remotes/*/${input.target}`],
          { cwd: repo.root, allowNonZeroExit: [1, 128] },
          ctx,
        );
        const firstLine = remoteGuess.stdout.trim().split(/\r?\n/)[0]?.trim();
        if (firstLine && firstLine.length > 0) {
          targetCommitSha = firstLine;
        }
      }
    }

    let recovery: RecoveryEntry[] | undefined;
    if (
      targetCommitSha !== null &&
      statusBefore.head !== null &&
      targetCommitSha !== statusBefore.head
    ) {
      const incomingPaths = await listDiffPaths(
        repo.root,
        statusBefore.head,
        targetCommitSha,
        runner,
        ctx,
      );
      if (incomingPaths.length > 0) {
        const cap = await captureWorkingTreeAndPaths({
          root: repo.root,
          gitDir: repo.gitDir,
          tool: 'git_switch',
          mode: create ? 'create' : detach ? 'detach' : 'switch',
          includeTracked: false,
          incomingPaths,
          runner,
          ctx,
        });
        if (cap !== null) {
          recovery = [cap];
        }
      }
    }

    const args: string[] = ['switch'];
    if (create) {
      args.push('--create', input.target);
      if (input.track === true) args.push('--track');
      if (input.track === false) args.push('--no-track');
      if (input.startPoint !== undefined) {
        args.push('--end-of-options', input.startPoint);
      }
    } else {
      if (detach) args.push('--detach');
      args.push('--end-of-options', input.target);
    }

    const res = await runner.exec(
      args,
      { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
      ctx,
    );

    if (res.exitCode !== 0) {
      const stderr = redactCredentials(res.stderr.trim());
      const lower = stderr.toLowerCase();
      if (lower.includes('already exists')) {
        throw conflict(`Branch "${input.target}" already exists: ${stderr}`, {
          reason: 'branch_exists',
          branch: input.target,
          stderr,
        });
      }
      if (
        lower.includes('invalid reference:') ||
        lower.includes('not a commit') ||
        lower.includes('not a valid object name') ||
        lower.includes('cannot guess') ||
        lower.includes('did not match any')
      ) {
        throw notFound(`Target branch or ref "${input.target}" was not found: ${stderr}`, {
          reason: 'branch_not_found',
          target: input.target,
          stderr,
        });
      }
      throw classifyGitStderr(res.stderr, {
        command: 'switch',
        cwd: repo.root,
        exitCode: res.exitCode,
      });
    }

    const [statusAfter, recentCommits] = await Promise.all([
      getRepositoryStatus(repo, ctx),
      getRecentCommits(repo.root, 3, ctx),
    ]);

    return {
      branch: statusAfter.branch,
      head: statusAfter.head ?? '',
      ...(statusBefore.branch !== null ? { previousBranch: statusBefore.branch } : {}),
      created: create,
      ...(statusAfter.upstream !== undefined ? { upstream: statusAfter.upstream } : {}),
      snapshot: {
        isClean: statusAfter.isClean,
        stagedCount: statusAfter.staged.length,
        unstagedCount: statusAfter.unstaged.length,
        recentCommits,
      },
      ...(recovery !== undefined ? { recovery } : {}),
    };
  });
}

// ============================================================================
// git_branch
// ============================================================================

export type BranchMode = 'create' | 'delete' | 'rename';

export interface ManageBranchInput {
  force?: boolean;
  mode: BranchMode;
  name?: string;
  newName?: string;
  path?: string;
  startPoint?: string;
}

export interface ManageBranchResult {
  branch: { head: string; name: string };
  mode: BranchMode;
  previousHead?: string;
  recovery?: RecoveryEntry[];
  renamedFrom?: string;
}

/** Creates, deletes, or renames local branches with pre-overwrite/delete recovery pins (`git_branch`). */
export async function manageBranch(
  repo: ResolvedRepo,
  input: ManageBranchInput,
  ctx: Context,
): Promise<ManageBranchResult> {
  const rawRecord = input as unknown as Record<string, unknown>;
  switch (input.mode) {
    case 'create':
      assertMultiModeFields(
        'create',
        rawRecord,
        ['name'],
        ['path', 'mode', 'name', 'startPoint', 'force'],
      );
      break;
    case 'delete':
      assertMultiModeFields('delete', rawRecord, ['name'], ['path', 'mode', 'name', 'force']);
      break;
    case 'rename':
      assertMultiModeFields(
        'rename',
        rawRecord,
        ['newName'],
        ['path', 'mode', 'name', 'newName', 'force'],
      );
      break;
  }

  const force = input.force ?? false;
  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (input.mode === 'create') {
      const name = input.name ?? '';
      const existingSha = await resolveRefSha(repo.root, `refs/heads/${name}`, ctx);
      if (existingSha !== null && !force) {
        throw conflict(`Branch "${name}" already exists.`, {
          reason: 'branch_exists',
          branch: name,
        });
      }

      if (input.startPoint !== undefined) {
        const startSha = await resolveRefSha(repo.root, `${input.startPoint}^{commit}`, ctx);
        if (startSha === null) {
          throw notFound(`Start point "${input.startPoint}" was not found.`, {
            reason: 'branch_not_found',
            ref: input.startPoint,
          });
        }
      }

      let recovery: RecoveryEntry[] | undefined;
      let previousHead: string | undefined;
      if (existingSha !== null && force) {
        const pin = await captureRef({
          root: repo.root,
          tool: 'git_branch',
          kind: 'tip',
          hash: existingSha,
          runner,
          ctx,
        });
        recovery = [pin];
        previousHead = existingSha;
      }

      const args: string[] = ['branch'];
      if (force) args.push('--force');
      args.push('--end-of-options', name);
      if (input.startPoint !== undefined) args.push(input.startPoint);

      const res = await runner.exec(
        args,
        { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (res.exitCode !== 0) {
        const stderr = redactCredentials(res.stderr.trim());
        const lower = stderr.toLowerCase();
        if (lower.includes('already exists')) {
          throw conflict(`Branch "${name}" already exists: ${stderr}`, {
            reason: 'branch_exists',
            branch: name,
            stderr,
          });
        }
        if (lower.includes('not a valid object name') || lower.includes('not a valid commit')) {
          throw notFound(`Could not resolve start point for branch "${name}": ${stderr}`, {
            reason: 'branch_not_found',
            stderr,
          });
        }
        throw classifyGitStderr(res.stderr, {
          command: 'branch',
          cwd: repo.root,
          exitCode: res.exitCode,
        });
      }

      const head = (await resolveRefSha(repo.root, `refs/heads/${name}`, ctx)) ?? '';
      return {
        mode: 'create',
        branch: { name, head },
        ...(previousHead !== undefined ? { previousHead } : {}),
        ...(recovery !== undefined ? { recovery } : {}),
      };
    }

    if (input.mode === 'delete') {
      const name = input.name ?? '';
      const existingSha = await resolveRefSha(repo.root, `refs/heads/${name}`, ctx);
      if (existingSha === null) {
        throw notFound(`Branch "${name}" was not found.`, {
          reason: 'branch_not_found',
          branch: name,
        });
      }

      const currentRes = await runner.exec(
        ['symbolic-ref', '--short', 'HEAD'],
        { cwd: repo.root, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (currentRes.exitCode === 0 && currentRes.stdout.trim() === name) {
        throw conflict(`Cannot delete branch "${name}" because it is currently checked out.`, {
          reason: 'branch_checked_out',
          branch: name,
        });
      }

      const pin = await captureRef({
        root: repo.root,
        tool: 'git_branch',
        kind: 'tip',
        hash: existingSha,
        runner,
        ctx,
      });

      const res = await runner.exec(
        ['branch', force ? '-D' : '-d', '--end-of-options', name],
        { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (res.exitCode !== 0) {
        const stderr = redactCredentials(res.stderr.trim());
        const lower = stderr.toLowerCase();
        if (lower.includes('not fully merged')) {
          throw conflict(`Branch "${name}" is not fully merged: ${stderr}`, {
            reason: 'branch_not_merged',
            branch: name,
            stderr,
          });
        }
        if (lower.includes('checked out at') || lower.includes('used by worktree')) {
          throw conflict(`Cannot delete branch "${name}" because it is checked out: ${stderr}`, {
            reason: 'branch_checked_out',
            branch: name,
            stderr,
          });
        }
        if (lower.includes('not found')) {
          throw notFound(`Branch "${name}" was not found: ${stderr}`, {
            reason: 'branch_not_found',
            branch: name,
            stderr,
          });
        }
        throw classifyGitStderr(res.stderr, {
          command: 'branch',
          cwd: repo.root,
          exitCode: res.exitCode,
        });
      }

      return {
        mode: 'delete',
        branch: { name, head: existingSha },
        previousHead: existingSha,
        recovery: [pin],
      };
    }

    // mode === 'rename'
    const newName = input.newName ?? '';
    let sourceName = input.name;
    if (sourceName === undefined) {
      const currentRes = await runner.exec(
        ['symbolic-ref', '--short', 'HEAD'],
        { cwd: repo.root, allowNonZeroExit: [1, 128] },
        ctx,
      );
      const current = currentRes.exitCode === 0 ? currentRes.stdout.trim() : '';
      if (current.length === 0) {
        throw notFound('Cannot rename current branch because HEAD is detached.', {
          reason: 'branch_not_found',
        });
      }
      sourceName = current;
    }

    const sourceSha = await resolveRefSha(repo.root, `refs/heads/${sourceName}`, ctx);
    if (sourceSha === null) {
      throw notFound(`Branch "${sourceName}" was not found.`, {
        reason: 'branch_not_found',
        branch: sourceName,
      });
    }

    let previousHead: string | undefined;
    let recovery: RecoveryEntry[] | undefined;

    if (newName !== sourceName) {
      const targetExistingSha = await resolveRefSha(repo.root, `refs/heads/${newName}`, ctx);
      if (targetExistingSha !== null) {
        if (!force) {
          throw conflict(`Branch "${newName}" already exists.`, {
            reason: 'branch_exists',
            branch: newName,
          });
        }
        const pin = await captureRef({
          root: repo.root,
          tool: 'git_branch',
          kind: 'tip',
          hash: targetExistingSha,
          runner,
          ctx,
        });
        previousHead = targetExistingSha;
        recovery = [pin];
      }
    }

    const res = await runner.exec(
      ['branch', force ? '-M' : '-m', '--end-of-options', sourceName, newName],
      { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
      ctx,
    );
    if (res.exitCode !== 0) {
      const stderr = redactCredentials(res.stderr.trim());
      const lower = stderr.toLowerCase();
      if (lower.includes('already exists')) {
        throw conflict(`Branch "${newName}" already exists: ${stderr}`, {
          reason: 'branch_exists',
          branch: newName,
          stderr,
        });
      }
      if (lower.includes('no branch named')) {
        throw notFound(`Branch "${sourceName}" was not found: ${stderr}`, {
          reason: 'branch_not_found',
          branch: sourceName,
          stderr,
        });
      }
      throw classifyGitStderr(res.stderr, {
        command: 'branch',
        cwd: repo.root,
        exitCode: res.exitCode,
      });
    }

    const head = (await resolveRefSha(repo.root, `refs/heads/${newName}`, ctx)) ?? sourceSha;
    return {
      mode: 'rename',
      branch: { name: newName, head },
      renamedFrom: sourceName,
      ...(previousHead !== undefined ? { previousHead } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
    };
  });
}

// ============================================================================
// git_tag
// ============================================================================

export type TagMode = 'create' | 'delete';

export interface ManageTagInput {
  force?: boolean;
  message?: string;
  mode: TagMode;
  name: string;
  path?: string;
  target?: string;
}

export interface ManageTagResult {
  mode: TagMode;
  previousTarget?: string;
  recovery?: RecoveryEntry[];
  signingWarning?: string;
  tag: {
    annotated: boolean;
    name: string;
    signed: boolean;
    target: string;
  };
}

/** Creates or deletes tags with signing policy, fallback, signature read-back, and recovery pins (`git_tag`). */
export async function manageTag(
  repo: ResolvedRepo,
  input: ManageTagInput,
  ctx: Context,
): Promise<ManageTagResult> {
  const rawRecord = input as unknown as Record<string, unknown>;
  switch (input.mode) {
    case 'create':
      assertMultiModeFields(
        'create',
        rawRecord,
        ['name'],
        ['path', 'mode', 'name', 'target', 'message', 'force'],
      );
      break;
    case 'delete':
      assertMultiModeFields('delete', rawRecord, ['name'], ['path', 'mode', 'name']);
      break;
  }

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (input.mode === 'delete') {
      const existingTagSha = await resolveRefSha(repo.root, `refs/tags/${input.name}`, ctx);
      if (existingTagSha === null) {
        throw notFound(`Tag "${input.name}" was not found.`, {
          reason: 'tag_not_found',
          tag: input.name,
        });
      }

      const [tagTypeRes, wasSigned] = await Promise.all([
        runner.exec(
          ['cat-file', '-t', '--end-of-options', existingTagSha],
          { cwd: repo.root, allowNonZeroExit: [1, 128] },
          ctx,
        ),
        readTagSigned(repo.root, `refs/tags/${input.name}`, runner, ctx),
      ]);
      const wasAnnotated = tagTypeRes.exitCode === 0 && tagTypeRes.stdout.trim() === 'tag';

      const pin = await captureRef({
        root: repo.root,
        tool: 'git_tag',
        kind: 'tag',
        hash: existingTagSha,
        runner,
        ctx,
      });

      await runner.exec(
        ['tag', '-d', '--end-of-options', input.name],
        { cwd: repo.root, isWrite: true },
        ctx,
      );

      return {
        mode: 'delete',
        tag: {
          name: input.name,
          target: existingTagSha,
          annotated: wasAnnotated,
          signed: wasSigned,
        },
        previousTarget: existingTagSha,
        recovery: [pin],
      };
    }

    // mode === 'create'
    const force = input.force ?? false;
    const targetRef = input.target ?? 'HEAD';

    const existingTagSha = await resolveRefSha(repo.root, `refs/tags/${input.name}`, ctx);
    if (existingTagSha !== null && !force) {
      throw conflict(`Tag "${input.name}" already exists.`, {
        reason: 'tag_exists',
        tag: input.name,
      });
    }

    const resolvedTarget = await resolveRefSha(repo.root, `${targetRef}^{}`, ctx);
    if (resolvedTarget === null) {
      throw notFound(`Tag target "${targetRef}" could not be resolved.`, {
        reason: 'ref_not_found',
        ref: targetRef,
      });
    }

    let previousTarget: string | undefined;
    let recovery: RecoveryEntry[] | undefined;
    if (existingTagSha !== null && force) {
      const pin = await captureRef({
        root: repo.root,
        tool: 'git_tag',
        kind: 'tag',
        hash: existingTagSha,
        runner,
        ctx,
      });
      previousTarget = existingTagSha;
      recovery = [pin];
    }

    const willSignByConfig = await checkTagNeedsMessageForSigning(repo.root, runner, ctx);
    const normalizedMessage =
      input.message !== undefined ? normalizeCommitMessage(input.message) : undefined;

    const executeTag = (msgFilePath?: string) =>
      runWithSigningFallback({
        kind: 'tag',
        phase: 'start',
        ctx,
        run: async (signingFlags) => {
          const isExplicitNoSign = signingFlags.includes('--no-sign');
          const isSigningAttempt =
            !isExplicitNoSign && (signingFlags.includes('-s') || willSignByConfig);

          const args: string[] = ['tag'];
          if (force) args.push('-f');

          if (msgFilePath !== undefined) {
            if (!signingFlags.includes('-s')) {
              args.push('-a');
            }
            args.push(...signingFlags, '-F', msgFilePath);
          } else if (isSigningAttempt) {
            args.push(...signingFlags, `--message=${input.name}`);
          } else {
            args.push(...signingFlags);
          }

          args.push('--end-of-options', input.name, targetRef);

          const res = await runner.exec(
            args,
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
            ctx,
          );
          if (res.exitCode !== 0) {
            const stderr = redactCredentials(res.stderr.trim());
            const lower = stderr.toLowerCase();
            if (isSigningFailureStderr(res.stderr)) {
              throw configurationError(`git tag failed to sign: ${stderr}`, {
                reason: 'signing_failed',
                stderr,
              });
            }
            if (lower.includes('already exists')) {
              throw conflict(`Tag "${input.name}" already exists: ${stderr}`, {
                reason: 'tag_exists',
                tag: input.name,
                stderr,
              });
            }
            throw classifyGitStderr(res.stderr, {
              command: 'tag',
              cwd: repo.root,
              exitCode: res.exitCode,
            });
          }
          return res;
        },
      });

    const { signingWarning } =
      normalizedMessage !== undefined
        ? await withPrivateTempMessageFile(normalizedMessage, (filePath) => executeTag(filePath))
        : await executeTag();

    const [tagTypeRes, signed, peeledTarget] = await Promise.all([
      runner.exec(
        ['cat-file', '-t', '--end-of-options', `refs/tags/${input.name}`],
        { cwd: repo.root },
        ctx,
      ),
      readTagSigned(repo.root, `refs/tags/${input.name}`, runner, ctx),
      resolveRefSha(repo.root, `refs/tags/${input.name}^{}`, ctx),
    ]);

    return {
      mode: 'create',
      tag: {
        name: input.name,
        target: peeledTarget ?? resolvedTarget,
        annotated: tagTypeRes.stdout.trim() === 'tag',
        signed,
      },
      ...(signingWarning !== undefined ? { signingWarning } : {}),
      ...(previousTarget !== undefined ? { previousTarget } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
    };
  });
}
