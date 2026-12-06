/**
 * @fileoverview Real-git tests for the operation helpers shared across the
 * read, local-write, sequencer, and remote groups: resolve-or-throw, current
 * branch, per-file diff stats, `git show` separator stripping, worktree and
 * stash listing, remote config, commit ranges, and path existence.
 * @module tests/services/shared-operations.test
 */

import path from 'node:path';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { getGitRunner, initGitRunner } from '@/services/git/git-runner.js';
import { listCommitsBetween } from '@/services/git/operations/commit-range.js';
import { readDiffFileStats } from '@/services/git/operations/diff-file-stats.js';
import { listDiffPaths, listTreePaths } from '@/services/git/operations/path-listing.js';
import { listRefs } from '@/services/git/operations/read/list-refs.js';
import {
  readCurrentBranch,
  requireRefSha,
  resolveRefSha,
} from '@/services/git/operations/ref-resolution.js';
import { readRemoteConfig } from '@/services/git/operations/remote-config.js';
import { listStashes } from '@/services/git/operations/stash-listing.js';
import { listWorktrees } from '@/services/git/operations/worktree-listing.js';
import { stripLeadingNewlines } from '@/services/git/parsers/diff.js';
import { pathExists } from '@/services/git/path-exists.js';
import { createTempDir, createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';

describe('shared operation helpers (real git)', () => {
  let repo: TempGitRepo;
  const extraCleanups: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    resetServerConfig();
    initServerConfig({});
    await initGitRunner();
  });

  beforeEach(async () => {
    repo = await createTempGitRepo();
  });

  afterEach(async () => {
    await repo.cleanup();
    while (extraCleanups.length > 0) {
      const fn = extraCleanups.pop();
      if (fn) await fn();
    }
  });

  it('requireRefSha returns the SHA or throws NotFound with the caller message and data', async () => {
    const ctx = createMockContext();
    const head = repo.git(['rev-parse', 'HEAD']).trim();
    await expect(requireRefSha(repo.dir, 'main', ctx, 'unused', { reason: 'x' })).resolves.toBe(
      head,
    );

    const err = await requireRefSha(repo.dir, 'nope', ctx, 'Reference "nope" not found.', {
      reason: 'ref_not_found',
      ref: 'nope',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    expect((err as McpError).message).toBe('Reference "nope" not found.');
    expect((err as McpError).data).toMatchObject({ reason: 'ref_not_found', ref: 'nope' });
  });

  it('resolveRefSha rejects a full-length SHA naming no object but resolves a rev:path gitlink', async () => {
    const ctx = createMockContext();
    const phantom = '0123456789abcdef0123456789abcdef01234567';
    expect(await resolveRefSha(repo.dir, phantom, ctx)).toBeNull();
    expect(await resolveRefSha(repo.dir, `${phantom}^{commit}`, ctx)).toBeNull();

    // An annotated tag still resolves to the tag object itself, not its commit.
    repo.git(['tag', '-a', 'v1', '-m', 'annotated']);
    const tagObject = repo.git(['rev-parse', 'v1']).trim();
    expect(tagObject).not.toBe(repo.git(['rev-parse', 'HEAD']).trim());
    expect(await resolveRefSha(repo.dir, 'v1', ctx)).toBe(tagObject);

    // A submodule's gitlink names a commit this repository does not hold.
    repo.git(['update-index', '--add', '--cacheinfo', `160000,${phantom},sub`]);
    repo.git(['commit', '--no-gpg-sign', '-m', 'add gitlink']);
    expect(await resolveRefSha(repo.dir, 'HEAD:sub', ctx)).toBe(phantom);
  });

  it('readCurrentBranch returns the branch, the unborn branch, or null when detached', async () => {
    const ctx = createMockContext();
    expect(await readCurrentBranch(repo.dir, ctx)).toBe('main');

    repo.git(['checkout', '--detach']);
    expect(await readCurrentBranch(repo.dir, ctx)).toBeNull();

    const unborn = await createTempGitRepo({ initialCommit: false, initialBranch: 'trunk' });
    extraCleanups.push(unborn.cleanup);
    expect(await readCurrentBranch(unborn.dir, ctx)).toBe('trunk');
  });

  it('readDiffFileStats reads a commit and a diff range, and honors emptyOnFailure', async () => {
    const ctx = createMockContext();
    const base = await repo.commitFile('a.txt', 'one\ntwo\n', 'add a');
    repo.git(['mv', 'a.txt', 'b.txt']);
    await repo.writeFile('README.md', '# Changed\nline\n');
    repo.git(['add', '-A']);
    repo.git(['commit', '--no-gpg-sign', '-m', 'rename and edit']);

    const commit = await readDiffFileStats(repo.dir, { kind: 'commit', ref: 'HEAD' }, ctx);
    const byPath = new Map(commit.files.map((f) => [f.path, f]));
    expect(byPath.get('b.txt')).toMatchObject({ change: 'renamed', from: 'a.txt' });
    expect(byPath.get('README.md')).toMatchObject({
      change: 'modified',
      insertions: 2,
      deletions: 1,
    });
    expect(commit.totals).toEqual({ files: 2, insertions: 2, deletions: 1 });

    const range = await readDiffFileStats(
      repo.dir,
      { kind: 'diff', args: ['--end-of-options', base, 'HEAD'] },
      ctx,
    );
    expect(range.files.map((f) => f.path).sort()).toEqual(['README.md', 'b.txt']);

    await expect(
      readDiffFileStats(repo.dir, { kind: 'commit', ref: 'missing-ref' }, ctx, {
        emptyOnFailure: true,
      }),
    ).resolves.toEqual({ files: [], totals: { files: 0, insertions: 0, deletions: 0 } });
    await expect(
      readDiffFileStats(repo.dir, { kind: 'commit', ref: 'missing-ref' }, ctx),
    ).rejects.toBeInstanceOf(McpError);
  });

  it('stripLeadingNewlines removes only leading blank lines', () => {
    expect(stripLeadingNewlines('\n\nM\0a.txt\0')).toBe('M\0a.txt\0');
    expect(stripLeadingNewlines('\r\nM\0a.txt\0')).toBe('M\0a.txt\0');
    expect(stripLeadingNewlines('M\0a.txt\0\n')).toBe('M\0a.txt\0\n');
  });

  it('listWorktrees lists the main and linked worktrees', async () => {
    const ctx = createMockContext();
    const parent = await createTempDir();
    extraCleanups.push(parent.cleanup);
    const linked = path.join(parent.dir, 'linked');
    repo.git(['worktree', 'add', '-b', 'feature', linked]);

    const worktrees = await listWorktrees(repo.dir, ctx);
    expect(worktrees.map((w) => w.path)).toEqual([repo.dir, linked]);
    expect(worktrees[1]).toMatchObject({ branch: 'feature' });
  });

  it('listStashes returns [] without a stash ref (bare repos included) and lists entries newest first', async () => {
    const ctx = createMockContext();
    expect(await listStashes(repo.dir, ctx)).toEqual([]);

    const bare = await createTempGitRepo({ bare: true });
    extraCleanups.push(bare.cleanup);
    expect(await listStashes(bare.dir, ctx)).toEqual([]);

    await repo.writeFile('README.md', 'first\n');
    repo.git(['stash', 'push', '-m', 'first wip']);
    await repo.writeFile('README.md', 'second\n');
    repo.git(['stash', 'push', '-m', 'second wip']);
    const stashes = await listStashes(repo.dir, ctx);
    expect(stashes.map((s) => s.selector)).toEqual(['stash@{0}', 'stash@{1}']);
    expect(stashes[0]?.message).toContain('second wip');
  });

  it('listRefs kind stashes reports an empty list on a bare repository', async () => {
    const ctx = createMockContext();
    const bare = await createTempGitRepo({ bare: true });
    extraCleanups.push(bare.cleanup);
    const result = await listRefs(
      { root: bare.dir, gitDir: bare.dir, bare: true, source: 'argument' },
      { kind: 'stashes' },
      ctx,
    );
    expect(result).toMatchObject({
      stashes: [],
      totalCount: 0,
      notice: 'No stash entries exist in this repository.',
    });
  });

  it('readRemoteConfig returns raw unredacted entries beside the redacted listing', async () => {
    const ctx = createMockContext();
    expect(await readRemoteConfig(repo.dir, ctx)).toEqual({ raw: '', remotes: [] });

    repo.git(['remote', 'add', 'origin', 'https://user:secret@example.com/repo.git']);
    const config = await readRemoteConfig(repo.dir, ctx);
    expect(config.raw).toContain('https://user:secret@example.com/repo.git');
    expect(config.remotes).toHaveLength(1);
    expect(config.remotes[0]?.name).toBe('origin');
    expect(config.remotes[0]?.fetchUrl).not.toContain('secret');
  });

  it('listCommitsBetween lists commits oldest first and [] for an unresolvable range', async () => {
    const ctx = createMockContext();
    const base = repo.git(['rev-parse', 'HEAD']).trim();
    const c1 = await repo.commitFile('one.txt', '1\n', 'one');
    const c2 = await repo.commitFile('two.txt', '2\n', 'two');
    const runner = getGitRunner();

    expect(await listCommitsBetween(repo.dir, base, c2, runner, ctx)).toEqual([c1, c2]);
    expect(await listCommitsBetween(repo.dir, c2, c2, runner, ctx)).toEqual([]);
    expect(await listCommitsBetween(repo.dir, 'missing-ref', c2, runner, ctx)).toEqual([]);
  });

  it('listDiffPaths and listTreePaths list paths, and throw when a side does not resolve', async () => {
    const ctx = createMockContext();
    const runner = getGitRunner();
    const base = repo.git(['rev-parse', 'HEAD']).trim();
    await repo.commitFile('dir with space/a.txt', 'a\n', 'add a');
    await repo.commitFile('b.txt', 'b\n', 'add b');

    expect(await listDiffPaths(repo.dir, { from: base, to: 'HEAD' }, runner, ctx)).toEqual([
      'b.txt',
      'dir with space/a.txt',
    ]);
    expect(await listDiffPaths(repo.dir, { from: 'HEAD', to: 'HEAD' }, runner, ctx)).toEqual([]);
    expect(await listTreePaths(repo.dir, 'HEAD', runner, ctx)).toEqual([
      'README.md',
      'b.txt',
      'dir with space/a.txt',
    ]);

    const notFound = { code: JsonRpcErrorCode.NotFound, data: { reason: 'ref_not_found' } };
    await expect(
      listDiffPaths(repo.dir, { from: base, to: 'missing-ref' }, runner, ctx),
    ).rejects.toMatchObject(notFound);
    await expect(listTreePaths(repo.dir, 'missing-ref', runner, ctx)).rejects.toMatchObject(
      notFound,
    );
  });

  it('pathExists reports files and directories, and false for a missing path', async () => {
    expect(await pathExists(path.join(repo.dir, 'README.md'))).toBe(true);
    expect(await pathExists(path.join(repo.dir, '.git'))).toBe(true);
    expect(await pathExists(path.join(repo.dir, 'missing'))).toBe(false);
  });
});
