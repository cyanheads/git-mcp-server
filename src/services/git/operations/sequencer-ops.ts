/**
 * @fileoverview Sequencer domain operations for `git-mcp-server`: `git_merge`,
 * `git_rebase` (including declarative interactive `plan` compilation via
 * server-generated temp files and `GIT_SEQUENCE_EDITOR`), `git_cherry_pick`,
 * and `git_revert`. Conflicts are returned as structured results with
 * pre-filled `nextToolSuggestions`, never thrown as errors.
 * @module services/git/operations/sequencer-ops
 */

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
import { getServerConfig } from '@/config/server-config.js';
import {
  classifyGitStderr,
  type GitRunner,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../git-runner.js';
import {
  detectInProgressOperation,
  mergeDiffStats,
  parseMergeTreeOutput,
  parseNameStatusZ,
  parseNumstatZ,
} from '../parsers/index.js';
import { captureRef, captureWorkingTreeAndPaths } from '../recovery.js';
import {
  isSigningFailureStderr,
  readCommitSigned,
  readCommitsAllSigned,
  runWithSigningFallback,
} from '../signing.js';
import type {
  ConflictEntry,
  ConflictKind,
  DiffFileStat,
  RecoveryEntry,
  ResolvedRepo,
} from '../types.js';
import {
  listDiffPaths,
  normalizeCommitMessage,
  withPrivateTempMessageFile,
} from './local-write-ops.js';
import {
  assertMultiModeFields,
  buildSequencerSuggestions,
  getHeadSha,
  getRepositoryStatus,
  type NextToolSuggestion,
  posixShellQuote,
  resolveRefSha,
} from './shared-ops.js';

const REBASE_TMP_ROOT_NAME = 'git-mcp-server-rebase-tmp';
const REBASE_TMP_PREFIX = 'git-mcp-server-rebase-';
const REBASE_TMP_POINTER_FILE = 'git-mcp-server-rebase-tmpdir';

/** Rejects any path containing CR/LF before it is embedded in a rebase todo or shell command. */
function assertNoNewlinesInPath(filePath: string, label: string): void {
  if (/[\r\n]/.test(filePath)) {
    throw validationError(
      `Cannot build rebase plan because ${label} contains newline characters.`,
      { reason: 'invalid_plan' },
    );
  }
}

/** Reads a trimmed marker file inside `gitDir`, returning `null` if absent. */
async function readGitDirMarker(gitDir: string, relativePath: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(path.join(gitDir, relativePath), 'utf8');
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/** Computes file stats between two commits (or staged diff when `stagedOnly` is true). */
async function readRangeDiffFiles(
  root: string,
  runner: GitRunner,
  ctx: Context,
  options: { stagedOnly: true } | { fromRef: string; stagedOnly?: false; toRef: string },
): Promise<DiffFileStat[]> {
  const numstatArgs = options.stagedOnly
    ? ['diff', '--staged', '--numstat', '-z', '-M']
    : ['diff', '--numstat', '-z', '-M', '--end-of-options', options.fromRef, options.toRef];
  const nameStatusArgs = options.stagedOnly
    ? ['diff', '--staged', '--name-status', '-z', '-M']
    : ['diff', '--name-status', '-z', '-M', '--end-of-options', options.fromRef, options.toRef];

  const [numstatRes, nameStatusRes] = await Promise.all([
    runner.exec(numstatArgs, { cwd: root, allowNonZeroExit: [1, 128] }, ctx),
    runner.exec(nameStatusArgs, { cwd: root, allowNonZeroExit: [1, 128] }, ctx),
  ]);

  const numstat = numstatRes.exitCode === 0 ? parseNumstatZ(numstatRes.stdout) : [];
  const nameStatus = nameStatusRes.exitCode === 0 ? parseNameStatusZ(nameStatusRes.stdout) : [];
  return mergeDiffStats(numstat, nameStatus).files;
}

/** Lists commit SHAs in chronological order for `fromRef..toRef`. */
async function listCommitsBetween(
  root: string,
  fromRef: string,
  toRef: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const res = await runner.exec(
    ['rev-list', '--reverse', '--end-of-options', `${fromRef}..${toRef}`],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.trim().length === 0) {
    return [];
  }
  return res.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Cleans up any server-owned rebase temp directory tracked by `gitDir`. */
async function cleanupRebaseTempDir(gitDir: string): Promise<void> {
  const pointerPath = path.join(gitDir, REBASE_TMP_POINTER_FILE);
  try {
    const tracked = (await fs.readFile(pointerPath, 'utf8')).trim();
    if (tracked.length > 0 && path.basename(tracked).startsWith(REBASE_TMP_PREFIX)) {
      const tmpReal = await fs.realpath(os.tmpdir()).catch(() => path.resolve(os.tmpdir()));
      const trackedReal = await fs.realpath(tracked).catch(() => path.resolve(tracked));
      const rel = path.relative(tmpReal, trackedReal);
      if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        await fs.rm(trackedReal, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    // Pointer absent or already removed.
  }
  await fs.rm(pointerPath, { force: true }).catch(() => {});
  // Also remove any legacy in-gitDir temp directory from prior versions.
  await fs
    .rm(path.join(gitDir, REBASE_TMP_ROOT_NAME), { recursive: true, force: true })
    .catch(() => {});
}

// ============================================================================
// git_merge
// ============================================================================

export type MergeMode = 'start' | 'continue' | 'abort';
export type MergeFastForward = 'allow' | 'only' | 'never';
export type MergeStrategy = 'ort' | 'recursive' | 'octopus' | 'ours' | 'subtree';
export type MergeStrategyOption = 'ours' | 'theirs';

export interface MergeOperationInput {
  fastForward?: MergeFastForward;
  message?: string;
  mode?: MergeMode;
  path?: string;
  preview?: boolean;
  ref?: string;
  squash?: boolean;
  strategy?: MergeStrategy;
  strategyOption?: MergeStrategyOption;
}

export interface MergeConflictOutput {
  kind?: ConflictKind;
  path: string;
}

export interface MergeOperationResult {
  conflicts?: MergeConflictOutput[];
  files?: DiffFileStat[];
  head: string;
  mergeCommit?: string;
  nextToolSuggestions: NextToolSuggestion[];
  previousHead: string;
  recovery?: RecoveryEntry[];
  result:
    | 'preview'
    | 'up-to-date'
    | 'fast-forward'
    | 'merged'
    | 'squashed'
    | 'conflicts'
    | 'continued'
    | 'aborted';
  signed?: boolean;
  signingWarning?: string;
  wouldConflict?: boolean;
}

/** Performs merge preview, start, continue, or abort (`git_merge`). */
export async function mergeOperation(
  repo: ResolvedRepo,
  input: MergeOperationInput,
  ctx: Context,
): Promise<MergeOperationResult> {
  const mode: MergeMode = input.mode ?? 'start';
  const rawRecord = input as unknown as Record<string, unknown>;

  if (mode === 'start') {
    assertMultiModeFields(
      'start',
      rawRecord,
      ['ref'],
      [
        'path',
        'mode',
        'ref',
        'preview',
        'fastForward',
        'squash',
        'message',
        'strategy',
        'strategyOption',
      ],
    );
  } else {
    assertMultiModeFields(mode, rawRecord, [], ['path', 'mode']);
  }

  const runner = getGitRunner();

  // Read-only merge preview does not require the repository write lock.
  if (mode === 'start' && input.preview === true) {
    if (!runner.getVersion().hasMergeTreeWriteTree) {
      throw configurationError(
        'Merge preview requires git >= 2.38 (for git merge-tree --write-tree).',
        { reason: 'git_version_unsupported' },
      );
    }

    const ref = input.ref ?? '';
    const [previousHead, refSha] = await Promise.all([
      getHeadSha(repo.root, ctx),
      resolveRefSha(repo.root, `${ref}^{commit}`, ctx),
    ]);

    if (refSha === null) {
      throw notFound(`Merge target "${ref}" could not be resolved.`, {
        reason: 'ref_not_found',
        ref,
      });
    }

    if (previousHead === null) {
      throw notFound('Cannot preview merge on a repository with no commits yet.', {
        reason: 'ref_not_found',
      });
    }

    const res = await runner.exec(
      ['merge-tree', '--write-tree', '--name-only', '-z', '--end-of-options', 'HEAD', refSha],
      { cwd: repo.root, allowNonZeroExit: [1] },
      ctx,
    );

    const parsed = parseMergeTreeOutput(res.stdout, res.exitCode);
    const conflicts: MergeConflictOutput[] = parsed.conflicts.map((p) => ({ path: p }));
    const nextToolSuggestions: NextToolSuggestion[] =
      !parsed.wouldConflict && !getServerConfig().readOnly
        ? [
            {
              toolName: 'git_merge',
              reason: 'Run the merge now that preview showed no conflicts.',
              args: { ...(input.path !== undefined ? { path: input.path } : {}), ref },
            },
          ]
        : [];

    return {
      result: 'preview',
      head: previousHead,
      previousHead,
      wouldConflict: parsed.wouldConflict,
      ...(conflicts.length > 0 ? { conflicts } : {}),
      nextToolSuggestions,
    };
  }

  return await withRepoWriteLock(repo.root, async () => {
    const previousHead = (await getHeadSha(repo.root, ctx)) ?? '';

    if (mode === 'continue') {
      const op = await detectInProgressOperation(repo.gitDir);
      if (op?.kind !== 'merge') {
        throw validationError('No merge is currently in progress to continue.', {
          reason: 'no_operation_in_progress',
        });
      }

      const statusBefore = await getRepositoryStatus(repo, ctx);
      if (statusBefore.conflicts.length > 0) {
        throw conflict('Resolve and stage all conflicted files before continuing the merge.', {
          reason: 'unresolved_conflicts',
          paths: statusBefore.conflicts.map((c) => c.path),
        });
      }

      // `git merge --continue` accepts no signing flags, so run `git commit --no-edit` directly.
      const { signingWarning } = await runWithSigningFallback({
        kind: 'commit',
        phase: 'continue',
        allowContinueUnsignedRetry: true,
        ctx,
        run: async (signingFlags) => {
          const res = await runner.exec(
            ['commit', '--no-edit', ...signingFlags],
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1] },
            ctx,
          );
          if (res.exitCode !== 0) {
            if (isSigningFailureStderr(res.stderr)) {
              throw configurationError(
                `git commit failed to sign merge commit: ${redactCredentials(res.stderr.trim())}`,
                { reason: 'signing_failed', stderr: redactCredentials(res.stderr.trim()) },
              );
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

      const newHead = (await getHeadSha(repo.root, ctx)) ?? '';
      const [signed, files] = await Promise.all([
        newHead.length > 0
          ? readCommitSigned(repo.root, newHead, runner, ctx)
          : Promise.resolve(false),
        previousHead.length > 0 && newHead.length > 0
          ? readRangeDiffFiles(repo.root, runner, ctx, { fromRef: previousHead, toRef: newHead })
          : Promise.resolve([]),
      ]);

      return {
        result: 'continued',
        head: newHead,
        previousHead,
        ...(newHead.length > 0 ? { mergeCommit: newHead } : {}),
        files,
        signed,
        ...(signingWarning !== undefined ? { signingWarning } : {}),
        nextToolSuggestions: [],
      };
    }

    if (mode === 'abort') {
      const op = await detectInProgressOperation(repo.gitDir);
      if (op?.kind !== 'merge') {
        throw validationError('No merge is currently in progress to abort.', {
          reason: 'no_operation_in_progress',
        });
      }

      const mergeHead = await readGitDirMarker(repo.gitDir, 'MERGE_HEAD');
      const incomingPaths =
        mergeHead !== null && previousHead.length > 0
          ? await listDiffPaths(repo.root, previousHead, mergeHead, runner, ctx)
          : [];

      const cap = await captureWorkingTreeAndPaths({
        root: repo.root,
        gitDir: repo.gitDir,
        tool: 'git_merge',
        mode: 'abort',
        includeTracked: true,
        incomingPaths,
        runner,
        ctx,
      });

      await runner.exec(['merge', '--abort'], { cwd: repo.root, isWrite: true }, ctx);
      const headAfter = (await getHeadSha(repo.root, ctx)) ?? '';

      return {
        result: 'aborted',
        head: headAfter,
        previousHead,
        ...(cap !== null ? { recovery: [cap] } : {}),
        nextToolSuggestions: [],
      };
    }

    // mode === 'start' (mutating)
    const activeOp = await detectInProgressOperation(repo.gitDir);
    if (activeOp !== undefined) {
      throw conflict(`Cannot start a merge while a ${activeOp.kind} is already in progress.`, {
        reason: 'operation_in_progress',
        operation: activeOp.kind,
      });
    }

    const ref = input.ref ?? '';
    const refSha = await resolveRefSha(repo.root, `${ref}^{commit}`, ctx);
    if (refSha === null) {
      throw notFound(`Merge target "${ref}" could not be resolved.`, {
        reason: 'ref_not_found',
        ref,
      });
    }

    let recovery: RecoveryEntry[] | undefined;
    if (previousHead.length > 0) {
      const incomingPaths = await listDiffPaths(repo.root, previousHead, refSha, runner, ctx);
      if (incomingPaths.length > 0) {
        const cap = await captureWorkingTreeAndPaths({
          root: repo.root,
          gitDir: repo.gitDir,
          tool: 'git_merge',
          mode: 'start',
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

    const fastForward = input.fastForward ?? 'allow';
    const squash = input.squash ?? false;
    const ffFlag =
      fastForward === 'only' ? '--ff-only' : fastForward === 'never' ? '--no-ff' : '--ff';
    const normalizedMessage =
      input.message !== undefined ? normalizeCommitMessage(input.message) : undefined;

    const abortPartialMerge = async (): Promise<void> => {
      const partialOp = await detectInProgressOperation(repo.gitDir);
      if (partialOp?.kind === 'merge') {
        await runner.exec(
          ['merge', '--abort'],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );
      }
    };

    const executeMerge = (msgFilePath?: string) =>
      runWithSigningFallback({
        kind: 'commit',
        phase: 'start',
        abortPartial: abortPartialMerge,
        ctx,
        run: async (signingFlags) => {
          const args: string[] = ['merge', ffFlag];
          if (squash) args.push('--squash');
          if (msgFilePath !== undefined) {
            args.push('-F', msgFilePath);
          } else {
            args.push('--no-edit');
          }
          if (input.strategy !== undefined) args.push(`--strategy=${input.strategy}`);
          if (input.strategyOption !== undefined) {
            args.push(`--strategy-option=${input.strategyOption}`);
          }
          if (!squash) {
            args.push(...signingFlags);
          }
          args.push('--end-of-options', ref);

          const res = await runner.exec(
            args,
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
            ctx,
          );

          if (res.exitCode !== 0) {
            if (isSigningFailureStderr(res.stderr)) {
              throw configurationError(
                `git merge failed to sign merge commit: ${redactCredentials(res.stderr.trim())}`,
                { reason: 'signing_failed', stderr: redactCredentials(res.stderr.trim()) },
              );
            }
          }
          return res;
        },
      });

    const { result: mergeRes, signingWarning } =
      normalizedMessage !== undefined
        ? await withPrivateTempMessageFile(normalizedMessage, (filePath) => executeMerge(filePath))
        : await executeMerge();

    const statusAfter = await getRepositoryStatus(repo, ctx);
    const newHead = statusAfter.head ?? '';

    if (mergeRes.exitCode !== 0) {
      if (statusAfter.conflicts.length > 0) {
        return {
          result: 'conflicts',
          head: newHead,
          previousHead,
          conflicts: statusAfter.conflicts,
          ...(recovery !== undefined ? { recovery } : {}),
          nextToolSuggestions: buildSequencerSuggestions(
            'merge',
            statusAfter.conflicts,
            input.path,
          ),
        };
      }

      throw classifyGitStderr(mergeRes.stderr || mergeRes.stdout, {
        command: 'merge',
        cwd: repo.root,
        exitCode: mergeRes.exitCode,
      });
    }

    if (squash) {
      const files = await readRangeDiffFiles(repo.root, runner, ctx, { stagedOnly: true });
      return {
        result: 'squashed',
        head: newHead,
        previousHead,
        files,
        ...(recovery !== undefined ? { recovery } : {}),
        nextToolSuggestions: [],
      };
    }

    if (previousHead === newHead && mergeRes.stdout.toLowerCase().includes('already up to date')) {
      return {
        result: 'up-to-date',
        head: newHead,
        previousHead,
        ...(recovery !== undefined ? { recovery } : {}),
        nextToolSuggestions: [],
      };
    }

    const isFastForward =
      mergeRes.stdout.includes('Fast-forward') || (newHead === refSha && newHead !== previousHead);

    const files =
      previousHead.length > 0 && newHead.length > 0 && previousHead !== newHead
        ? await readRangeDiffFiles(repo.root, runner, ctx, {
            fromRef: previousHead,
            toRef: newHead,
          })
        : [];

    if (isFastForward) {
      return {
        result: 'fast-forward',
        head: newHead,
        previousHead,
        files,
        ...(recovery !== undefined ? { recovery } : {}),
        nextToolSuggestions: [],
      };
    }

    const signed =
      newHead.length > 0 ? await readCommitSigned(repo.root, newHead, runner, ctx) : false;

    return {
      result: 'merged',
      head: newHead,
      previousHead,
      ...(newHead.length > 0 ? { mergeCommit: newHead } : {}),
      files,
      signed,
      ...(signingWarning !== undefined ? { signingWarning } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
      nextToolSuggestions: [],
    };
  });
}

// ============================================================================
// git_rebase
// ============================================================================

export type RebaseMode = 'start' | 'continue' | 'skip' | 'abort';
export type RebasePlanAction = 'pick' | 'reword' | 'squash' | 'fixup' | 'drop';

export interface RebasePlanEntry {
  action: RebasePlanAction;
  commit: string;
  message?: string;
}

export interface RebaseOperationInput {
  autosquash?: boolean;
  mode?: RebaseMode;
  onto?: string;
  path?: string;
  plan?: RebasePlanEntry[];
  rebaseMerges?: boolean;
  upstream?: string;
}

export interface RebaseOperationResult {
  conflicts?: ConflictEntry[];
  head: string;
  nextToolSuggestions: NextToolSuggestion[];
  previousHead: string;
  recovery?: RecoveryEntry[];
  result: 'rebased' | 'up-to-date' | 'conflicts' | 'continued' | 'skipped' | 'aborted';
  rewritten: number;
  signed?: boolean;
  signingWarning?: string;
  step?: { current: number; total: number };
}

/**
 * Writes the server-generated todo list, message files, and sequence editor
 * script into a private `0700` directory under `os.tmpdir()` (tracked via a
 * pointer file inside `gitDir` for cleanup on `continue`/`skip`/`abort`).
 */
async function materializeRebasePlan(
  gitDir: string,
  resolvedPlan: ReadonlyArray<{ action: RebasePlanAction; message?: string; sha: string }>,
  signingFlags: readonly string[],
): Promise<{ editorCommand: string; runDir: string; todoPath: string }> {
  const tmpRoot = os.tmpdir();
  assertNoNewlinesInPath(tmpRoot, 'temporary directory');
  assertNoNewlinesInPath(process.execPath, 'runtime executable path');

  await cleanupRebaseTempDir(gitDir);

  const runDir = await fs.mkdtemp(path.join(tmpRoot, REBASE_TMP_PREFIX));
  try {
    await fs.chmod(runDir, 0o700).catch(() => {});
    assertNoNewlinesInPath(runDir, 'rebase temp directory');

    const signingTail = signingFlags.length > 0 ? ` ${signingFlags.join(' ')}` : '';
    const todoLines: string[] = [];

    for (let i = 0; i < resolvedPlan.length; i += 1) {
      const entry = resolvedPlan[i];
      if (!entry) continue;

      if (entry.action === 'reword') {
        const msgPath = path.join(runDir, `msg-${i}.txt`);
        assertNoNewlinesInPath(msgPath, 'rebase message path');
        await fs.writeFile(msgPath, normalizeCommitMessage(entry.message ?? ''), {
          encoding: 'utf8',
          mode: 0o600,
        });
        todoLines.push(`pick ${entry.sha}`);
        todoLines.push(
          `exec git commit --amend --no-verify -F ${posixShellQuote(msgPath)}${signingTail}`,
        );
      } else if (entry.action === 'squash' && entry.message !== undefined) {
        const msgPath = path.join(runDir, `msg-${i}.txt`);
        assertNoNewlinesInPath(msgPath, 'rebase message path');
        await fs.writeFile(msgPath, normalizeCommitMessage(entry.message), {
          encoding: 'utf8',
          mode: 0o600,
        });
        todoLines.push(`squash ${entry.sha}`);
        todoLines.push(
          `exec git commit --amend --no-verify -F ${posixShellQuote(msgPath)}${signingTail}`,
        );
      } else {
        todoLines.push(`${entry.action} ${entry.sha}`);
      }
    }

    const todoPath = path.join(runDir, 'git-rebase-todo');
    const editorScriptPath = path.join(runDir, 'seq-editor.mjs');
    assertNoNewlinesInPath(todoPath, 'rebase todo path');
    assertNoNewlinesInPath(editorScriptPath, 'sequence editor script path');

    await fs.writeFile(todoPath, `${todoLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });

    const scriptSource =
      "import fs from 'node:fs';\nfs.copyFileSync(process.env.GIT_MCP_TODO_SRC, process.argv[2]);\n";
    await fs.writeFile(editorScriptPath, scriptSource, { encoding: 'utf8', mode: 0o700 });

    await fs.writeFile(path.join(gitDir, REBASE_TMP_POINTER_FILE), runDir, {
      encoding: 'utf8',
      mode: 0o600,
    });

    const editorCommand = `${posixShellQuote(process.execPath)} ${posixShellQuote(editorScriptPath)}`;
    return { editorCommand, runDir, todoPath };
  } catch (error) {
    await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Performs rebase start (standard, autosquash, or declarative plan), continue, skip, or abort (`git_rebase`). */
export async function rebaseOperation(
  repo: ResolvedRepo,
  input: RebaseOperationInput,
  ctx: Context,
): Promise<RebaseOperationResult> {
  const mode: RebaseMode = input.mode ?? 'start';
  const rawRecord = input as unknown as Record<string, unknown>;

  if (mode === 'start') {
    assertMultiModeFields(
      'start',
      rawRecord,
      ['upstream'],
      ['path', 'mode', 'upstream', 'onto', 'plan', 'autosquash', 'rebaseMerges'],
    );
  } else {
    assertMultiModeFields(mode, rawRecord, [], ['path', 'mode']);
  }

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const previousHead = (await getHeadSha(repo.root, ctx)) ?? '';

    if (mode === 'abort') {
      const op = await detectInProgressOperation(repo.gitDir);
      if (op?.kind !== 'rebase') {
        throw validationError('No rebase is currently in progress to abort.', {
          reason: 'no_operation_in_progress',
        });
      }

      const origHead =
        (await readGitDirMarker(repo.gitDir, 'rebase-merge/orig-head')) ??
        (await readGitDirMarker(repo.gitDir, 'rebase-apply/orig-head'));
      const incomingPaths =
        origHead !== null && previousHead.length > 0
          ? await listDiffPaths(repo.root, previousHead, origHead, runner, ctx)
          : [];

      const cap = await captureWorkingTreeAndPaths({
        root: repo.root,
        gitDir: repo.gitDir,
        tool: 'git_rebase',
        mode: 'abort',
        includeTracked: true,
        incomingPaths,
        runner,
        ctx,
      });

      await runner.exec(['rebase', '--abort'], { cwd: repo.root, isWrite: true }, ctx);
      await cleanupRebaseTempDir(repo.gitDir);

      const headAfter = (await getHeadSha(repo.root, ctx)) ?? '';
      return {
        result: 'aborted',
        head: headAfter,
        previousHead,
        rewritten: 0,
        ...(cap !== null ? { recovery: [cap] } : {}),
        nextToolSuggestions: [],
      };
    }

    if (mode === 'continue' || mode === 'skip') {
      const opBefore = await detectInProgressOperation(repo.gitDir);
      if (opBefore?.kind !== 'rebase') {
        throw validationError(`No rebase is currently in progress to ${mode}.`, {
          reason: 'no_operation_in_progress',
        });
      }

      if (mode === 'continue') {
        const statusBefore = await getRepositoryStatus(repo, ctx);
        if (statusBefore.conflicts.length > 0) {
          throw conflict('Resolve and stage all conflicted files before continuing the rebase.', {
            reason: 'unresolved_conflicts',
            paths: statusBefore.conflicts.map((c) => c.path),
          });
        }
      }

      const runStep = () =>
        runner.exec(
          ['rebase', mode === 'continue' ? '--continue' : '--skip'],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );

      const stepRes =
        mode === 'continue'
          ? (
              await runWithSigningFallback({
                kind: 'commit',
                phase: 'continue',
                ctx,
                run: async () => {
                  const res = await runStep();
                  if (res.exitCode !== 0 && isSigningFailureStderr(res.stderr)) {
                    throw configurationError(
                      `git rebase --continue failed to sign: ${redactCredentials(res.stderr.trim())}`,
                      { reason: 'signing_failed', stderr: redactCredentials(res.stderr.trim()) },
                    );
                  }
                  return res;
                },
              })
            ).result
          : await runStep();

      const statusAfter = await getRepositoryStatus(repo, ctx);
      const newHead = statusAfter.head ?? '';

      if (statusAfter.operation?.kind === 'rebase' && statusAfter.conflicts.length > 0) {
        const step =
          statusAfter.operation.step !== undefined && statusAfter.operation.total !== undefined
            ? { current: statusAfter.operation.step, total: statusAfter.operation.total }
            : undefined;
        return {
          result: 'conflicts',
          head: newHead,
          previousHead,
          rewritten: 0,
          ...(step !== undefined ? { step } : {}),
          conflicts: statusAfter.conflicts,
          nextToolSuggestions: buildSequencerSuggestions(
            'rebase',
            statusAfter.conflicts,
            input.path,
          ),
        };
      }

      if (stepRes.exitCode !== 0) {
        throw classifyGitStderr(stepRes.stderr || stepRes.stdout, {
          command: 'rebase',
          cwd: repo.root,
          exitCode: stepRes.exitCode,
        });
      }

      await cleanupRebaseTempDir(repo.gitDir);

      const replayed =
        opBefore.onto !== undefined && newHead.length > 0
          ? await listCommitsBetween(repo.root, opBefore.onto, newHead, runner, ctx)
          : [];
      const signed =
        replayed.length > 0
          ? await readCommitsAllSigned(repo.root, replayed, runner, ctx)
          : undefined;

      return {
        result: mode === 'continue' ? 'continued' : 'skipped',
        head: newHead,
        previousHead,
        rewritten: replayed.length,
        ...(signed !== undefined ? { signed } : {}),
        nextToolSuggestions: [],
      };
    }

    // mode === 'start'
    const activeOp = await detectInProgressOperation(repo.gitDir);
    if (activeOp !== undefined) {
      throw conflict(`Cannot start a rebase while a ${activeOp.kind} is already in progress.`, {
        reason: 'operation_in_progress',
        operation: activeOp.kind,
      });
    }

    const planProblems: string[] = [];
    if (input.plan !== undefined) {
      if (input.autosquash) {
        planProblems.push('plan cannot be combined with autosquash.');
      }
      if (input.rebaseMerges) {
        planProblems.push('plan cannot be combined with rebaseMerges.');
      }
      if (input.plan.length === 0) {
        planProblems.push('plan must include at least one entry.');
      } else {
        const firstEntry = input.plan[0];
        if (firstEntry && (firstEntry.action === 'squash' || firstEntry.action === 'fixup')) {
          planProblems.push('The first plan entry cannot be squash or fixup.');
        }
        const firstNonDrop = input.plan.find((e) => e.action !== 'drop');
        if (
          firstNonDrop &&
          firstNonDrop !== firstEntry &&
          (firstNonDrop.action === 'squash' || firstNonDrop.action === 'fixup')
        ) {
          planProblems.push('The first non-drop plan entry cannot be squash or fixup.');
        }
        for (let i = 0; i < input.plan.length; i += 1) {
          const entry = input.plan[i];
          if (!entry) continue;
          if (entry.action === 'reword' && (!entry.message || entry.message.trim().length === 0)) {
            planProblems.push(
              `Plan entry ${i} (${entry.commit}): reword requires a non-empty message.`,
            );
          }
          if (
            entry.message !== undefined &&
            entry.action !== 'reword' &&
            entry.action !== 'squash'
          ) {
            planProblems.push(
              `Plan entry ${i} (${entry.commit}): message is only allowed for reword or squash.`,
            );
          }
        }
      }
    }

    if (planProblems.length > 0) {
      throw validationError(`Invalid rebase plan: ${planProblems.join(' ')}`, {
        reason: 'invalid_plan',
        problems: planProblems,
      });
    }

    const statusBefore = await getRepositoryStatus(repo, ctx);
    if (
      statusBefore.staged.length > 0 ||
      statusBefore.unstaged.length > 0 ||
      statusBefore.conflicts.length > 0
    ) {
      throw conflict(
        'Working tree or index has uncommitted changes; commit or stash them before rebasing.',
        {
          reason: 'local_changes_conflict',
        },
      );
    }

    const upstream = input.upstream ?? '';
    const upstreamSha = await resolveRefSha(repo.root, `${upstream}^{commit}`, ctx);
    if (upstreamSha === null) {
      throw notFound(`Upstream ref "${upstream}" could not be resolved.`, {
        reason: 'ref_not_found',
        ref: upstream,
      });
    }

    let ontoSha: string | undefined;
    if (input.onto !== undefined) {
      const resolvedOnto = await resolveRefSha(repo.root, `${input.onto}^{commit}`, ctx);
      if (resolvedOnto === null) {
        throw notFound(`Onto ref "${input.onto}" could not be resolved.`, {
          reason: 'ref_not_found',
          ref: input.onto,
        });
      }
      ontoSha = resolvedOnto;
    }

    if (previousHead.length === 0) {
      throw notFound('Cannot rebase a repository with no commits yet.', {
        reason: 'ref_not_found',
      });
    }

    let resolvedPlan:
      | Array<{ action: RebasePlanAction; message?: string; sha: string }>
      | undefined;
    if (input.plan !== undefined) {
      const expectedRes = await runner.exec(
        [
          'rev-list',
          '--reverse',
          '--topo-order',
          '--no-merges',
          '--cherry-pick',
          '--right-only',
          '--end-of-options',
          `${upstreamSha}...${previousHead}`,
        ],
        { cwd: repo.root },
        ctx,
      );
      const expected = expectedRes.stdout
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const expectedSet = new Set(expected);

      const seenInPlan = new Set<string>();
      const duplicateProblems: string[] = [];
      const unknown: string[] = [];
      resolvedPlan = [];

      for (const entry of input.plan) {
        const sha = await resolveRefSha(repo.root, `${entry.commit}^{commit}`, ctx);
        if (sha === null) {
          unknown.push(entry.commit);
          continue;
        }
        if (seenInPlan.has(sha)) {
          duplicateProblems.push(`Commit ${sha} appears more than once in plan.`);
        }
        seenInPlan.add(sha);
        if (!expectedSet.has(sha)) {
          unknown.push(sha);
        }
        resolvedPlan.push({
          action: entry.action,
          sha,
          ...(entry.message !== undefined ? { message: entry.message } : {}),
        });
      }

      if (duplicateProblems.length > 0) {
        throw validationError(`Invalid rebase plan: ${duplicateProblems.join(' ')}`, {
          reason: 'invalid_plan',
          problems: duplicateProblems,
        });
      }

      const missing = expected.filter((sha) => !seenInPlan.has(sha));
      if (missing.length > 0 || unknown.length > 0) {
        throw validationError('Rebase plan commits do not match the expected replay set.', {
          reason: 'plan_mismatch',
          expected,
          missing,
          unknown,
        });
      }
    }

    // Capture old tip + at-risk untracked/ignored paths before rebasing.
    const recovery: RecoveryEntry[] = [];
    const tipPin = await captureRef({
      root: repo.root,
      tool: 'git_rebase',
      kind: 'tip',
      hash: previousHead,
      runner,
      ctx,
    });
    recovery.push(tipPin);

    const targetBaseSha = ontoSha ?? upstreamSha;
    const incomingPaths = await listDiffPaths(repo.root, previousHead, targetBaseSha, runner, ctx);
    if (incomingPaths.length > 0) {
      const cap = await captureWorkingTreeAndPaths({
        root: repo.root,
        gitDir: repo.gitDir,
        tool: 'git_rebase',
        mode: 'start',
        includeTracked: false,
        incomingPaths,
        runner,
        ctx,
      });
      if (cap !== null) {
        recovery.push(cap);
      }
    }

    const abortPartialRebase = async (): Promise<void> => {
      const partialOp = await detectInProgressOperation(repo.gitDir);
      if (partialOp?.kind === 'rebase') {
        await runner.exec(
          ['rebase', '--abort'],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );
      }
      await cleanupRebaseTempDir(repo.gitDir);
    };

    let rebaseRes: Awaited<ReturnType<GitRunner['exec']>>;
    let signingWarning: string | undefined;
    let statusAfter: Awaited<ReturnType<typeof getRepositoryStatus>>;
    try {
      const outcome = await runWithSigningFallback({
        kind: 'commit',
        phase: 'start',
        abortPartial: abortPartialRebase,
        ctx,
        run: async (signingFlags) => {
          const args: string[] = ['rebase'];
          let extraEnv: Record<string, string | undefined> | undefined;

          if (resolvedPlan !== undefined) {
            const { editorCommand, todoPath } = await materializeRebasePlan(
              repo.gitDir,
              resolvedPlan,
              signingFlags,
            );
            args.push('-i');
            extraEnv = {
              GIT_SEQUENCE_EDITOR: editorCommand,
              GIT_MCP_TODO_SRC: todoPath,
              GIT_EDITOR: 'true',
            };
          } else if (input.autosquash) {
            args.push('-i', '--autosquash');
            extraEnv = {
              GIT_SEQUENCE_EDITOR: 'true',
              GIT_EDITOR: 'true',
            };
          }

          if (input.rebaseMerges) args.push('--rebase-merges');
          if (input.onto !== undefined) args.push('--onto', input.onto);
          args.push(...signingFlags);
          args.push('--end-of-options', upstream);

          const res = await runner.exec(
            args,
            {
              cwd: repo.root,
              isWrite: true,
              allowNonZeroExit: [1, 128],
              ...(extraEnv !== undefined ? { env: extraEnv } : {}),
            },
            ctx,
          );

          if (res.exitCode !== 0 && isSigningFailureStderr(res.stderr)) {
            throw configurationError(
              `git rebase failed to sign replayed commit: ${redactCredentials(res.stderr.trim())}`,
              { reason: 'signing_failed', stderr: redactCredentials(res.stderr.trim()) },
            );
          }

          return res;
        },
      });

      rebaseRes = outcome.result;
      signingWarning = outcome.signingWarning;
      statusAfter = await getRepositoryStatus(repo, ctx);
    } catch (err) {
      await cleanupRebaseTempDir(repo.gitDir);
      throw err;
    }

    const newHead = statusAfter.head ?? '';

    if (statusAfter.operation?.kind === 'rebase' && statusAfter.conflicts.length > 0) {
      const step =
        statusAfter.operation.step !== undefined && statusAfter.operation.total !== undefined
          ? { current: statusAfter.operation.step, total: statusAfter.operation.total }
          : undefined;
      return {
        result: 'conflicts',
        head: newHead,
        previousHead,
        rewritten: 0,
        ...(step !== undefined ? { step } : {}),
        conflicts: statusAfter.conflicts,
        recovery,
        nextToolSuggestions: buildSequencerSuggestions('rebase', statusAfter.conflicts, input.path),
      };
    }

    if (rebaseRes.exitCode !== 0) {
      await cleanupRebaseTempDir(repo.gitDir);
      throw classifyGitStderr(rebaseRes.stderr || rebaseRes.stdout, {
        command: 'rebase',
        cwd: repo.root,
        exitCode: rebaseRes.exitCode,
      });
    }

    await cleanupRebaseTempDir(repo.gitDir);

    const combinedLower = `${rebaseRes.stdout}\n${rebaseRes.stderr}`.toLowerCase();
    if (newHead === previousHead && combinedLower.includes('is up to date')) {
      return {
        result: 'up-to-date',
        head: newHead,
        previousHead,
        rewritten: 0,
        recovery,
        nextToolSuggestions: [],
      };
    }

    const replayed =
      newHead.length > 0
        ? await listCommitsBetween(repo.root, targetBaseSha, newHead, runner, ctx)
        : [];
    const signed =
      replayed.length > 0
        ? await readCommitsAllSigned(repo.root, replayed, runner, ctx)
        : undefined;

    return {
      result: 'rebased',
      head: newHead,
      previousHead,
      rewritten: replayed.length,
      ...(signed !== undefined ? { signed } : {}),
      ...(signingWarning !== undefined ? { signingWarning } : {}),
      recovery,
      nextToolSuggestions: [],
    };
  });
}

// ============================================================================
// Shared implementation for git_cherry_pick and git_revert
// ============================================================================

export type CommitReplayMode = 'start' | 'continue' | 'skip' | 'abort';

export interface CommitReplayInput {
  commits?: string[];
  mainline?: number;
  mode?: CommitReplayMode;
  noCommit?: boolean;
  path?: string;
  signoff?: boolean;
  strategy?: MergeStrategy;
  strategyOption?: MergeStrategyOption;
}

export interface CommitReplayResult {
  conflicts?: ConflictEntry[];
  created: Array<{ hash: string; source: string }>;
  head: string;
  nextToolSuggestions: NextToolSuggestion[];
  previousHead: string;
  recovery?: RecoveryEntry[];
  result: 'applied' | 'conflicts' | 'empty' | 'continued' | 'skipped' | 'aborted';
  signed?: boolean;
  signingWarning?: string;
}

/** Expands commit args (single refs or `a..b` ranges) to full SHAs and collects touched file paths. */
async function expandCommitsAndIncomingPaths(
  root: string,
  commits: readonly string[],
  runner: GitRunner,
  ctx: Context,
): Promise<{ expandedSources: string[]; incomingPaths: string[] }> {
  const expandedSources: string[] = [];
  const incomingPaths = new Set<string>();

  for (const spec of commits) {
    if (spec.includes('..')) {
      const rangeRes = await runner.exec(
        ['rev-list', '--reverse', '--end-of-options', spec],
        { cwd: root, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (rangeRes.exitCode !== 0) {
        throw notFound(`Commit range "${spec}" could not be resolved.`, {
          reason: 'ref_not_found',
          ref: spec,
        });
      }
      const shas = rangeRes.stdout
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const sha of shas) {
        expandedSources.push(sha);
      }

      const [left, right] = spec.split('..');
      if (left && right) {
        const diffPaths = await listDiffPaths(root, left, right, runner, ctx);
        for (const p of diffPaths) incomingPaths.add(p);
      }
    } else {
      const sha = await resolveRefSha(root, `${spec}^{commit}`, ctx);
      if (sha === null) {
        throw notFound(`Commit "${spec}" could not be resolved.`, {
          reason: 'ref_not_found',
          ref: spec,
        });
      }
      expandedSources.push(sha);

      const showRes = await runner.exec(
        ['show', '--name-status', '-z', '--format=', '--end-of-options', sha],
        { cwd: root, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (showRes.exitCode === 0) {
        const stripped = showRes.stdout.replace(/^\r?\n+/, '');
        for (const entry of parseNameStatusZ(stripped)) {
          incomingPaths.add(entry.path);
          if (entry.from !== undefined) incomingPaths.add(entry.from);
        }
      }
    }
  }

  return { expandedSources, incomingPaths: [...incomingPaths] };
}

/** Detects git's empty cherry-pick / revert outcome from stdout/stderr. */
function isEmptyReplayOutput(stdout: string, stderr: string): boolean {
  const lower = `${stdout}\n${stderr}`.toLowerCase();
  return (
    lower.includes('previous cherry-pick is now empty') ||
    lower.includes('cherry-pick is now empty') ||
    lower.includes('revert is now empty') ||
    lower.includes('nothing to commit')
  );
}

/** Shared runner for `git_cherry_pick` and `git_revert`. */
async function runCommitReplayOperation(
  kind: 'cherry-pick' | 'revert',
  repo: ResolvedRepo,
  input: CommitReplayInput,
  ctx: Context,
): Promise<CommitReplayResult> {
  const mode: CommitReplayMode = input.mode ?? 'start';
  const toolName = kind === 'cherry-pick' ? 'git_cherry_pick' : 'git_revert';
  const markerFile = kind === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD';
  const rawRecord = input as unknown as Record<string, unknown>;

  if (mode === 'start') {
    const allowed =
      kind === 'cherry-pick'
        ? [
            'path',
            'mode',
            'commits',
            'mainline',
            'noCommit',
            'strategy',
            'strategyOption',
            'signoff',
          ]
        : ['path', 'mode', 'commits', 'mainline', 'noCommit', 'strategy', 'strategyOption'];
    assertMultiModeFields('start', rawRecord, ['commits'], allowed);
  } else {
    assertMultiModeFields(mode, rawRecord, [], ['path', 'mode']);
  }

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const previousHead = (await getHeadSha(repo.root, ctx)) ?? '';

    const emptySkipSuggestions = (): NextToolSuggestion[] => {
      if (getServerConfig().readOnly) return [];
      const pathArg = input.path !== undefined ? { path: input.path } : {};
      return [
        {
          toolName,
          reason: `Skip the empty ${kind} commit and move on.`,
          args: { ...pathArg, mode: 'skip' },
        },
        {
          toolName,
          reason: `Abort the in-progress ${kind} instead.`,
          args: { ...pathArg, mode: 'abort' },
        },
      ];
    };

    if (mode === 'abort') {
      const op = await detectInProgressOperation(repo.gitDir);
      if (op?.kind !== kind) {
        throw validationError(`No ${kind} is currently in progress to abort.`, {
          reason: 'no_operation_in_progress',
        });
      }

      const activeCommit = await readGitDirMarker(repo.gitDir, markerFile);
      const incomingPaths =
        activeCommit !== null && previousHead.length > 0
          ? await listDiffPaths(repo.root, previousHead, activeCommit, runner, ctx)
          : [];

      const cap = await captureWorkingTreeAndPaths({
        root: repo.root,
        gitDir: repo.gitDir,
        tool: toolName,
        mode: 'abort',
        includeTracked: true,
        incomingPaths,
        runner,
        ctx,
      });

      await runner.exec([kind, '--abort'], { cwd: repo.root, isWrite: true }, ctx);
      const headAfter = (await getHeadSha(repo.root, ctx)) ?? '';

      return {
        result: 'aborted',
        created: [],
        head: headAfter,
        previousHead,
        ...(cap !== null ? { recovery: [cap] } : {}),
        nextToolSuggestions: [],
      };
    }

    if (mode === 'continue' || mode === 'skip') {
      const op = await detectInProgressOperation(repo.gitDir);
      if (op?.kind !== kind) {
        throw validationError(`No ${kind} is currently in progress to ${mode}.`, {
          reason: 'no_operation_in_progress',
        });
      }

      const activeSource = (await readGitDirMarker(repo.gitDir, markerFile)) ?? '';

      if (mode === 'continue') {
        const statusBefore = await getRepositoryStatus(repo, ctx);
        if (statusBefore.conflicts.length > 0) {
          throw conflict(`Resolve and stage all conflicted files before continuing the ${kind}.`, {
            reason: 'unresolved_conflicts',
            paths: statusBefore.conflicts.map((c) => c.path),
          });
        }
      }

      const runStep = () =>
        runner.exec(
          [kind, mode === 'continue' ? '--continue' : '--skip'],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );

      const stepRes =
        mode === 'continue'
          ? (
              await runWithSigningFallback({
                kind: 'commit',
                phase: 'continue',
                ctx,
                run: async () => {
                  const res = await runStep();
                  if (res.exitCode !== 0 && isSigningFailureStderr(res.stderr)) {
                    throw configurationError(
                      `git ${kind} --continue failed to sign: ${redactCredentials(res.stderr.trim())}`,
                      { reason: 'signing_failed', stderr: redactCredentials(res.stderr.trim()) },
                    );
                  }
                  return res;
                },
              })
            ).result
          : await runStep();

      const statusAfter = await getRepositoryStatus(repo, ctx);
      const newHead = statusAfter.head ?? '';

      if (statusAfter.conflicts.length > 0) {
        return {
          result: 'conflicts',
          created: [],
          head: newHead,
          previousHead,
          conflicts: statusAfter.conflicts,
          nextToolSuggestions: buildSequencerSuggestions(kind, statusAfter.conflicts, input.path),
        };
      }

      if (stepRes.exitCode !== 0) {
        if (isEmptyReplayOutput(stepRes.stdout, stepRes.stderr)) {
          return {
            result: 'empty',
            created: [],
            head: newHead,
            previousHead,
            nextToolSuggestions: emptySkipSuggestions(),
          };
        }
        throw classifyGitStderr(stepRes.stderr || stepRes.stdout, {
          command: kind,
          cwd: repo.root,
          exitCode: stepRes.exitCode,
        });
      }

      const createdHashes =
        previousHead.length > 0 && newHead.length > 0 && previousHead !== newHead
          ? await listCommitsBetween(repo.root, previousHead, newHead, runner, ctx)
          : [];
      const created = createdHashes.map((hash, idx) => ({
        source: idx === 0 && activeSource.length > 0 ? activeSource : hash,
        hash,
      }));
      const signed =
        createdHashes.length > 0
          ? await readCommitsAllSigned(repo.root, createdHashes, runner, ctx)
          : undefined;

      return {
        result: mode === 'continue' ? 'continued' : 'skipped',
        created,
        head: newHead,
        previousHead,
        ...(signed !== undefined ? { signed } : {}),
        nextToolSuggestions: [],
      };
    }

    // mode === 'start'
    const activeOp = await detectInProgressOperation(repo.gitDir);
    if (activeOp !== undefined) {
      throw conflict(`Cannot start a ${kind} while a ${activeOp.kind} is already in progress.`, {
        reason: 'operation_in_progress',
        operation: activeOp.kind,
      });
    }

    const commits = input.commits ?? [];
    const { expandedSources, incomingPaths } = await expandCommitsAndIncomingPaths(
      repo.root,
      commits,
      runner,
      ctx,
    );

    let recovery: RecoveryEntry[] | undefined;
    if (incomingPaths.length > 0) {
      const cap = await captureWorkingTreeAndPaths({
        root: repo.root,
        gitDir: repo.gitDir,
        tool: toolName,
        mode: 'start',
        includeTracked: false,
        incomingPaths,
        runner,
        ctx,
      });
      if (cap !== null) {
        recovery = [cap];
      }
    }

    const noCommit = input.noCommit ?? false;

    const abortPartialReplay = async (): Promise<void> => {
      const partialOp = await detectInProgressOperation(repo.gitDir);
      if (partialOp?.kind === kind) {
        await runner.exec(
          [kind, '--abort'],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );
      }

      // `git revert --no-edit --gpg-sign` stages changes and writes AUTO_MERGE/MERGE_MSG
      // without creating REVERT_HEAD when signing fails; reset staged replay state back
      // to `previousHead` (preserving any unrelated unstaged edits via `--merge`).
      if (previousHead.length > 0) {
        const afterAbortStatus = await getRepositoryStatus(repo, ctx);
        const headMoved = afterAbortStatus.head !== previousHead;
        const hasStagedReplay = afterAbortStatus.staged.length > 0;
        if (headMoved || hasStagedReplay) {
          await runner.exec(
            ['reset', '--merge', '--end-of-options', previousHead],
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
            ctx,
          );
        }
      }

      for (const staleFile of ['AUTO_MERGE', 'MERGE_MSG', 'REVERT_HEAD', 'CHERRY_PICK_HEAD']) {
        await fs.rm(path.join(repo.gitDir, staleFile), { force: true }).catch(() => {});
      }
    };

    const { result: replayRes, signingWarning } = await runWithSigningFallback({
      kind: 'commit',
      phase: 'start',
      abortPartial: abortPartialReplay,
      ctx,
      run: async (signingFlags) => {
        const args: string[] = [kind];
        if (kind === 'revert') args.push('--no-edit');
        if (input.mainline !== undefined) args.push('-m', String(input.mainline));
        if (noCommit) args.push('--no-commit');
        if (input.strategy !== undefined) args.push(`--strategy=${input.strategy}`);
        if (input.strategyOption !== undefined) {
          args.push(`--strategy-option=${input.strategyOption}`);
        }
        if (kind === 'cherry-pick' && input.signoff) args.push('--signoff');
        if (!noCommit) args.push(...signingFlags);
        args.push('--end-of-options', ...commits);

        const res = await runner.exec(
          args,
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );

        if (res.exitCode !== 0 && isSigningFailureStderr(res.stderr)) {
          throw configurationError(
            `git ${kind} failed to sign commit: ${redactCredentials(res.stderr.trim())}`,
            { reason: 'signing_failed', stderr: redactCredentials(res.stderr.trim()) },
          );
        }

        return res;
      },
    });

    const statusAfter = await getRepositoryStatus(repo, ctx);
    const newHead = statusAfter.head ?? '';

    const createdHashes =
      !noCommit && previousHead.length > 0 && newHead.length > 0 && previousHead !== newHead
        ? await listCommitsBetween(repo.root, previousHead, newHead, runner, ctx)
        : [];
    const created = createdHashes.map((hash, idx) => ({
      source: expandedSources[idx] ?? commits[idx] ?? hash,
      hash,
    }));

    if (replayRes.exitCode !== 0) {
      const stderrLower = replayRes.stderr.toLowerCase();
      if (stderrLower.includes('is a merge but no -m option was given')) {
        throw validationError(
          `Cannot ${kind} a merge commit without specifying mainline parent number.`,
          { reason: 'mainline_required', stderr: redactCredentials(replayRes.stderr.trim()) },
        );
      }

      if (statusAfter.conflicts.length > 0) {
        return {
          result: 'conflicts',
          created,
          head: newHead,
          previousHead,
          conflicts: statusAfter.conflicts,
          ...(recovery !== undefined ? { recovery } : {}),
          nextToolSuggestions: buildSequencerSuggestions(kind, statusAfter.conflicts, input.path),
        };
      }

      if (isEmptyReplayOutput(replayRes.stdout, replayRes.stderr)) {
        return {
          result: 'empty',
          created,
          head: newHead,
          previousHead,
          ...(recovery !== undefined ? { recovery } : {}),
          nextToolSuggestions: emptySkipSuggestions(),
        };
      }

      throw classifyGitStderr(replayRes.stderr || replayRes.stdout, {
        command: kind,
        cwd: repo.root,
        exitCode: replayRes.exitCode,
      });
    }

    const signed =
      createdHashes.length > 0
        ? await readCommitsAllSigned(repo.root, createdHashes, runner, ctx)
        : undefined;

    return {
      result: 'applied',
      created,
      head: newHead,
      previousHead,
      ...(signed !== undefined ? { signed } : {}),
      ...(signingWarning !== undefined ? { signingWarning } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
      nextToolSuggestions: [],
    };
  });
}

/** Performs cherry-pick start, continue, skip, or abort (`git_cherry_pick`). */
export function cherryPickOperation(
  repo: ResolvedRepo,
  input: CommitReplayInput,
  ctx: Context,
): Promise<CommitReplayResult> {
  return runCommitReplayOperation('cherry-pick', repo, input, ctx);
}

/** Performs revert start, continue, skip, or abort (`git_revert`). */
export function revertOperation(
  repo: ResolvedRepo,
  input: CommitReplayInput,
  ctx: Context,
): Promise<CommitReplayResult> {
  return runCommitReplayOperation('revert', repo, input, ctx);
}
