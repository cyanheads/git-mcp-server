/**
 * @fileoverview Non-expiring recovery capture service. Before destructive git
 * operations, captures tracked working-tree changes (including conflict
 * markers/resolutions), index state, at-risk untracked/ignored files, or
 * replaced refs, and pins them under `refs/git-mcp-server/recovery/`. Any
 * capture failure throws `capture_failed` before the destructive command runs.
 * @module services/git/recovery
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { internalError, McpError } from '@cyanheads/mcp-ts-core/errors';
import { type GitRunner, redactCredentials } from './git-runner.js';
import { RECOVERY_REF_PREFIX } from './parsers/refs.js';
import type { RecoveryEntry, RecoveryKind } from './types.js';

const LS_FILES_CHUNK_SIZE = 50;

/** Fallback author/committer identity used only when the repo has none configured. */
const FALLBACK_RECOVERY_IDENT: Record<string, string> = {
  GIT_AUTHOR_NAME: 'git-mcp-server',
  GIT_AUTHOR_EMAIL: 'recovery@git-mcp-server.local',
  GIT_COMMITTER_NAME: 'git-mcp-server',
  GIT_COMMITTER_EMAIL: 'recovery@git-mcp-server.local',
};

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function errorStderr(error: unknown): string {
  if (error instanceof McpError && typeof error.data?.stderr === 'string') {
    return error.data.stderr;
  }
  if (error instanceof Error) {
    return redactCredentials(error.message);
  }
  return String(error);
}

function wrapCaptureError(step: string, error: unknown): McpError {
  const stderr = errorStderr(error);
  return internalError(
    `Recovery capture failed at step "${step}"; nothing was changed: ${stderr}`,
    {
      reason: 'capture_failed',
      step,
      stderr,
    },
    { cause: error },
  );
}

/**
 * Lists the directories that incoming paths pass through which exist on disk
 * as a file or symlink. Git replaces such a file to create the directory, so
 * it is probed like an incoming path; a real directory is not, which keeps a
 * large untracked tree (such as `node_modules/`) out of the probe.
 */
async function findFilesBlockingDirectories(
  root: string,
  incomingPaths: readonly string[],
): Promise<string[]> {
  const ancestors = new Set<string>();
  for (const incoming of incomingPaths) {
    const segments = incoming.split('/');
    for (let depth = 1; depth < segments.length; depth += 1) {
      ancestors.add(segments.slice(0, depth).join('/'));
    }
  }

  const blocking: string[] = [];
  for (const dir of ancestors) {
    try {
      if (!(await fs.lstat(path.join(root, dir))).isDirectory()) {
        blocking.push(dir);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  return blocking;
}

/**
 * Probes incoming paths, plus any file standing where an incoming directory
 * goes, with chunked `git ls-files -o -z -- <chunk>` (never `--directory`) to
 * find untracked and ignored files that an incoming git operation would
 * overwrite.
 */
async function findAtRiskUntrackedPaths(
  root: string,
  incomingPaths: readonly string[],
  runner: GitRunner,
  ctx?: Context,
): Promise<string[]> {
  const uniqueIncoming = [...new Set(incomingPaths.filter((p) => p.length > 0))];
  if (uniqueIncoming.length === 0) return [];
  const probes = [...uniqueIncoming, ...(await findFilesBlockingDirectories(root, uniqueIncoming))];

  const atRisk = new Set<string>();
  for (const chunk of chunkArray(probes, LS_FILES_CHUNK_SIZE)) {
    const res = await runner.exec(
      ['ls-files', '-o', '-z', '--', ...chunk],
      { cwd: root, isWrite: false },
      ctx,
    );
    for (const token of res.stdout.split('\0')) {
      if (token.length > 0) {
        atRisk.add(token);
      }
    }
  }

  return [...atRisk];
}

/** Runs `git commit-tree`, retrying with fallback recovery identity if git has no user configured. */
async function runCommitTree(
  root: string,
  args: readonly string[],
  runner: GitRunner,
  ctx?: Context,
): Promise<string> {
  try {
    const res = await runner.exec(['commit-tree', ...args], { cwd: root, isWrite: true }, ctx);
    return res.stdout.trim();
  } catch (error) {
    const msg = errorStderr(error).toLowerCase();
    if (
      msg.includes('author identity unknown') ||
      msg.includes('committer identity unknown') ||
      msg.includes('tell me who you are') ||
      msg.includes('unable to auto-detect')
    ) {
      const retry = await runner.exec(
        ['commit-tree', ...args],
        { cwd: root, isWrite: true, env: FALLBACK_RECOVERY_IDENT },
        ctx,
      );
      return retry.stdout.trim();
    }
    throw error;
  }
}

/**
 * Pins an object hash under a unique create-only recovery reference:
 * `refs/git-mcp-server/recovery/<epoch-ms>-<tool>-<kind>-<shortHash>`.
 */
async function pinRecoveryRef(
  root: string,
  tool: string,
  kind: RecoveryKind,
  hash: string,
  runner: GitRunner,
  ctx?: Context,
): Promise<string> {
  const shortHash = hash.slice(0, 7);
  let epochMs = Date.now();

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const refName = `${RECOVERY_REF_PREFIX}${epochMs}-${tool}-${kind}-${shortHash}`;
    const res = await runner.exec(
      ['update-ref', refName, hash, ''],
      { cwd: root, isWrite: true, allowNonZeroExit: [1, 128] },
      ctx,
    );
    if (res.exitCode === 0) {
      return refName;
    }
    // Same-millisecond ref collision: advance timestamp by 1 ms and retry.
    if (res.stderr.toLowerCase().includes('already exists') && attempt < 4) {
      epochMs += 1;
      continue;
    }
    throw new Error(res.stderr.trim() || `git update-ref exited with code ${res.exitCode}`);
  }

  throw new Error('Exhausted unique ref name attempts while pinning recovery ref.');
}

/** Options for capturing tracked changes and/or at-risk untracked/ignored files. */
export interface CaptureFilesOptions {
  ctx?: Context;
  /** Already-identified untracked paths to capture without re-probing (e.g., force worktree remove). */
  explicitUntrackedPaths?: readonly string[];
  gitDir: string;
  /** Whether to stage tracked working-tree modifications (`git add -u`). */
  includeTracked: boolean;
  /** Incoming paths to probe via `findAtRiskUntrackedPaths` for untracked/ignored collisions. */
  incomingPaths?: readonly string[];
  mode: string;
  root: string;
  runner: GitRunner;
  tool: string;
}

/**
 * Builds a stash-shaped recovery commit on a temporary index (never touching
 * the working tree, real index, or user's stash list) and pins it under
 * `refs/git-mcp-server/recovery/`.
 *
 * Returns `null` only when `includeTracked` is false and no at-risk untracked
 * paths exist to capture. Throws `capture_failed` on any failure.
 */
export async function captureWorkingTreeAndPaths(
  options: CaptureFilesOptions,
): Promise<RecoveryEntry | null> {
  const { root, gitDir, tool, mode, includeTracked, runner, ctx } = options;

  let currentStep = 'probe-at-risk-paths';
  try {
    const probedAtRisk = options.incomingPaths
      ? await findAtRiskUntrackedPaths(root, options.incomingPaths, runner, ctx)
      : [];
    const untrackedToCapture = [
      ...new Set([...probedAtRisk, ...(options.explicitUntrackedPaths ?? [])]),
    ];

    if (!includeTracked && untrackedToCapture.length === 0) {
      return null;
    }

    // Determine whether HEAD exists (unborn repository check).
    currentStep = 'resolve-head';
    const headRes = await runner.exec(
      ['rev-parse', '--verify', '--quiet', 'HEAD'],
      { cwd: root, isWrite: false, allowNonZeroExit: [1, 128] },
      ctx,
    );
    const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined;

    // Both commits are built on a temporary index inside gitDir, copied from the real one.
    currentStep = 'temp-index-setup';
    const tmpIndexPath = path.join(gitDir, `git-mcp-recovery-index-${randomUUID()}`);
    const realIndexPath = path.join(gitDir, 'index');
    // Literal pathspecs: every path below is a file name, never a glob or magic.
    const tmpEnv = { GIT_INDEX_FILE: tmpIndexPath, GIT_LITERAL_PATHSPECS: '1' };
    const copyRealIndex = async (): Promise<void> => {
      try {
        await fs.copyFile(realIndexPath, tmpIndexPath);
      } catch (copyErr) {
        if ((copyErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw copyErr;
        }
      }
    };

    let captureCommitSha: string;
    try {
      await copyRealIndex();

      // Step 1: Build index commit (skipped on an unborn repository).
      let indexCommitSha: string | undefined;
      if (headSha) {
        currentStep = 'index-commit';
        const unmergedRes = await runner.exec(
          ['ls-files', '--unmerged', '-z'],
          { cwd: root, isWrite: false },
          ctx,
        );
        const unmergedPaths = [
          ...new Set(
            unmergedRes.stdout
              .split('\0')
              .filter(Boolean)
              .map((entry) => entry.slice(entry.indexOf('\t') + 1)),
          ),
        ];
        // write-tree refuses unmerged entries: each conflicted path takes HEAD's
        // version in the snapshot, while staged (stage-0) resolutions keep theirs.
        for (const chunk of chunkArray(unmergedPaths, LS_FILES_CHUNK_SIZE)) {
          await runner.exec(
            ['reset', '-q', '--end-of-options', headSha, '--', ...chunk],
            { cwd: root, isWrite: true, env: tmpEnv },
            ctx,
          );
        }
        const indexTreeRes = await runner.exec(
          ['write-tree'],
          { cwd: root, isWrite: true, env: tmpEnv },
          ctx,
        );
        indexCommitSha = await runCommitTree(
          root,
          [
            indexTreeRes.stdout.trim(),
            '-p',
            headSha,
            '-m',
            `git-mcp-server: index before ${tool} ${mode}`,
          ],
          runner,
          ctx,
        );
        if (unmergedPaths.length > 0) {
          // Restore the conflict stages so `add -u` records every conflicted path's working-tree content.
          await copyRealIndex();
        }
      }

      // Step 2: Build working-tree commit.
      if (includeTracked) {
        currentStep = 'stage-tracked';
        await runner.exec(['add', '-u'], { cwd: root, isWrite: true, env: tmpEnv }, ctx);
      }

      if (untrackedToCapture.length > 0) {
        currentStep = 'stage-untracked';
        for (const chunk of chunkArray(untrackedToCapture, LS_FILES_CHUNK_SIZE)) {
          await runner.exec(
            ['add', '-f', '--', ...chunk],
            { cwd: root, isWrite: true, env: tmpEnv },
            ctx,
          );
        }
      }

      currentStep = 'write-worktree-tree';
      const wtTreeRes = await runner.exec(
        ['write-tree'],
        { cwd: root, isWrite: true, env: tmpEnv },
        ctx,
      );
      const wtTree = wtTreeRes.stdout.trim();

      currentStep = 'commit-worktree-tree';
      const commitArgs: string[] = [wtTree];
      if (headSha && indexCommitSha) {
        commitArgs.push('-p', headSha, '-p', indexCommitSha);
      }
      commitArgs.push('-m', `git-mcp-server: before ${tool} ${mode}`);

      captureCommitSha = await runCommitTree(root, commitArgs, runner, ctx);
    } finally {
      await fs.rm(tmpIndexPath, { force: true }).catch(() => {});
      await fs.rm(`${tmpIndexPath}.lock`, { force: true }).catch(() => {});
    }

    // Step 3: Pin the capture commit under a create-only server-owned ref.
    currentStep = 'pin-ref';
    const ref = await pinRecoveryRef(root, tool, 'files', captureCommitSha, runner, ctx);

    return {
      ref,
      hash: captureCommitSha,
      kind: 'files',
      ...(untrackedToCapture.length > 0 ? { paths: untrackedToCapture } : {}),
    };
  } catch (error) {
    throw wrapCaptureError(currentStep, error);
  }
}

/** Options for pinning an existing commit, tag, or stash object under recovery. */
export interface CaptureRefOptions {
  ctx?: Context;
  hash: string;
  kind: 'tip' | 'stash' | 'tag';
  root: string;
  runner: GitRunner;
  tool: string;
}

/**
 * Pins an existing object (`tip`, `stash`, or `tag`) under a create-only
 * `refs/git-mcp-server/recovery/` reference. Throws `capture_failed` on error.
 */
export async function captureRef(options: CaptureRefOptions): Promise<RecoveryEntry> {
  try {
    const ref = await pinRecoveryRef(
      options.root,
      options.tool,
      options.kind,
      options.hash,
      options.runner,
      options.ctx,
    );
    return {
      ref,
      hash: options.hash,
      kind: options.kind,
    };
  } catch (error) {
    throw wrapCaptureError('pin-ref', error);
  }
}
