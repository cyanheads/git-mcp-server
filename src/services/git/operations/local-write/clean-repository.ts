/**
 * @fileoverview `cleanRepository` backing `git_clean`: previews or permanently
 * deletes untracked files and directories behind a digest-bound destructive
 * confirmation.
 * @module services/git/operations/local-write/clean-repository
 */

import { createHash } from 'node:crypto';
import type { Context } from '@cyanheads/mcp-ts-core';
import { requireDestructiveConfirmation } from '../../confirmation.js';
import { getGitRunner, withRepoWriteLock } from '../../git-runner.js';
import { parseCleanOutput } from '../../parsers/clean.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { CleanResult, ResolvedRepo } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { posixShellQuote } from '../posix-shell-quote.js';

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
  const paths = input.paths ?? [];

  assertWorkingTree(repo, 'Cleaning');
  await assertRepoFilePathsInsideBaseDir(repo.root, paths, ctx);

  const runner = getGitRunner();
  const buildCleanArgs = (dryRun: boolean): string[] => {
    const args: string[] = ['clean', dryRun ? '-n' : '-f'];
    if (directories) args.push('-d');
    if (ignored) args.push('-x');
    // NEVER pass `--end-of-options` before `--` on `git clean`.
    args.push('--', ...paths);
    return args;
  };

  if (preview) {
    const res = await runner.exec(buildCleanArgs(true), { cwd: repo.root }, ctx);
    return parseCleanOutput(res.stdout, true);
  }

  return withRepoWriteLock(repo.root, async () => {
    const previewRes = await runner.exec(buildCleanArgs(true), { cwd: repo.root }, ctx);
    const previewParsed = parseCleanOutput(previewRes.stdout, true);
    const sortedFiles = previewParsed.files.toSorted();
    const sortedDirs = previewParsed.directories.toSorted();
    // The approval binds the exact set the preview listed, so a file that appears later is never covered by it.
    const previewDigest = createHash('sha256')
      .update(JSON.stringify({ directories: sortedDirs, files: sortedFiles }))
      .digest('hex');

    const pathScope = paths.length > 0 ? paths.join(', ') : '<all>';
    const targetKey = `${repo.root}|d=${directories}|x=${ignored}|paths=${JSON.stringify(paths)}|digest=${previewDigest}`;
    const cliFlags = `-f${directories ? 'd' : ''}${ignored ? 'x' : ''}`;
    const cliPaths = paths.length > 0 ? ` -- ${paths.map(posixShellQuote).join(' ')}` : '';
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
