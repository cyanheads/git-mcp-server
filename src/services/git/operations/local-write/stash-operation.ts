/**
 * @fileoverview `stashOperation` backing `git_stash`: push, pop, apply, drop,
 * and clear, with working-tree capture before applying and recovery pins on
 * every stash entry removed.
 * @module services/git/operations/local-write/stash-operation
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { classifyGitStderr, getGitRunner, withRepoWriteLock } from '../../git-runner.js';
import { captureRef, captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { ConflictEntry, RecoveryEntry, ResolvedRepo } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { buildSequencerSuggestions, type NextToolSuggestion } from '../next-tool-suggestions.js';
import { listDiffPaths, listTreePaths } from '../path-listing.js';
import { getHeadSha, requireRefSha, resolveRefSha } from '../ref-resolution.js';
import { getRepositoryStatus, type StatusCounts, toStatusCounts } from '../repository-status.js';
import { listStashes } from '../stash-listing.js';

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
  assertWorkingTree(repo, 'Stashing');

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (input.mode === 'push') {
      if (input.paths && input.paths.length > 0) {
        await assertRepoFilePathsInsideBaseDir(repo.root, input.paths, ctx);
      }

      /**
       * After saving the changes, git writes every changed path back, deleting
       * what replaced a tracked file on disk: untracked files under a directory
       * now at its path, which no stash entry holds without `includeUntracked`.
       */
      const headSha = await getHeadSha(repo.root, ctx);
      let capture: RecoveryEntry | null = null;
      if (headSha !== null) {
        const scope = input.paths !== undefined ? { paths: input.paths } : {};
        const [unstaged, staged] = await Promise.all([
          listDiffPaths(repo.root, { cached: false, ...scope }, runner, ctx),
          listDiffPaths(repo.root, { cached: true, ...scope }, runner, ctx),
        ]);
        capture = await captureWorkingTreeAndPaths({
          root: repo.root,
          gitDir: repo.gitDir,
          tool: 'git_stash',
          mode: 'push',
          includeTracked: false,
          incomingPaths: [...unstaged, ...staged],
          // `keepIndex` writes the index's files back too.
          ...(input.keepIndex ? {} : { incomingTrees: [headSha] }),
          runner,
          ctx,
        });
      }

      const args: string[] = ['stash', 'push'];
      if (input.includeUntracked) args.push('--include-untracked');
      if (input.keepIndex) args.push('--keep-index');
      if (input.message !== undefined) args.push(`--message=${input.message}`);
      if (input.paths && input.paths.length > 0) args.push('--', ...input.paths);

      const res = await runner.exec(args, { cwd: repo.root, isWrite: true }, ctx);
      if (res.stdout.toLowerCase().includes('no local changes to save')) {
        throw validationError('No local changes to stash.', {
          reason: 'no_local_changes',
        });
      }

      const [stashes, status] = await Promise.all([
        listStashes(repo.root, ctx),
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
        ...(capture !== null ? { recovery: [capture] } : {}),
        nextToolSuggestions: [],
        status: toStatusCounts(status),
      };
    }

    if (input.mode === 'pop' || input.mode === 'apply') {
      const selector = normalizeStashSelector(input.stash);
      const stashes = await listStashes(repo.root, ctx);
      const matched = stashes.find((s) => s.selector === selector || s.hash === selector);

      let stashHash: string;
      let stashMessage: string;
      let resolvedSelector: string;

      if (matched !== undefined) {
        stashHash = matched.hash;
        stashMessage = matched.message;
        resolvedSelector = matched.selector;
      } else if (input.mode === 'apply') {
        // `apply` also takes a stash-shaped commit by hash (a pinned stash or files capture),
        // which has the index commit as its second parent.
        const notFoundData = { reason: 'stash_not_found', stash: selector };
        stashHash = await requireRefSha(
          repo.root,
          `${selector}^{commit}`,
          ctx,
          `Stash entry "${selector}" was not found.`,
          notFoundData,
        );
        await requireRefSha(
          repo.root,
          `${stashHash}^2`,
          ctx,
          `"${selector}" is not a stash entry or a stash-shaped recovery commit.`,
          notFoundData,
        );
        stashMessage = '';
        resolvedSelector = selector;
      } else {
        throw notFound(`Stash entry "${selector}" was not found.`, {
          reason: 'stash_not_found',
          stash: selector,
        });
      }

      const [trackedPaths, untrackedParent] = await Promise.all([
        listDiffPaths(repo.root, { from: `${stashHash}^1`, to: stashHash }, runner, ctx),
        resolveRefSha(repo.root, `${stashHash}^3`, ctx),
      ]);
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
          incomingTrees: untrackedParent !== null ? [stashHash, untrackedParent] : [stashHash],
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

        throw classifyGitStderr(applyRes.stderr || applyRes.stdout, {
          command: 'stash',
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
      const stashes = await listStashes(repo.root, ctx);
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
    const stashes = await listStashes(repo.root, ctx);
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
