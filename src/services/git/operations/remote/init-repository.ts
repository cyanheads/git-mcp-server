/**
 * @fileoverview `git_init` domain operation: initializes (or safely
 * re-initializes) a repository after parent-directory and `GIT_BASE_DIR`
 * containment checks (a bare one only outside every working tree), with an
 * initial-branch fallback for git 2.24–2.27,
 * optionally activating it as the session working directory.
 * @module services/git/operations/remote/init-repository
 */

import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { getGitRunner } from '../../git-runner.js';
import { pathExists } from '../../path-exists.js';
import {
  assertBareTargetOutsideWorkingTrees,
  assertPathInsideBaseDir,
  hasSessionStorage,
  setSessionWorkingDir,
} from '../../working-directory.js';
import { readCurrentBranch } from '../ref-resolution.js';

/** Input parameters for `initRepository`. */
export interface InitRepositoryInput {
  bare?: boolean | undefined;
  initialBranch?: string | undefined;
  path: string;
  setWorkingDir?: boolean | undefined;
}

/** Output payload for `initRepository`. */
export interface InitRepositoryResult {
  bare: boolean;
  branch: string | null;
  reinitialized: boolean;
  root: string;
  workingDirSet: boolean;
}

/** `fs.stat`, or `null` when the path is missing (including below an ancestor that is a file). */
function statIfPresent(targetPath: string): Promise<Stats | null> {
  return fs.stat(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
}

/**
 * Initializes a new git repository (or safely re-initializes an existing one)
 * after verifying parent directory existence and `GIT_BASE_DIR` containment.
 */
export async function initRepository(
  input: InitRepositoryInput,
  ctx: Context,
): Promise<InitRepositoryResult> {
  const initialBranch = input.initialBranch ?? 'main';
  const isBare = input.bare === true;
  const { baseDir } = getServerConfig();
  if (!path.isAbsolute(input.path) && baseDir === undefined) {
    throw validationError(
      `Init path "${input.path}" must be an absolute path when GIT_BASE_DIR is not configured.`,
      { reason: 'path_not_absolute', path: input.path },
    );
  }
  // No ctx: its hint (git_set_working_dir) cannot fix an init target, so git_init's declared
  // outside_base_dir recovery reaches the caller instead.
  const resolvedTarget = await assertPathInsideBaseDir(
    baseDir === undefined ? input.path : path.resolve(baseDir, input.path),
  );
  if (isBare) await assertBareTargetOutsideWorkingTrees(resolvedTarget);

  const targetStat = await statIfPresent(resolvedTarget);
  if (targetStat !== null && !targetStat.isDirectory()) {
    throw conflict(`Target path "${resolvedTarget}" already exists and is not a directory.`, {
      reason: 'path_exists',
      path: resolvedTarget,
    });
  }
  if (targetStat === null) {
    const parentDir = path.dirname(resolvedTarget);
    if (!(await statIfPresent(parentDir))?.isDirectory()) {
      throw notFound(`Parent directory "${parentDir}" does not exist or is not a directory.`, {
        reason: 'path_not_found',
        path: parentDir,
      });
    }
  }

  /**
   * Re-initialize an existing repository only in its own layout: `git init
   * --bare` on a working tree writes bare-repository files into it, and a plain
   * `git init` inside a bare repository nests a new `.git` there.
   */
  const [hasGitDir, hasHead, hasObjects] = await Promise.all([
    pathExists(path.join(resolvedTarget, '.git')),
    pathExists(path.join(resolvedTarget, 'HEAD')),
    pathExists(path.join(resolvedTarget, 'objects')),
  ]);
  const hasBareLayout = !hasGitDir && hasHead && hasObjects;
  if (isBare ? hasGitDir : hasBareLayout) {
    throw conflict(
      `Target "${resolvedTarget}" already holds a ${isBare ? 'non-bare' : 'bare'} repository; pass bare: ${!isBare} to re-initialize it.`,
      { reason: 'bare_mismatch', path: resolvedTarget, bare: !isBare },
    );
  }
  const reinitialized = hasGitDir || hasBareLayout;

  const runner = getGitRunner();
  const version = runner.getVersion();
  const supportsInitialBranchFlag =
    version.major > 2 || (version.major === 2 && version.minor >= 28);

  const initArgs: string[] = ['init', '--quiet'];
  if (isBare) initArgs.push('--bare');
  if (supportsInitialBranchFlag) {
    initArgs.push(`--initial-branch=${initialBranch}`);
  }
  initArgs.push('--', resolvedTarget);

  ctx.log.info('Initializing git repository', {
    target: resolvedTarget,
    initialBranch,
    bare: isBare,
    reinitialized,
  });

  await runner.exec(initArgs, { isWrite: true }, ctx);

  const root = await assertPathInsideBaseDir(resolvedTarget);

  // Fallback for git 2.24–2.27 (before `--initial-branch` existed) on fresh repos.
  if (!supportsInitialBranchFlag && !reinitialized) {
    await runner.exec(
      ['symbolic-ref', 'HEAD', `refs/heads/${initialBranch}`],
      { cwd: root, isWrite: true },
      ctx,
    );
  }

  const branch = await readCurrentBranch(root, ctx);

  const wantSetWorkingDir = input.setWorkingDir ?? true;
  let workingDirSet = false;
  if (wantSetWorkingDir) {
    if (isBare) {
      ctx.enrich.notice(
        'Skipped setting the session working directory because the initialized repository is bare.',
      );
    } else if (!hasSessionStorage(ctx)) {
      ctx.enrich.notice(
        'Skipped setting the session working directory because this HTTP connection has no session; pass path on subsequent calls.',
      );
    } else {
      await setSessionWorkingDir(ctx, root);
      workingDirSet = true;
    }
  }

  ctx.enrich({ resolvedRepo: { root, source: 'argument' } });

  return {
    root,
    branch,
    bare: isBare,
    reinitialized,
    workingDirSet,
  };
}
