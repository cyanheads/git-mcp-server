/**
 * @fileoverview `git_rebase` domain operation: start (standard, autosquash, or
 * declarative interactive `plan` compiled via server-generated temp files and
 * `GIT_SEQUENCE_EDITOR`), continue, skip, or abort. Conflicts are returned as
 * structured results with pre-filled `nextToolSuggestions`, never thrown as
 * errors.
 * @module services/git/operations/sequencer/rebase-operation
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, validationError } from '@cyanheads/mcp-ts-core/errors';
import { classifyGitStderr, getGitRunner, withRepoWriteLock } from '../../git-runner.js';
import { detectInProgressOperation, readGitDirMarker } from '../../parsers/status.js';
import { captureRef, captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import {
  isSigningFailureStderr,
  readCommitsAllSigned,
  runWithSigningFallback,
  signingFailedError,
} from '../../signing.js';
import type {
  ConflictEntry,
  GitRunResult,
  GitStatusResult,
  RecoveryEntry,
  ResolvedRepo,
} from '../../types.js';
import { normalizeCommitMessage } from '../commit-message.js';
import { listCommitsBetween } from '../commit-range.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { buildSequencerSuggestions, type NextToolSuggestion } from '../next-tool-suggestions.js';
import { listDiffPaths } from '../path-listing.js';
import { posixShellQuote } from '../posix-shell-quote.js';
import { getHeadSha, requireRefSha, resolveRefSha } from '../ref-resolution.js';
import { getRepositoryStatus } from '../repository-status.js';
import {
  abortOperationInProgress,
  assertConflictsResolved,
  assertNoOperationInProgress,
  buildEmptyStopSuggestions,
  captureBeforeDiscard,
  isEmptyReplayOutput,
  requireOperationInProgress,
} from './operation-state.js';

const REBASE_TMP_PREFIX = 'git-mcp-server-rebase-';
const REBASE_TMP_POINTER_FILE = 'git-mcp-server-rebase-tmpdir';

/** A plan entry's message file, named for its commit so a stopped rebase can tell whose amend comes next. */
const planMessagePath = (runDir: string, sha: string): string =>
  path.join(runDir, `msg-${sha}.txt`);

/** The todo `exec` that amends the commit just replayed with the message in `msgPath`, before signing flags. */
const amendExecLine = (msgPath: string): string =>
  `exec git commit --amend --no-verify -F ${posixShellQuote(msgPath)}`;

/** Rejects any path containing CR/LF before it is embedded in a rebase todo or shell command. */
function assertNoNewlinesInPath(filePath: string, label: string): void {
  if (/[\r\n]/.test(filePath)) {
    throw validationError(
      `Cannot build rebase plan because ${label} contains newline characters.`,
      { reason: 'invalid_plan' },
    );
  }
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
}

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
  result: 'rebased' | 'up-to-date' | 'conflicts' | 'empty' | 'continued' | 'skipped' | 'aborted';
  rewritten: number;
  signed?: boolean;
  signingWarning?: string;
  step?: { current: number; total: number };
}

type RebaseStop = Pick<
  RebaseOperationResult,
  'conflicts' | 'nextToolSuggestions' | 'result' | 'step'
>;

/**
 * Reports a rebase that stopped mid-way: on conflicts, or (interactive
 * rebases only) on a replayed commit that became empty. Returns `undefined`
 * when the rebase is no longer in progress or stopped for another reason.
 */
function describeStop(
  status: GitStatusResult,
  res: GitRunResult,
  repoPath: string | undefined,
): RebaseStop | undefined {
  const op = status.operation;
  if (op?.kind !== 'rebase') return undefined;
  const step =
    op.step !== undefined && op.total !== undefined
      ? { step: { current: op.step, total: op.total } }
      : {};
  if (status.conflicts.length > 0) {
    return {
      result: 'conflicts',
      ...step,
      conflicts: status.conflicts,
      nextToolSuggestions: buildSequencerSuggestions('rebase', status.conflicts, repoPath),
    };
  }
  if (res.exitCode !== 0 && isEmptyReplayOutput(res.stdout, res.stderr)) {
    return {
      result: 'empty',
      ...step,
      nextToolSuggestions: buildEmptyStopSuggestions('git_rebase', 'rebase', repoPath),
    };
  }
  return undefined;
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
): Promise<{ editorCommand: string; todoPath: string }> {
  const tmpRoot = os.tmpdir();
  assertNoNewlinesInPath(tmpRoot, 'temporary directory');
  assertNoNewlinesInPath(process.execPath, 'runtime executable path');

  await cleanupRebaseTempDir(gitDir);

  // mkdtemp creates the directory `0700` with a suffix of letters and digits, so paths under it carry no newline either.
  const runDir = await fs.mkdtemp(path.join(tmpRoot, REBASE_TMP_PREFIX));
  try {
    const signingTail = signingFlags.length > 0 ? ` ${signingFlags.join(' ')}` : '';
    const todoLines: string[] = [];

    /**
     * `reword` picks the commit, then amends it with the message from a file;
     * a `squash` with a message amends the folded commit the same way. Plan
     * validation allows a message only on those two actions.
     */
    for (const entry of resolvedPlan) {
      todoLines.push(`${entry.action === 'reword' ? 'pick' : entry.action} ${entry.sha}`);
      if (entry.message !== undefined) {
        const msgPath = planMessagePath(runDir, entry.sha);
        await fs.writeFile(msgPath, normalizeCommitMessage(entry.message), {
          encoding: 'utf8',
          mode: 0o600,
        });
        todoLines.push(`${amendExecLine(msgPath)}${signingTail}`);
      }
    }

    const todoPath = path.join(runDir, 'git-rebase-todo');
    const editorScriptPath = path.join(runDir, 'seq-editor.mjs');

    await fs.writeFile(todoPath, `${todoLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });

    const scriptSource =
      "import fs from 'node:fs';\nfs.copyFileSync(process.env.GIT_MCP_TODO_SRC, process.argv[2]);\n";
    await fs.writeFile(editorScriptPath, scriptSource, { encoding: 'utf8', mode: 0o700 });

    await fs.writeFile(path.join(gitDir, REBASE_TMP_POINTER_FILE), runDir, {
      encoding: 'utf8',
      mode: 0o600,
    });

    const editorCommand = `${posixShellQuote(process.execPath)} ${posixShellQuote(editorScriptPath)}`;
    return { editorCommand, todoPath };
  } catch (error) {
    await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Removes the plan's amend `exec` for the commit the rebase stopped on when it
 * is the next todo line. Skipping that commit, or continuing with nothing to
 * commit, leaves it unreplayed, and its amend would rewrite the previous commit
 * with this commit's message.
 */
async function dropStoppedCommitAmend(gitDir: string): Promise<void> {
  const [runDir, done] = await Promise.all([
    readGitDirMarker(gitDir, REBASE_TMP_POINTER_FILE),
    readGitDirMarker(gitDir, 'rebase-merge/done'),
  ]);
  // The last `done` line is the command the rebase stopped on (`pick <sha>`, `squash <sha>`, …).
  const stoppedCommand = done?.split('\n').at(-1);
  const stoppedSha = stoppedCommand?.match(/^\S+ ([0-9a-f]+)/)?.[1];
  if (runDir === null || stoppedSha === undefined) return;

  const todoPath = path.join(gitDir, 'rebase-merge', 'git-rebase-todo');
  const [next, ...rest] = (await fs.readFile(todoPath, 'utf8')).split('\n');
  if (next?.startsWith(amendExecLine(planMessagePath(runDir, stoppedSha)))) {
    await fs.writeFile(todoPath, rest.join('\n'));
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

  assertWorkingTree(repo, 'Rebasing');

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const previousHead = (await getHeadSha(repo.root, ctx)) ?? '';

    if (mode === 'abort') {
      // `git rebase --abort` resets to the pre-rebase tip.
      const origHead =
        (await readGitDirMarker(repo.gitDir, 'rebase-merge/orig-head')) ??
        (await readGitDirMarker(repo.gitDir, 'rebase-apply/orig-head'));
      const aborted = await abortOperationInProgress(
        repo,
        { kind: 'rebase', tool: 'git_rebase', previousHead, incomingHead: origHead },
        runner,
        ctx,
      );
      await cleanupRebaseTempDir(repo.gitDir);
      return { result: 'aborted', previousHead, rewritten: 0, ...aborted, nextToolSuggestions: [] };
    }

    if (mode === 'continue' || mode === 'skip') {
      const opBefore = await requireOperationInProgress(repo.gitDir, 'rebase', mode);
      let recovery: RecoveryEntry[] | undefined;
      if (mode === 'continue') {
        const { staged, unstaged } = await assertConflictsResolved(repo, 'rebase', ctx);
        // With nothing to commit, `--continue` drops the stopped commit as `--skip` does.
        if (staged.length === 0 && unstaged.length === 0) {
          await dropStoppedCommitAmend(repo.gitDir);
        }
      } else {
        // `--skip` resets the stopped commit away, conflict resolutions included.
        recovery = await captureBeforeDiscard(
          repo,
          { mode: 'skip', tool: 'git_rebase', previousHead, incomingHead: null },
          runner,
          ctx,
        );
        await dropStoppedCommitAmend(repo.gitDir);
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
                    throw signingFailedError('rebase --continue', res.stderr);
                  }
                  return res;
                },
              })
            ).result
          : await runStep();

      const statusAfter = await getRepositoryStatus(repo, ctx);
      const newHead = statusAfter.head ?? '';
      const recoveryField = recovery !== undefined ? { recovery } : {};

      const stop = describeStop(statusAfter, stepRes, input.path);
      if (stop !== undefined) {
        return { ...stop, head: newHead, previousHead, rewritten: 0, ...recoveryField };
      }

      if (stepRes.exitCode !== 0) {
        // A rebase still stopped keeps the plan's temp directory for the `exec` lines it has left.
        if (statusAfter.operation?.kind !== 'rebase') await cleanupRebaseTempDir(repo.gitDir);
        throw classifyGitStderr(stepRes.stderr || stepRes.stdout, {
          command: 'rebase',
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
        ...recoveryField,
        nextToolSuggestions: [],
      };
    }

    // mode === 'start'
    await assertNoOperationInProgress(repo.gitDir, 'rebase');

    // The schema guarantees a non-empty plan and turns a blank message into undefined.
    const planProblems: string[] = [];
    if (input.plan !== undefined) {
      if (input.autosquash) {
        planProblems.push('plan cannot be combined with autosquash.');
      }
      if (input.rebaseMerges) {
        planProblems.push('plan cannot be combined with rebaseMerges.');
      }
      const firstKept = input.plan.find((e) => e.action !== 'drop');
      if (firstKept?.action === 'squash' || firstKept?.action === 'fixup') {
        planProblems.push('The first plan entry that is not a drop cannot be squash or fixup.');
      }
      for (const [i, entry] of input.plan.entries()) {
        if (entry.action === 'reword' && entry.message === undefined) {
          planProblems.push(
            `Plan entry ${i} (${entry.commit}): reword requires a non-empty message.`,
          );
        }
        if (entry.message !== undefined && entry.action !== 'reword' && entry.action !== 'squash') {
          planProblems.push(
            `Plan entry ${i} (${entry.commit}): message is only allowed for reword or squash.`,
          );
        }
      }
    }

    if (planProblems.length > 0) {
      throw validationError(`Invalid rebase plan: ${planProblems.join(' ')}`, {
        reason: 'invalid_plan',
        problems: planProblems,
      });
    }

    // Ahead of the clean-tree and ref checks: their recoveries can't help a branch with no commits.
    if (previousHead.length === 0) {
      throw validationError('Cannot rebase a branch with no commits yet.', {
        reason: 'no_commits',
      });
    }

    const statusBefore = await assertConflictsResolved(repo, 'rebase', ctx, 'start');
    if (statusBefore.staged.length > 0 || statusBefore.unstaged.length > 0) {
      throw conflict(
        'Working tree or index has uncommitted changes; commit or stash them before rebasing.',
        {
          reason: 'local_changes_conflict',
        },
      );
    }

    const upstream = input.upstream ?? '';
    const upstreamSha = await requireRefSha(
      repo.root,
      `${upstream}^{commit}`,
      ctx,
      `Upstream ref "${upstream}" could not be resolved.`,
      { reason: 'ref_not_found', ref: upstream },
    );

    const ontoSha =
      input.onto !== undefined
        ? await requireRefSha(
            repo.root,
            `${input.onto}^{commit}`,
            ctx,
            `Onto ref "${input.onto}" could not be resolved.`,
            { reason: 'ref_not_found', ref: input.onto },
          )
        : undefined;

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
    const incomingPaths = await listDiffPaths(
      repo.root,
      { from: previousHead, to: targetBaseSha },
      runner,
      ctx,
    );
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

    let rebaseRes: GitRunResult;
    let signingWarning: string | undefined;
    let statusAfter: GitStatusResult;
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
            throw signingFailedError('rebase', res.stderr);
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

    const stop = describeStop(statusAfter, rebaseRes, input.path);
    if (stop !== undefined) {
      return { ...stop, head: newHead, previousHead, rewritten: 0, recovery };
    }

    if (rebaseRes.exitCode !== 0) {
      // A rebase still stopped keeps the plan's temp directory for the `exec` lines it has left.
      if (statusAfter.operation?.kind !== 'rebase') await cleanupRebaseTempDir(repo.gitDir);
      throw classifyGitStderr(rebaseRes.stderr || rebaseRes.stdout, {
        command: 'rebase',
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
