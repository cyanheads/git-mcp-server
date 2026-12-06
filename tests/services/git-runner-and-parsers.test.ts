/**
 * @fileoverview Real-git tests for `GitRunner`, pure output parsers, diff driver
 * and color immunity, credential URL redaction, per-root write serialization,
 * cross-process lock retry, and AbortController process-group cancellation.
 * @module tests/services/git-runner-and-parsers.test
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import {
  getGitRunner,
  initGitRunner,
  redactCredentials,
  resetGitRunner,
  withRepoWriteLock,
} from '@/services/git/git-runner.js';
import { diffRepository, logRepository, showObject } from '@/services/git/operations/read-ops.js';
import {
  mergeDiffStats,
  parseBlamePorcelain,
  parseCleanOutput,
  parseNameStatusZ,
  parseNumstatZ,
  parseStatusPorcelainV2,
  parseTagsForEachRef,
  splitAndBudgetPatch,
  TAG_FOR_EACH_REF_FORMAT,
  unescapeGitCQuotedPath,
} from '@/services/git/parsers/index.js';
import type { ResolvedRepo } from '@/services/git/types.js';
import { createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/;

function toResolvedRepo(repo: TempGitRepo): ResolvedRepo {
  return {
    root: repo.dir,
    gitDir: path.join(repo.dir, '.git'),
    bare: false,
    source: 'argument',
  };
}

describe('GitRunner and real-git parsers', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', os.devNull);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    resetServerConfig();
    resetGitRunner();
    initServerConfig({});
    await initGitRunner();
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    resetGitRunner();
    resetServerConfig();
    vi.unstubAllEnvs();
  });

  async function makeRepo(options?: Parameters<typeof createTempGitRepo>[0]): Promise<TempGitRepo> {
    const repo = await createTempGitRepo(options);
    cleanups.push(repo.cleanup);
    return repo;
  }

  describe('parseStatusPorcelainV2', () => {
    it('parses staged renames and copies with spaces in both paths from real git output', async () => {
      const repo = await makeRepo();
      const renameBody = Array.from(
        { length: 12 },
        (_, idx) => `rename line ${idx} unique alpha payload`,
      ).join('\n');
      const copyBody = Array.from(
        { length: 12 },
        (_, idx) => `copy line ${idx} distinct beta payload`,
      ).join('\n');
      await repo.commitFile('old name.txt', `${renameBody}\n`, 'feat: add spaced rename source');
      await repo.commitFile('src copy.txt', `${copyBody}\n`, 'feat: add spaced copy source');

      // Stage a rename with spaces in both paths.
      repo.git(['mv', 'old name.txt', 'new name.txt']);

      // Modify `src copy.txt` slightly and stage an identical copy so `status.renames=copies`
      // detects the copy from `src copy.txt` (git's copy detector scans modified sources).
      await repo.writeFile('src copy.txt', `${copyBody}\nminor tweak\n`);
      await repo.writeFile('dst copy.txt', `${copyBody}\n`);
      repo.git(['add', '--', 'src copy.txt', 'dst copy.txt']);
      repo.git(['config', 'status.renames', 'copies']);

      const runner = getGitRunner();
      const res = await runner.exec(['status', '--porcelain=v2', '--branch', '-z'], {
        cwd: repo.dir,
      });

      const parsed = parseStatusPorcelainV2(res.stdout);
      expect(parsed.branch).toBe('main');
      expect(parsed.isClean).toBe(false);

      const renamed = parsed.staged.find((entry) => entry.path === 'new name.txt');
      expect(renamed).toEqual({
        path: 'new name.txt',
        from: 'old name.txt',
        change: 'renamed',
      });

      const copied = parsed.staged.find((entry) => entry.path === 'dst copy.txt');
      expect(copied).toEqual({
        path: 'dst copy.txt',
        from: 'src copy.txt',
        change: 'copied',
      });
    });

    it('parses all 7 porcelain v2 conflict XY kinds from real git unmerged index entries', async () => {
      const repo = await makeRepo();

      // Create real blob objects in the temp repo and populate all 7 unmerged stage combinations.
      const baseBlob = repo.git(['hash-object', '-w', '--stdin'], {}).trim();
      const blobA = repo.git(['rev-parse', 'HEAD:README.md']).trim();
      await repo.writeFile('alt.txt', 'alt content\n');
      const blobB = repo.git(['hash-object', '-w', 'alt.txt']).trim();
      await fs.rm(path.join(repo.dir, 'alt.txt'));

      const indexSpec = [
        // UU: base (1), ours (2), theirs (3)
        `100644 ${baseBlob} 1\tuu-file.txt`,
        `100644 ${blobA} 2\tuu-file.txt`,
        `100644 ${blobB} 3\tuu-file.txt`,
        // AA: ours (2), theirs (3)
        `100644 ${blobA} 2\taa-file.txt`,
        `100644 ${blobB} 3\taa-file.txt`,
        // DU: base (1), theirs (3)
        `100644 ${baseBlob} 1\tdu-file.txt`,
        `100644 ${blobB} 3\tdu-file.txt`,
        // UD: base (1), ours (2)
        `100644 ${baseBlob} 1\tud-file.txt`,
        `100644 ${blobA} 2\tud-file.txt`,
        // AU: ours (2) only
        `100644 ${blobA} 2\tau-file.txt`,
        // UA: theirs (3) only
        `100644 ${blobB} 3\tua-file.txt`,
        // DD: base (1) only
        `100644 ${baseBlob} 1\tdd-file.txt`,
      ].join('\n');

      const runner = getGitRunner();
      // Populate unmerged stages using real git update-index.
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['update-index', '--index-info'], {
        cwd: repo.dir,
        input: `${indexSpec}\n`,
        encoding: 'utf8',
      });

      const statusRes = await runner.exec(['status', '--porcelain=v2', '--branch', '-z'], {
        cwd: repo.dir,
      });

      const parsed = parseStatusPorcelainV2(statusRes.stdout);
      const byPath = new Map(parsed.conflicts.map((c) => [c.path, c.kind]));

      expect(parsed.conflicts).toHaveLength(7);
      expect(byPath.get('uu-file.txt')).toBe('both-modified');
      expect(byPath.get('aa-file.txt')).toBe('both-added');
      expect(byPath.get('du-file.txt')).toBe('deleted-by-us');
      expect(byPath.get('ud-file.txt')).toBe('deleted-by-them');
      expect(byPath.get('au-file.txt')).toBe('added-by-us');
      expect(byPath.get('ua-file.txt')).toBe('added-by-them');
      expect(byPath.get('dd-file.txt')).toBe('both-deleted');
    });
  });

  describe('diff parsers, budgeting, and generated lockfile exclusion', () => {
    it('parses real --numstat -z, --name-status -z, excludes lockfiles, and budgets on file boundaries', async () => {
      const repo = await makeRepo();
      const baseText = Array.from({ length: 10 }, (_, i) => `original line ${i}`).join('\n');
      await repo.commitFile('old file.txt', `${baseText}\n`, 'feat: add spaced file');
      await repo.commitFile('alpha.txt', 'alpha-1\nalpha-2\n', 'feat: add alpha');
      await repo.commitFile('zeta.txt', 'zeta-1\nzeta-2\n', 'feat: add zeta');
      await repo.commitFile('package-lock.json', '{"lockfileVersion": 3}\n', 'chore: add lockfile');

      // Create rename with spaces, edits to alpha & zeta, and a noisy lockfile change.
      repo.git(['mv', 'old file.txt', 'renamed file.txt']);
      await repo.writeFile('renamed file.txt', `${baseText}\nappended line\n`);
      await repo.writeFile('alpha.txt', 'alpha-1\nalpha-changed\n');
      await repo.writeFile('zeta.txt', `${'zeta-changed\n'.repeat(25)}`);
      await repo.writeFile(
        'package-lock.json',
        `${JSON.stringify({ lockfileVersion: 3, packages: { a: { version: '1.0.0' } } }, null, 2)}\n`,
      );
      repo.git(['add', '-A']);

      const runner = getGitRunner();
      const [numstatRes, nameStatusRes, patchRes] = await Promise.all([
        runner.exec(['diff', '--staged', '--numstat', '-z', '-M'], { cwd: repo.dir }),
        runner.exec(['diff', '--staged', '--name-status', '-z', '-M'], { cwd: repo.dir }),
        runner.exec(['diff', '--staged', '-M'], { cwd: repo.dir }),
      ]);

      const numstat = parseNumstatZ(numstatRes.stdout);
      const nameStatus = parseNameStatusZ(nameStatusRes.stdout);
      const merged = mergeDiffStats(numstat, nameStatus, { excludeGenerated: true });

      const renamedStat = merged.files.find((f) => f.path === 'renamed file.txt');
      expect(renamedStat).toMatchObject({
        path: 'renamed file.txt',
        from: 'old file.txt',
        change: 'renamed',
        insertions: 1,
        deletions: 0,
        binary: false,
      });

      const lockStat = merged.files.find((f) => f.path === 'package-lock.json');
      expect(lockStat?.excluded).toBe(true);

      // Budget tightly enough to admit early files but drop large trailing file without splitting mid-hunk.
      const fullExcluded = splitAndBudgetPatch(patchRes.stdout, {
        excludeGenerated: true,
        maxBytes: 100_000,
      });
      expect(fullExcluded.excludedFiles).toEqual(['package-lock.json']);
      expect(fullExcluded.patch).not.toContain('package-lock.json');
      expect(fullExcluded.truncatedFiles).toEqual([]);

      const alphaStart = fullExcluded.patch.indexOf('diff --git a/alpha.txt b/alpha.txt');
      expect(alphaStart).toBeGreaterThanOrEqual(0);
      const nextBlockStart = fullExcluded.patch.indexOf('\ndiff --git ', alphaStart + 1);
      const alphaBlock =
        nextBlockStart === -1
          ? fullExcluded.patch.slice(alphaStart)
          : fullExcluded.patch.slice(alphaStart, nextBlockStart + 1);
      const alphaBytes = Buffer.byteLength(alphaBlock, 'utf8');

      const tight = splitAndBudgetPatch(patchRes.stdout, {
        excludeGenerated: true,
        maxBytes: alphaBytes + 10,
      });
      expect(tight.excludedFiles).toEqual(['package-lock.json']);
      expect(tight.patch).toContain('diff --git a/alpha.txt b/alpha.txt');
      expect(tight.patch).not.toContain('diff --git a/zeta.txt b/zeta.txt');
      expect(tight.truncatedFiles).toContain('zeta.txt');
      // Whole-file boundary: the kept alpha block must remain intact.
      expect(tight.patch).toContain('+alpha-changed');
    });
  });

  describe('parseBlamePorcelain', () => {
    it('carries commit headers forward across repeated lines from the same commit', async () => {
      const repo = await makeRepo();
      const c1 = await repo.commitFile(
        'story.txt',
        'line 1 from c1\nline 2 from c1\nline 3 from c1\n',
        'feat: initial story lines',
      );
      const c2 = await repo.commitFile(
        'story.txt',
        'line 1 from c1\nline 2 edited in c2\nline 3 from c1\nline 4 added in c2\n',
        'fix: edit line 2 and add line 4',
      );

      const runner = getGitRunner();
      const blameRes = await runner.exec(['blame', '--porcelain', '--', 'story.txt'], {
        cwd: repo.dir,
      });

      const parsed = parseBlamePorcelain(blameRes.stdout);
      expect(parsed.range).toEqual({ start: 1, end: 4 });
      expect(parsed.lines).toEqual([
        { line: 1, hash: c1, content: 'line 1 from c1' },
        { line: 2, hash: c2, content: 'line 2 edited in c2' },
        { line: 3, hash: c1, content: 'line 3 from c1' },
        { line: 4, hash: c2, content: 'line 4 added in c2' },
      ]);
      expect(parsed.commits).toHaveLength(2);
      const commitByHash = new Map(parsed.commits.map((c) => [c.hash, c]));
      expect(commitByHash.get(c1)).toMatchObject({
        hash: c1,
        shortHash: c1.slice(0, 7),
        author: 'Test User',
        authorEmail: 'test@example.com',
        summary: 'feat: initial story lines',
      });
      expect(commitByHash.get(c2)).toMatchObject({
        hash: c2,
        shortHash: c2.slice(0, 7),
        author: 'Test User',
        authorEmail: 'test@example.com',
        summary: 'fix: edit line 2 and add line 4',
      });
    });
  });

  describe('parseTagsForEachRef', () => {
    it('parses annotated tags with multi-line bodies and blank lines without splitting records', async () => {
      const repo = await makeRepo();
      const head = repo.git(['rev-parse', 'HEAD']).trim();

      repo.git([
        'tag',
        '-a',
        'v1.0.0',
        '-m',
        'Release v1.0.0\n\nHighlights:\n- Item one\n- Item two\n\nSecond paragraph.',
      ]);
      repo.git(['tag', 'v0.1.0-light']);

      const runner = getGitRunner();
      const res = await runner.exec(
        ['for-each-ref', `--format=${TAG_FOR_EACH_REF_FORMAT}`, 'refs/tags'],
        { cwd: repo.dir },
      );

      const tags = parseTagsForEachRef(res.stdout);
      expect(tags).toHaveLength(2);

      const annotated = tags.find((t) => t.name === 'v1.0.0');
      expect(annotated).toMatchObject({
        name: 'v1.0.0',
        annotated: true,
        target: head,
        targetType: 'commit',
        tagger: 'Test User',
        subject: 'Release v1.0.0',
      });
      expect(annotated?.body).toContain('Highlights:');
      expect(annotated?.body).toContain('Second paragraph.');

      const lightweight = tags.find((t) => t.name === 'v0.1.0-light');
      expect(lightweight).toMatchObject({
        name: 'v0.1.0-light',
        annotated: false,
        target: head,
        targetType: 'commit',
      });
    });
  });

  describe('parseCleanOutput and C-quoted paths', () => {
    it('unescapes C-quoted non-ASCII and special-character paths from real git clean output', async () => {
      const repo = await makeRepo();
      repo.git(['config', 'core.quotePath', 'true']);

      await repo.writeFile('plain.tmp', 'plain\n');
      await repo.writeFile('café.txt', 'utf8 content\n');
      await repo.writeFile('dir with space/nested.tmp', 'nested\n');

      const runner = getGitRunner();
      const previewRes = await runner.exec(['clean', '-n', '-d'], { cwd: repo.dir });
      // Verify git actually emitted C-quoted output for the non-ASCII filename.
      expect(previewRes.stdout).toContain('"caf\\303\\251.txt"');

      const previewParsed = parseCleanOutput(previewRes.stdout, true);
      expect(previewParsed.preview).toBe(true);
      expect(previewParsed.files).toContain('plain.tmp');
      expect(previewParsed.files).toContain('café.txt');
      expect(previewParsed.directories).toContain('dir with space');

      // Also exercise direct unescaping of tabs, quotes, backslashes, and octal UTF-8.
      expect(unescapeGitCQuotedPath('"a\\tb\\"c\\\\d\\303\\251.txt"')).toBe('a\tb"c\\dé.txt');
      expect(unescapeGitCQuotedPath('plain/path.txt')).toBe('plain/path.txt');

      const removeRes = await runner.exec(['clean', '-f', '-d'], {
        cwd: repo.dir,
        isWrite: true,
      });
      const removeParsed = parseCleanOutput(removeRes.stdout, false);
      expect(removeParsed.preview).toBe(false);
      expect(removeParsed.files).toContain('café.txt');
      expect(removeParsed.directories).toContain('dir with space');
    });
  });

  describe('diff.external and color.ui=always immunity', () => {
    it('runs diffRepository, showObject, and logRepository cleanly with broken diff.external and color.ui=always', async () => {
      const repo = await makeRepo();
      await repo.commitFile('app.ts', 'export const version = 1;\n', 'feat: initial app');
      await repo.commitFile('app.ts', 'export const version = 2;\n', 'feat: bump version');
      await repo.writeFile('app.ts', 'export const version = 3;\n');

      // Poison repo git config with a nonexistent external diff driver and forced ANSI color.
      repo.git(['config', 'diff.external', '/nonexistent-binary-that-must-never-run']);
      repo.git(['config', 'color.ui', 'always']);

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      const diffResult = await diffRepository(resolved, { detail: 'patch' }, ctx);
      expect(diffResult.diff.files).toHaveLength(1);
      expect(diffResult.diff.patch).toContain('-export const version = 2;');
      expect(diffResult.diff.patch).toContain('+export const version = 3;');
      expect(diffResult.diff.patch).not.toMatch(ANSI_ESCAPE_RE);

      const showResult = await showObject(resolved, { ref: 'HEAD', detail: 'patch' }, ctx);
      expect(showResult.type).toBe('commit');
      expect(showResult.patch).toContain('+export const version = 2;');
      expect(showResult.patch).not.toMatch(ANSI_ESCAPE_RE);

      const logResult = await logRepository(resolved, { detail: 'patch', limit: 2 }, ctx);
      expect(logResult.commits).toHaveLength(2);
      expect(logResult.commits[0]?.patch).toContain('+export const version = 2;');
      for (const commit of logResult.commits) {
        expect(commit.patch ?? '').not.toMatch(ANSI_ESCAPE_RE);
      }
    });
  });

  describe('redactCredentials', () => {
    it('redacts passwords containing /, ?, #, and @ while preserving @ in URL paths', () => {
      expect(redactCredentials('https://alice:s3cr3t@github.com/org/repo.git')).toBe(
        'https://REDACTED@github.com/org/repo.git',
      );
      expect(redactCredentials('https://alice:p@ss/w?o#rd@github.com/org/repo.git')).toBe(
        'https://REDACTED@github.com/org/repo.git',
      );
      expect(redactCredentials('https://user:a/b?c#d@example.com:8443/team/repo.git')).toBe(
        'https://REDACTED@example.com:8443/team/repo.git',
      );
      expect(redactCredentials('http://token@internal.local/repo.git')).toBe(
        'http://REDACTED@internal.local/repo.git',
      );
      expect(redactCredentials('alice:pw123@git.example.com:org/repo.git')).toBe(
        'REDACTED@git.example.com:org/repo.git',
      );

      // Must preserve `@` in URL paths and standard passwordless SSH scp URLs.
      expect(redactCredentials('https://github.com/@scope/repo')).toBe(
        'https://github.com/@scope/repo',
      );
      expect(redactCredentials('https://example.com:8443/@scope/repo?ref=main')).toBe(
        'https://example.com:8443/@scope/repo?ref=main',
      );
      expect(redactCredentials('git@github.com:cyanheads/git-mcp-server.git')).toBe(
        'git@github.com:cyanheads/git-mcp-server.git',
      );
    });
  });

  describe('concurrency, locks, and cancellation', () => {
    it('serializes concurrent in-process writes on the same repository via withRepoWriteLock', async () => {
      const repo = await makeRepo();
      const events: string[] = [];

      const tasks = [1, 2, 3].map((idx) =>
        withRepoWriteLock(repo.dir, async () => {
          events.push(`start-${idx}`);
          await repo.writeFile(`file-${idx}.txt`, `content ${idx}\n`);
          const runner = getGitRunner();
          await runner.exec(['add', '--', `file-${idx}.txt`], {
            cwd: repo.dir,
            isWrite: true,
          });
          events.push(`end-${idx}`);
          return idx;
        }),
      );

      const results = await Promise.all(tasks);
      expect(results).toEqual([1, 2, 3]);
      // Strict non-overlapping start/end pairs in FIFO order.
      expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
    });

    it('retries a held .git/index.lock and throws repository_locked with lockFile and lockAgeSeconds', async () => {
      const repo = await makeRepo();
      await repo.writeFile('staged.txt', 'hello\n');

      const lockPath = path.join(repo.dir, '.git', 'index.lock');
      await fs.writeFile(lockPath, 'held by another process\n', 'utf8');

      const runner = getGitRunner();
      const ctx = createMockContext();

      try {
        await runner.exec(['add', '--', 'staged.txt'], { cwd: repo.dir, isWrite: true }, ctx);
        throw new Error('Expected repository_locked error.');
      } catch (error) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'repository_locked',
            retryable: true,
          },
        });
        const data = (error as { data?: Record<string, unknown> }).data;
        expect(typeof data?.lockFile).toBe('string');
        expect(String(data?.lockFile)).toContain('index.lock');
        expect(typeof data?.lockAgeSeconds).toBe('number');
        expect(Number(data?.lockAgeSeconds)).toBeGreaterThanOrEqual(0);
      } finally {
        await fs.rm(lockPath, { force: true });
      }
    });

    it('kills a long-running git write via SIGTERM on AbortController cancel and leaves no index.lock behind', async () => {
      const repo = await makeRepo();
      const startedMarker = path.join(repo.dir, '.filter-started');

      // A clean filter runs while `git add` holds `.git/index.lock`, letting us
      // deterministically cancel mid-write and verify git cleans up its lock on SIGTERM.
      await repo.writeFile('.gitattributes', '*.slow filter=slow\n');
      await repo.writeFile('payload.slow', 'slow payload\n');
      repo.git([
        'config',
        'filter.slow.clean',
        `sh -c 'printf started > "${startedMarker}"; exec sleep 30'`,
      ]);

      const controller = new AbortController();
      const ctx = createMockContext({ signal: controller.signal });
      const runner = getGitRunner();

      const execPromise = runner.exec(
        ['add', '--', 'payload.slow'],
        { cwd: repo.dir, isWrite: true, timeoutMs: 15_000 },
        ctx,
      );

      // Wait until the filter subprocess has actually started (lock is acquired).
      const deadline = Date.now() + 5_000;
      let started = false;
      while (Date.now() < deadline) {
        try {
          await fs.access(startedMarker);
          started = true;
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      expect(started).toBe(true);

      controller.abort();

      await expect(execPromise).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
      });

      // Wait briefly for git's SIGTERM handler to unlink `.git/index.lock`.
      const lockPath = path.join(repo.dir, '.git', 'index.lock');
      const lockDeadline = Date.now() + 3_000;
      let lockCleared = false;
      while (Date.now() < lockDeadline) {
        try {
          await fs.access(lockPath);
          await new Promise((resolve) => setTimeout(resolve, 25));
        } catch {
          lockCleared = true;
          break;
        }
      }
      expect(lockCleared).toBe(true);
    });
  });
});
