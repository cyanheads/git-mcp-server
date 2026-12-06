/**
 * @fileoverview Real-git tests for `listDiffPaths`, the path listing that
 * recovery capture probes before a mutation: both sides of a
 * rename are listed, so an operation that writes a renamed-away path back
 * pins the ignored file standing there first.
 * @module tests/services/path-listing.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { getGitRunner, initGitRunner, resetGitRunner } from '@/services/git/git-runner.js';
import { listDiffPaths } from '@/services/git/operations/path-listing.js';
import { revertOperation } from '@/services/git/operations/sequencer/commit-replay.js';
import { createTempGitRepo, type TempGitRepo, toResolvedRepo } from '../helpers/git-test-repo.js';

const RENAMED_BODY = 'line 1\nline 2\nline 3\nline 4\n';

describe('listDiffPaths', () => {
  let repo: TempGitRepo;

  beforeEach(async () => {
    resetServerConfig();
    resetGitRunner();
    initServerConfig({});
    await initGitRunner();
    repo = await createTempGitRepo();
  });

  afterEach(async () => {
    await repo.cleanup();
    resetGitRunner();
    resetServerConfig();
  });

  it('lists both the source and the destination of a rename', async () => {
    const before = await repo.commitFile('old.txt', RENAMED_BODY, 'feat: add old');
    repo.git(['mv', 'old.txt', 'new.txt']);
    repo.git(['commit', '-m', 'refactor: rename old to new']);

    expect(
      await listDiffPaths(
        repo.dir,
        { from: before, to: 'HEAD' },
        getGitRunner(),
        createMockContext(),
      ),
    ).toEqual(['old.txt', 'new.txt']);
  });

  it('lets git_revert with mainline pin an ignored file where a reverted rename writes the old path back', async () => {
    await repo.commitFile('old.txt', RENAMED_BODY, 'feat: add old');
    repo.git(['switch', '-c', 'side']);
    repo.git(['mv', 'old.txt', 'new.txt']);
    repo.git(['commit', '-m', 'refactor: rename old to new']);
    repo.git(['switch', 'main']);
    await repo.commitFile('other.txt', 'other\n', 'feat: add other');
    repo.git(['merge', '--no-ff', 'side', '-m', 'merge: side']);
    const mergeSha = repo.git(['rev-parse', 'HEAD']).trim();
    await repo.commitFile('.gitignore', 'old.txt\n', 'chore: ignore old.txt');
    await repo.writeFile('old.txt', 'precious ignored content\n');

    const res = await revertOperation(
      toResolvedRepo(repo),
      { mode: 'start', commits: [mergeSha], mainline: 1 },
      createMockContext(),
    );

    expect(res.result).toBe('applied');
    // The revert wrote the tracked file back over the ignored one.
    expect(await fs.readFile(path.join(repo.dir, 'old.txt'), 'utf8')).toBe(RENAMED_BODY);
    expect(res.recovery).toEqual([expect.objectContaining({ kind: 'files', paths: ['old.txt'] })]);
    expect(repo.git(['show', `${res.recovery?.[0]?.hash}:old.txt`])).toBe(
      'precious ignored content\n',
    );
  });
});
