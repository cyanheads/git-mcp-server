/**
 * @fileoverview Real-git tests for `GitRunner`, pure output parsers,
 * in-progress operation detection, diff driver and color immunity, credential URL redaction, per-root write serialization,
 * cross-process lock retry, and AbortController process-group cancellation.
 * @module tests/services/git-runner-and-parsers.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { gitBranchTool } from '@/mcp-server/tools/definitions/git-branch.tool.js';
import { gitFetchTool } from '@/mcp-server/tools/definitions/git-fetch.tool.js';
import { gitInitTool } from '@/mcp-server/tools/definitions/git-init.tool.js';
import { gitPullTool } from '@/mcp-server/tools/definitions/git-pull.tool.js';
import { gitRemoteTool } from '@/mcp-server/tools/definitions/git-remote.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitTagTool } from '@/mcp-server/tools/definitions/git-tag.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import {
  classifyGitStderr,
  getGitRunner,
  initGitRunner,
  redactCredentials,
  resetGitRunner,
  withRepoWriteLock,
} from '@/services/git/git-runner.js';
import { diffRepository } from '@/services/git/operations/read/diff-repository.js';
import { logRepository } from '@/services/git/operations/read/log-repository.js';
import { showObject } from '@/services/git/operations/read/show-object.js';
import { parseBlamePorcelain } from '@/services/git/parsers/blame.js';
import { parseCleanOutput, unescapeGitCQuotedPath } from '@/services/git/parsers/clean.js';
import {
  mergeDiffStats,
  parseNameStatusZ,
  parseNumstatZ,
  splitAndBudgetPatch,
} from '@/services/git/parsers/diff.js';
import { buildLogFormat, parseLogOutput } from '@/services/git/parsers/log.js';
import {
  BRANCH_FOR_EACH_REF_FORMAT,
  parseBranchesForEachRef,
  parseReflogOutput,
  parseTagsForEachRef,
  REFLOG_FORMAT,
  TAG_FOR_EACH_REF_FORMAT,
} from '@/services/git/parsers/refs.js';
import {
  detectInProgressOperation,
  parseStatusPorcelainV2,
} from '@/services/git/parsers/status.js';
import { initWorkingDirectory, resetWorkingDirectory } from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  type TempGitRepo,
  toResolvedRepo,
} from '../helpers/git-test-repo.js';

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/;

describe('GitRunner and real-git parsers', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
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

  describe('detectInProgressOperation', () => {
    it('reports a multi-commit cherry-pick or revert that stopped with only .git/sequencer', async () => {
      const repo = await makeRepo();
      const gitDir = path.join(repo.dir, '.git');
      await repo.commitFile('a.txt', 'base\n', 'feat: a');
      repo.git(['checkout', '-b', 'side']);
      await repo.commitFile('a.txt', 'side\n', 'feat: side a');
      await repo.commitFile('b.txt', 'b\n', 'feat: side b');
      repo.git(['checkout', 'main']);
      await repo.commitFile('a.txt', 'main\n', 'feat: main a');

      // A conflicting multi-commit noCommit cherry-pick writes no CHERRY_PICK_HEAD.
      expect(() => repo.git(['cherry-pick', '--no-commit', 'side~1', 'side'])).toThrow();
      await expect(fs.stat(path.join(gitDir, 'CHERRY_PICK_HEAD'))).rejects.toThrow();
      expect(await detectInProgressOperation(gitDir)).toEqual({ kind: 'cherry-pick' });
      repo.git(['cherry-pick', '--abort']);
      expect(await detectInProgressOperation(gitDir)).toBeUndefined();

      // A multi-commit revert that stops on an already-undone commit writes no REVERT_HEAD.
      const addC = await repo.commitFile('c.txt', 'c\n', 'feat: c');
      const addD = await repo.commitFile('d.txt', 'd\n', 'feat: d');
      repo.git(['rm', '-q', 'c.txt']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'chore: drop c']);
      expect(() => repo.git(['revert', '--no-edit', addC, addD])).toThrow();
      await expect(fs.stat(path.join(gitDir, 'REVERT_HEAD'))).rejects.toThrow();
      expect(await detectInProgressOperation(gitDir)).toEqual({ kind: 'revert' });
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

    it("budgets a conflicted path's `diff --cc` block beside ordinary `diff --git` blocks", async () => {
      const repo = await makeRepo();
      await repo.commitFile('c.txt', 'base\n', 'feat: base');
      await repo.commitFile('other.txt', 'o\n', 'feat: other');
      repo.git(['switch', '-c', 'side']);
      await repo.commitFile('c.txt', 'side\n', 'feat: side edit');
      repo.git(['switch', 'main']);
      await repo.commitFile('c.txt', 'main\n', 'feat: main edit');
      expect(() => repo.git(['merge', 'side'])).toThrow();
      await repo.writeFile('other.txt', 'O\n');

      const raw = repo.git(['diff']);
      expect(raw.startsWith('diff --cc c.txt\n')).toBe(true);
      const otherBlock = raw.slice(raw.indexOf('diff --git a/other.txt b/other.txt\n'));

      expect(splitAndBudgetPatch(raw, { excludeGenerated: false, maxBytes: 100_000 })).toEqual({
        patch: raw,
        excludedFiles: [],
        truncatedFiles: [],
      });
      expect(
        splitAndBudgetPatch(raw, {
          excludeGenerated: false,
          maxBytes: Buffer.byteLength(otherBlock, 'utf8'),
        }),
      ).toEqual({ patch: otherBlock, excludedFiles: [], truncatedFiles: ['c.txt'] });
    });

    it('names truncated files by their full path when it holds " b/" or a space', async () => {
      const repo = await makeRepo();
      // A binary block has no `---`/`+++` lines, so its path comes from the `diff --git` header.
      await repo.writeFile('plan b/logo.bin', 'P\0N\0G');
      // git ends a `---`/`+++` path that holds a space with a tab.
      await repo.writeFile('two words.txt', 'text\n');
      repo.git(['add', '-A']);

      const raw = repo.git(['diff', '--staged']);
      expect(raw).toContain('+++ b/two words.txt\t\n');
      expect(splitAndBudgetPatch(raw, { excludeGenerated: false, maxBytes: 1 })).toEqual({
        patch: '',
        excludedFiles: [],
        truncatedFiles: ['plan b/logo.bin', 'two words.txt'],
      });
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

    it("keeps a CRLF file's carriage returns in line content", async () => {
      const repo = await makeRepo();
      const hash = await repo.commitFile('crlf.txt', 'one\r\ntwo\r\n', 'feat: crlf file');

      const blameRes = await getGitRunner().exec(['blame', '--porcelain', '--', 'crlf.txt'], {
        cwd: repo.dir,
      });
      expect(parseBlamePorcelain(blameRes.stdout).lines).toEqual([
        { line: 1, hash, content: 'one\r' },
        { line: 2, hash, content: 'two\r' },
      ]);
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

    it('keeps branch, tag, and reflog records whole when commit text holds an ASCII record separator', async () => {
      const repo = await makeRepo();
      const subject = 'evil\u001erefs/heads/fake';
      await repo.commitFile('a.txt', 'a\n', subject);
      repo.git(['tag', '-a', 'v1', '-m', 'Release\u001eone\n\nBody\u001etwo']);

      const branches = parseBranchesForEachRef(
        repo.git(['for-each-ref', `--format=${BRANCH_FOR_EACH_REF_FORMAT}`, 'refs/heads']),
      );
      expect(branches.map((b) => [b.name, b.subject])).toEqual([['main', subject]]);

      const tags = parseTagsForEachRef(
        repo.git(['for-each-ref', `--format=${TAG_FOR_EACH_REF_FORMAT}`, 'refs/tags']),
      );
      expect(tags.map((t) => [t.name, t.subject, t.body])).toEqual([
        ['v1', 'Release\u001eone', 'Body\u001etwo'],
      ]);

      const reflog = parseReflogOutput(
        repo.git(['reflog', '--date=iso-strict', `--format=${REFLOG_FORMAT}`]),
        0,
      );
      expect(reflog.map((e) => [e.selector, e.action, e.message])).toEqual([
        ['HEAD@{0}', 'commit', subject],
        ['HEAD@{1}', 'commit (initial)', 'chore: initial commit'],
      ]);
    });
  });

  describe('parseLogOutput', () => {
    it('parses a commit whose message holds text shaped like a record marker', async () => {
      const repo = await makeRepo();
      await repo.writeFile('a.txt', 'a\n');
      repo.git(['add', 'a.txt']);
      repo.git(['commit', '-m', '---GIT-MCP-COMMIT-END---', '-m', '---GIT-MCP-COMMIT-RECORD---']);

      const [commit, ...rest] = parseLogOutput(
        repo.git(['log', `--format=${buildLogFormat()}`, '-n', '1']),
      );
      expect(rest).toEqual([]);
      expect(commit).toMatchObject({
        subject: '---GIT-MCP-COMMIT-END---',
        body: '---GIT-MCP-COMMIT-RECORD---',
        author: { name: 'Test User', email: 'test@example.com' },
      });
      expect(commit?.parents).toHaveLength(1);
    });

    it("keeps a patch's trailing newline and trailing spaces", async () => {
      const repo = await makeRepo();
      await repo.commitFile('ws.txt', 'line  \n', 'feat: trailing whitespace');

      const [commit] = parseLogOutput(
        repo.git(['log', `--format=${buildLogFormat()}`, '-p', '-n', '1']),
        { detail: 'patch' },
      );
      expect(commit?.patch).toBe(repo.git(['show', '--format=', 'HEAD']).replace(/^\n+/, ''));
      expect(commit?.patch?.endsWith('\n+line  \n')).toBe(true);
    });

    it('names an SSH signature format from a verified commit', async () => {
      const keyDir = await createTempDir('git-mcp-sshkey-');
      cleanups.push(keyDir.cleanup);
      const keyPath = path.join(keyDir.dir, 'id_ed25519');
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', keyPath], {
        stdio: 'pipe',
      });
      const allowedSigners = path.join(keyDir.dir, 'allowed_signers');
      await fs.writeFile(
        allowedSigners,
        `test@example.com ${await fs.readFile(`${keyPath}.pub`, 'utf8')}`,
      );

      const repo = await makeRepo();
      repo.git(['config', 'gpg.format', 'ssh']);
      repo.git(['config', 'user.signingkey', keyPath]);
      repo.git(['config', 'gpg.ssh.allowedSignersFile', allowedSigners]);
      await repo.writeFile('a.txt', 'a\n');
      repo.git(['add', 'a.txt']);
      repo.git(['commit', '-S', '-m', 'feat: signed']);

      const [commit] = parseLogOutput(
        repo.git(['log', `--format=${buildLogFormat({ includeSignature: true })}`, '-n', '1']),
        { includeSignature: true },
      );
      expect(commit?.signature).toMatchObject({ status: 'good', format: 'ssh' });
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

    it('keeps raw non-ASCII text whole in a quoted path under core.quotePath=false', async () => {
      const repo = await makeRepo();
      repo.git(['config', 'core.quotePath', 'false']);
      // git still quotes a name holding `"`, but leaves the emoji as raw UTF-8.
      await repo.writeFile('say "hi" 😀.tmp', 'x\n');

      const res = await getGitRunner().exec(['clean', '-n'], { cwd: repo.dir });
      expect(res.stdout).toBe('Would remove "say \\"hi\\" 😀.tmp"\n');
      expect(parseCleanOutput(res.stdout, true).files).toEqual(['say "hi" 😀.tmp']);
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

  describe('diff header prefixes', () => {
    it('pins a/ and b/ patch headers on diff, show, and log despite diff.noprefix or diff.mnemonicPrefix', async () => {
      const repo = await makeRepo();
      await repo.commitFile('app.ts', 'export const version = 1;\n', 'feat: initial app');
      await repo.commitFile('app.ts', 'export const version = 2;\n', 'feat: bump version');
      await repo.writeFile('app.ts', 'export const version = 3;\n');
      const runner = getGitRunner();

      for (const [key, value] of [
        ['diff.noprefix', 'true'],
        ['diff.mnemonicPrefix', 'true'],
      ] as const) {
        repo.git(['config', key, value]);
        for (const args of [['diff'], ['show', 'HEAD'], ['log', '-p', '-n', '1']]) {
          const { stdout } = await runner.exec(args, { cwd: repo.dir });
          expect(stdout, `${key} git ${args.join(' ')}`).toContain(
            'diff --git a/app.ts b/app.ts\n',
          );
          expect(stdout).toContain('\n--- a/app.ts\n+++ b/app.ts\n');
        }
        repo.git(['config', '--unset', key]);
      }
    });
  });

  describe('concurrency, locks, and cancellation', () => {
    /** Polls `check` every 25 ms until it returns true or `timeoutMs` elapses. */
    async function waitUntil(
      check: () => Promise<boolean> | boolean,
      timeoutMs: number,
    ): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await check()) return true;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return check();
    }

    function fileExists(filePath: string): Promise<boolean> {
      return fs.access(filePath).then(
        () => true,
        () => false,
      );
    }

    function processAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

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
        await expect(
          runner.exec(['add', '--', 'staged.txt'], { cwd: repo.dir, isWrite: true }, ctx),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'repository_locked',
            retryable: true,
            lockFile: lockPath,
            lockAgeSeconds: expect.any(Number),
          },
        });
      } finally {
        await fs.rm(lockPath, { force: true });
      }
    });

    /** The `repository_locked` error the retry path throws for `lockFile`. */
    const lockedOn = (lockFile: string) => ({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'repository_locked', lockFile, lockAgeSeconds: expect.any(Number) },
    });

    it('retries a held ref lock on a write that allows exit 128 before throwing repository_locked', async () => {
      const repo = await makeRepo();
      const refLock = path.join(repo.dir, '.git', 'refs', 'heads', 'feature.lock');
      await fs.writeFile(refLock, '');

      await expect(
        getGitRunner().exec(['branch', '--end-of-options', 'feature'], {
          cwd: repo.dir,
          isWrite: true,
          allowNonZeroExit: [1, 128],
        }),
      ).rejects.toMatchObject(lockedOn(refLock));
    });

    it('retries a held config lock, which git names relative to the repository root', async () => {
      const repo = await makeRepo();
      // Newer git also waits 1 s per attempt on a held config lock; skip that wait.
      repo.git(['config', 'core.configLockTimeout', '0']);
      const configLock = path.join(repo.dir, '.git', 'config.lock');
      await fs.writeFile(configLock, '');

      // stderr: `could not lock config file .git/config: File exists`
      await expect(
        getGitRunner().exec(
          ['remote', 'add', '--end-of-options', 'origin', 'https://example.com/r.git'],
          { cwd: repo.dir, isWrite: true },
        ),
      ).rejects.toMatchObject(lockedOn(configLock));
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
      expect(await waitUntil(() => fileExists(startedMarker), 5_000)).toBe(true);

      controller.abort();

      await expect(execPromise).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
      });

      // Wait briefly for git's SIGTERM handler to unlink `.git/index.lock`.
      const lockPath = path.join(repo.dir, '.git', 'index.lock');
      expect(await waitUntil(async () => !(await fileExists(lockPath)), 3_000)).toBe(true);
    });

    it('SIGKILLs the process group after the grace period when a cancelled child ignores SIGTERM', async () => {
      const repo = await makeRepo();
      const pidFile = path.join(repo.dir, '.filter-pid');

      // The clean filter ignores SIGTERM and holds git's stderr pipe open, so only
      // the SIGKILL escalation can end it.
      await repo.writeFile('.gitattributes', '*.slow filter=stubborn\n');
      await repo.writeFile('payload.slow', 'slow payload\n');
      repo.git([
        'config',
        'filter.stubborn.clean',
        `sh -c 'trap "" TERM; echo $$ > "${pidFile}.tmp"; mv "${pidFile}.tmp" "${pidFile}"; exec sleep 30'`,
      ]);

      const controller = new AbortController();
      const ctx = createMockContext({ signal: controller.signal });
      const execPromise = getGitRunner().exec(
        ['add', '--', 'payload.slow'],
        { cwd: repo.dir, isWrite: true },
        ctx,
      );

      expect(await waitUntil(() => fileExists(pidFile), 5_000)).toBe(true);
      const filterPid = Number((await fs.readFile(pidFile, 'utf8')).trim());

      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldClearNativeTimers: true });
        controller.abort();
        await expect(execPromise).rejects.toMatchObject({
          code: JsonRpcErrorCode.RequestCancelled,
        });
        expect(processAlive(filterPid)).toBe(true);

        // Write commands get a 10 s grace period after SIGTERM.
        vi.advanceTimersByTime(10_000);
        vi.useRealTimers();

        expect(await waitUntil(() => !processAlive(filterPid), 3_000)).toBe(true);
      } finally {
        vi.useRealTimers();
        if (processAlive(filterPid)) process.kill(filterPid, 'SIGKILL');
      }
    });

    it('treats a ref name conflict as a git failure, not lock contention', async () => {
      const repo = await makeRepo();
      repo.git(['branch', 'feature']);
      const runner = getGitRunner();
      const args = ['branch', '--end-of-options', 'feature/x'];
      const expected = {
        code: JsonRpcErrorCode.InternalError,
        data: { stderr: expect.stringContaining("'refs/heads/feature' exists") },
      };

      // `cannot lock ref` here means `refs/heads/feature` blocks the name; retrying cannot help.
      await expect(runner.exec(args, { cwd: repo.dir, isWrite: true })).rejects.toMatchObject(
        expected,
      );

      // Operations that pass allowNonZeroExit classify the same stderr themselves.
      const res = await runner.exec(args, {
        cwd: repo.dir,
        isWrite: true,
        allowNonZeroExit: [128],
      });
      expect(
        classifyGitStderr(res.stderr, { command: 'branch', exitCode: res.exitCode }),
      ).toMatchObject(expected);
    });
  });

  describe('GitRunner options', () => {
    it('stdoutLimitBytes resolves with a whole-character prefix and stdoutTruncated, and leaves shorter output alone', async () => {
      // The 1 MB cap would throw on the large blob; the limit stops reading first.
      resetServerConfig();
      initServerConfig({ GIT_MAX_BUFFER_SIZE_MB: '1' });
      const repo = await makeRepo();
      await repo.commitFile('accents.txt', 'é'.repeat(10), 'feat: 20 bytes of é');
      await repo.commitFile('large.txt', 'a'.repeat(2 * 1024 * 1024), 'feat: 2 MB file');
      const runner = getGitRunner();
      const read = (spec: string, stdoutLimitBytes: number) =>
        runner.exec(['cat-file', '-p', spec], { cwd: repo.dir, stdoutLimitBytes });

      // Byte 5 splits the third é, which is held back.
      expect(await read('HEAD:accents.txt', 5)).toEqual({
        exitCode: 0,
        stdout: 'éé',
        stderr: '',
        stdoutTruncated: true,
      });
      expect(await read('HEAD:accents.txt', 20)).toEqual({
        exitCode: 0,
        stdout: 'é'.repeat(10),
        stderr: '',
      });
      expect(await read('HEAD:large.txt', 100)).toMatchObject({
        exitCode: 0,
        stdout: 'a'.repeat(100),
        stdoutTruncated: true,
      });
      await expect(
        runner.exec(['cat-file', '-p', 'HEAD:large.txt'], { cwd: repo.dir }),
      ).rejects.toMatchObject({ data: { reason: 'output_limit_exceeded' } });
    });

    it('configOverrides passes server config as `-c` ahead of the subcommand', async () => {
      const repo = await makeRepo();
      const res = await getGitRunner().exec(['config', '--get', 'mcp.probe'], {
        cwd: repo.dir,
        configOverrides: { 'mcp.probe': 'from-override' },
      });
      expect(res.stdout).toBe('from-override\n');
    });

    // The pins `git config` itself runs with; user-git-config.test.ts covers those one command carries.
    it('pins git defaults over repository and environment config, and lets a call override a pin', async () => {
      const repo = await makeRepo();
      const effective = async (key: string, configOverrides?: Record<string, string>) =>
        (
          await getGitRunner().exec(['config', '--get', key], {
            cwd: repo.dir,
            ...(configOverrides !== undefined ? { configOverrides } : {}),
          })
        ).stdout.trim();

      for (const [key, userValue, pinned] of [
        ['status.showUntrackedFiles', 'no', 'normal'],
        ['log.showRoot', 'false', 'true'],
        ['log.follow', 'true', 'false'],
        ['log.decorate', 'full', 'no'],
        ['log.diffMerges', 'off', 'separate'],
        ['diff.submodule', 'log', 'short'],
        ['color.remote', 'always', 'false'],
        ['color.advice', 'always', 'false'],
        ['i18n.logOutputEncoding', 'UTF-16', 'utf-8'],
        ['i18n.commitEncoding', 'ISO-8859-1', 'utf-8'],
      ] as const) {
        repo.git(['config', key, userValue]);
        expect(await effective(key), key).toBe(pinned);
      }

      vi.stubEnv('GIT_CONFIG_COUNT', '1');
      vi.stubEnv('GIT_CONFIG_KEY_0', 'log.showRoot');
      vi.stubEnv('GIT_CONFIG_VALUE_0', 'false');
      expect(await effective('log.showRoot')).toBe('true');
      vi.unstubAllEnvs();

      expect(await effective('log.showRoot', { 'log.showRoot': 'false' })).toBe('false');
    });

    it('accepts -m --first-parent on show, giving a merge its first-parent diff', async () => {
      const repo = await makeRepo();
      repo.git(['switch', '-c', 'side']);
      await repo.commitFile('side.txt', 's\n', 'feat: side');
      repo.git(['switch', 'main']);
      await repo.commitFile('main.txt', 'm\n', 'feat: main');
      repo.git(['merge', '--no-ff', '--no-edit', 'side']);

      const res = await getGitRunner().exec(
        ['show', '-m', '--first-parent', '--name-status', '-z', '--format=', 'HEAD'],
        { cwd: repo.dir },
      );
      expect(parseNameStatusZ(res.stdout.replace(/^\n+/, ''))).toEqual([
        { path: 'side.txt', change: 'added' },
      ]);
    });
  });

  describe('classifyGitStderr on real git failures', () => {
    const rejection = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (e: unknown) => e,
      );

    it('maps an uncompilable --grep, --author, or -G pattern to invalid_pattern', async () => {
      const repo = await makeRepo();
      const runner = getGitRunner();
      const invalid = {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_pattern' },
      };
      for (const args of [
        ['log', '--extended-regexp', '--grep=('],
        ['log', '--extended-regexp', '--author=('],
        ['log', '-G('],
      ]) {
        expect(await rejection(runner.exec(args, { cwd: repo.dir })), args.join(' ')).toMatchObject(
          invalid,
        );
      }
    });

    it('maps a path outside the repository, an unknown push source, and an unfinished merge', async () => {
      const repo = await makeRepo();
      const remote = await makeRepo({ bare: true });
      repo.git(['remote', 'add', 'origin', remote.dir]);
      const runner = getGitRunner();

      expect(
        await rejection(
          runner.exec(['add', '--', '../outside.txt'], { cwd: repo.dir, isWrite: true }),
        ),
      ).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'outside_repository' },
      });
      // `error: src refspec refs/heads/nosuch does not match any`
      expect(
        await rejection(
          runner.exec(['push', '--porcelain', '--end-of-options', 'origin', 'refs/heads/nosuch'], {
            cwd: repo.dir,
            isWrite: true,
          }),
        ),
      ).toMatchObject({ code: JsonRpcErrorCode.NotFound, data: { reason: 'ref_not_found' } });

      await repo.commitFile('c.txt', 'base\n', 'feat: base');
      repo.git(['switch', '-c', 'side']);
      await repo.commitFile('c.txt', 'side\n', 'feat: side');
      repo.git(['switch', 'main']);
      await repo.commitFile('c.txt', 'main\n', 'feat: main');
      expect(() => repo.git(['merge', 'side'])).toThrow();
      await repo.writeFile('c.txt', 'resolved\n');
      repo.git(['add', 'c.txt']);
      // `fatal: You have not concluded your merge (MERGE_HEAD exists).`
      expect(
        await rejection(
          runner.exec(['merge', '--no-edit', '--end-of-options', 'side'], {
            cwd: repo.dir,
            isWrite: true,
          }),
        ),
      ).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'operation_in_progress' },
      });
    });

    it('reads hook_rejected from the line git adds when a merge hook fails, not from a hook name in other output', async () => {
      const repo = await makeRepo();
      repo.git(['switch', '-c', 'side']);
      await repo.commitFile('side.txt', 's\n', 'feat: side');
      repo.git(['switch', 'main']);
      await repo.commitFile('main.txt', 'm\n', 'feat: main');
      const runner = getGitRunner();

      // A failure that merely names `pre-commit` is not a hook rejection.
      expect(
        await rejection(
          runner.exec(['merge', '--no-edit', '--end-of-options', 'pre-commit-fix'], {
            cwd: repo.dir,
            isWrite: true,
          }),
        ),
      ).toMatchObject({ code: JsonRpcErrorCode.InternalError });

      await fs.writeFile(
        path.join(repo.dir, '.git', 'hooks', 'commit-msg'),
        '#!/bin/sh\necho "policy says no" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      expect(
        await rejection(
          runner.exec(['merge', '--no-edit', '--end-of-options', 'side'], {
            cwd: repo.dir,
            isWrite: true,
          }),
        ),
      ).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'hook_rejected',
          hookOutput:
            "policy says no\nNot committing merge; use 'git commit' to complete the merge.",
        },
      });
    });

    it('maps a taken or blocked ref name to its refExists reason', async () => {
      const repo = await makeRepo();
      repo.git(['branch', 'feature']);
      repo.git(['tag', 'v1']);
      const runner = getGitRunner();
      const stderrOf = async (args: string[]) =>
        (await runner.exec(args, { cwd: repo.dir, isWrite: true, allowNonZeroExit: [128] })).stderr;

      for (const branch of ['feature', 'feature/x']) {
        expect(
          classifyGitStderr(await stderrOf(['branch', '--end-of-options', branch]), {
            refExists: { reason: 'branch_exists', branch },
          }),
          branch,
        ).toMatchObject({ code: JsonRpcErrorCode.Conflict, data: { reason: 'branch_exists' } });
      }
      for (const tag of ['v1', 'v1/rc']) {
        expect(
          classifyGitStderr(await stderrOf(['tag', '--end-of-options', tag]), {
            refExists: { reason: 'tag_exists', tag },
          }),
          tag,
        ).toMatchObject({ code: JsonRpcErrorCode.Conflict, data: { reason: 'tag_exists' } });
      }
    });

    it("maps git's own refusal to merge unrelated histories, and not the same words echoed from an argument or a hook", () => {
      const refusal = 'fatal: refusing to merge unrelated histories';
      for (const [stderr, reason] of [
        [refusal, 'unrelated_histories'],
        [`warning: something first\n${refusal}`, 'unrelated_histories'],
        [`fatal: pathspec '${refusal}' did not match any files`, 'pathspec_no_match'],
        [`fatal: command line, '${refusal}(': parentheses not balanced`, 'invalid_pattern'],
        [
          `${refusal}\nNot committing merge; use 'git commit' to complete the merge.`,
          'hook_rejected',
        ],
      ] as const) {
        expect(classifyGitStderr(stderr, { exitCode: 128 }), stderr).toMatchObject({
          data: { reason },
        });
      }
    });

    it('classifies all 7 invalid_ref_name patterns and both bare_repository patterns without regressing ref_not_found or refExists', () => {
      const invalidRefSamples = [
        ["fatal: 'bad..name' is not a valid branch name", 'branch'],
        ["fatal: 'bad..tag' is not a valid tag name.", 'tag'],
        ["fatal: 'bad..remote' is not a valid remote name", 'remote'],
        ["fatal: invalid initial branch name: 'bad..branch'", 'init'],
        ["fatal: invalid refspec '+refs/heads/bad..name:refs/remotes/origin/bad..name'", 'fetch'],
        ['fatal: --delete only accepts plain target ref names', 'push'],
        ["fatal: refusing to set 'HEAD' to invalid ref 'refs/heads/bad..branch'", 'symbolic-ref'],
        // Precedence: invalid_ref_name must match before ref_not_found.
        ["fatal: invalid refspec 'a:b' — not a valid ref", 'fetch'],
      ] as const;

      for (const [stderr, command] of invalidRefSamples) {
        expect(classifyGitStderr(stderr, { command, exitCode: 128 }), stderr).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_ref_name' },
        });
      }

      const bareRepoSamples = [
        ['fatal: this operation must be run in a work tree', 'commit'],
        ['fatal: mixed reset is not allowed in a bare repository', 'reset'],
      ] as const;

      for (const [stderr, command] of bareRepoSamples) {
        expect(classifyGitStderr(stderr, { command, exitCode: 128 }), stderr).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'bare_repository' },
        });
      }

      // Negative controls: ref_not_found, branch_exists, and tag_exists remain unchanged.
      for (const stderr of [
        "fatal: not a valid object name: 'nonexistent'",
        "fatal: ambiguous argument 'missing': unknown revision or path not in the working tree.",
        "fatal: couldn't find remote ref nonexistent",
        'error: src refspec refs/heads/nosuch does not match any',
      ]) {
        expect(classifyGitStderr(stderr, { exitCode: 128 }), stderr).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'ref_not_found' },
        });
      }

      expect(
        classifyGitStderr("fatal: a branch named 'main' already exists", {
          command: 'branch',
          exitCode: 128,
          refExists: { reason: 'branch_exists', branch: 'main' },
        }),
      ).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'branch_exists', branch: 'main' },
      });

      expect(
        classifyGitStderr("fatal: tag 'v1.0.0' already exists", {
          command: 'tag',
          exitCode: 128,
          refExists: { reason: 'tag_exists', tag: 'v1.0.0' },
        }),
      ).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'tag_exists', tag: 'v1.0.0' },
      });
    });
  });

  describe('invalid_ref_name tool contracts (real git)', () => {
    beforeEach(() => {
      vi.stubEnv('GIT_SIGN_COMMITS', 'false');
      resetServerConfig();
      resetWorkingDirectory();
      initServerConfig({});
      initWorkingDirectory({ mcpTransportType: 'stdio', mcpStatefulSessionStaleTimeoutMs: 60_000 });
    });

    afterEach(() => {
      resetWorkingDirectory();
    });

    function expectContractError(
      result: Awaited<ReturnType<typeof runToolContract>>,
      code: number,
      reason: string,
      label: string,
    ): void {
      expect(result.isError, label).toBe(true);
      const error = (
        result.structuredContent as {
          error?: { code?: number; data?: Record<string, unknown> };
        }
      )?.error;
      expect(error?.code, `${label} code`).toBe(code);
      expect(error?.data?.reason, `${label} reason`).toBe(reason);
      expect(error?.data?.recovery, `${label} recovery`).toMatchObject({
        hint: expect.any(String),
      });
      const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      expect(text.length, `${label} content`).toBeGreaterThan(0);
    }

    it('returns invalid_ref_name across local ref tools (branch, tag, switch, worktree, init)', async () => {
      const repo = await makeRepo();
      const scratch = await createTempDir('git-mcp-invalid-ref-');
      cleanups.push(scratch.cleanup);

      await repo.commitFile('seed.txt', 'seed\n', 'feat: seed');

      // 1. git_branch: create (bad..name, foo.lock, a~b, HEAD) + rename (bad..name) + valid + branch_exists
      for (const badName of ['bad..name', 'foo.lock', 'a~b', 'HEAD']) {
        expectContractError(
          await runToolContract(gitBranchTool, { path: repo.dir, mode: 'create', name: badName }),
          JsonRpcErrorCode.ValidationError,
          'invalid_ref_name',
          `git_branch create ${badName}`,
        );
      }
      expectContractError(
        await runToolContract(gitBranchTool, {
          path: repo.dir,
          mode: 'rename',
          name: 'main',
          newName: 'bad..name',
        }),
        JsonRpcErrorCode.ValidationError,
        'invalid_ref_name',
        'git_branch rename bad..name',
      );
      expectContractError(
        await runToolContract(gitBranchTool, { path: repo.dir, mode: 'create', name: 'main' }),
        JsonRpcErrorCode.Conflict,
        'branch_exists',
        'git_branch existing main',
      );
      const validBranch = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'create',
        name: 'valid/feature-1',
      });
      expect(validBranch.isError).not.toBe(true);
      expect(validBranch.structuredContent).toMatchObject({
        mode: 'create',
        branch: { name: 'valid/feature-1' },
      });
      expect(
        validBranch.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'),
      ).toContain('valid/feature-1');
      const validRename = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'rename',
        name: 'valid/feature-1',
        newName: 'valid/feature-2',
      });
      expect(validRename.isError).not.toBe(true);
      expect(validRename.structuredContent).toMatchObject({
        mode: 'rename',
        branch: { name: 'valid/feature-2' },
        renamedFrom: 'valid/feature-1',
      });

      // 2. git_tag: create (bad..tag) + valid + tag_exists + ref_not_found
      expectContractError(
        await runToolContract(gitTagTool, { path: repo.dir, mode: 'create', name: 'bad..tag' }),
        JsonRpcErrorCode.ValidationError,
        'invalid_ref_name',
        'git_tag create bad..tag',
      );
      const validTag = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'v1.0.0',
      });
      expect(validTag.isError).not.toBe(true);
      expect(validTag.structuredContent).toMatchObject({
        mode: 'create',
        tag: { name: 'v1.0.0' },
      });
      expectContractError(
        await runToolContract(gitTagTool, { path: repo.dir, mode: 'create', name: 'v1.0.0' }),
        JsonRpcErrorCode.Conflict,
        'tag_exists',
        'git_tag existing v1.0.0',
      );
      expectContractError(
        await runToolContract(gitTagTool, {
          path: repo.dir,
          mode: 'create',
          name: 'v1.0.1',
          target: 'no-such-ref',
        }),
        JsonRpcErrorCode.NotFound,
        'ref_not_found',
        'git_tag unknown target',
      );

      // 3. git_switch: create with whitespace or bad..name + valid
      for (const badTarget of ['bad branch', 'bad..name']) {
        expectContractError(
          await runToolContract(gitSwitchTool, {
            path: repo.dir,
            target: badTarget,
            create: true,
          }),
          JsonRpcErrorCode.ValidationError,
          'invalid_ref_name',
          `git_switch create ${badTarget}`,
        );
      }
      const validSwitch = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'switched-ok',
        create: true,
      });
      expect(validSwitch.isError).not.toBe(true);
      expect(validSwitch.structuredContent).toMatchObject({ branch: 'switched-ok', created: true });

      // 4. git_worktree: add with invalid branch + add with invalid path basename + valid
      expectContractError(
        await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          mode: 'add',
          worktreePath: path.join(scratch.dir, 'wt-bad-branch'),
          branch: 'bad..name',
        }),
        JsonRpcErrorCode.ValidationError,
        'invalid_ref_name',
        'git_worktree add bad..name',
      );
      expectContractError(
        await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          mode: 'add',
          worktreePath: path.join(scratch.dir, 'wt..bad'),
        }),
        JsonRpcErrorCode.ValidationError,
        'invalid_ref_name',
        'git_worktree add basename wt..bad',
      );
      const validWorktree = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: path.join(scratch.dir, 'wt-ok'),
        branch: 'wt-ok',
      });
      expect(validWorktree.isError).not.toBe(true);
      expect(validWorktree.structuredContent).toMatchObject({
        mode: 'add',
        worktree: { branch: 'wt-ok' },
      });

      // 5. git_init: invalid initialBranch + valid
      expectContractError(
        await runToolContract(gitInitTool, {
          path: path.join(scratch.dir, 'init-bad'),
          initialBranch: 'bad..branch',
          setWorkingDir: false,
        }),
        JsonRpcErrorCode.ValidationError,
        'invalid_ref_name',
        'git_init bad..branch',
      );
      const validInit = await runToolContract(gitInitTool, {
        path: path.join(scratch.dir, 'init-ok'),
        initialBranch: 'trunk',
        setWorkingDir: false,
      });
      expect(validInit.isError).not.toBe(true);
      expect(validInit.structuredContent).toMatchObject({ branch: 'trunk', bare: false });
    });

    it('returns invalid_ref_name across remote ref tools (remote, fetch, pull)', async () => {
      const repo = await makeRepo();
      const bareRemote = await makeRepo({ bare: true });

      await repo.commitFile('seed.txt', 'seed\n', 'feat: seed');
      repo.git(['remote', 'add', 'origin', bareRemote.dir]);
      repo.git(['push', '--quiet', '-u', 'origin', 'main']);

      // 6. git_remote: add bad..remote + rename bad..remote + valid add/rename
      expectContractError(
        await runToolContract(gitRemoteTool, {
          path: repo.dir,
          mode: 'add',
          name: 'bad..remote',
          url: bareRemote.dir,
        }),
        JsonRpcErrorCode.ValidationError,
        'invalid_ref_name',
        'git_remote add bad..remote',
      );
      expectContractError(
        await runToolContract(gitRemoteTool, {
          path: repo.dir,
          mode: 'rename',
          name: 'origin',
          newName: 'bad..remote',
        }),
        JsonRpcErrorCode.ValidationError,
        'invalid_ref_name',
        'git_remote rename bad..remote',
      );
      const validRemoteAdd = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'add',
        name: 'upstream-ok',
        url: bareRemote.dir,
      });
      expect(validRemoteAdd.isError).not.toBe(true);
      expect(validRemoteAdd.structuredContent).toMatchObject({
        mode: 'add',
        remote: { name: 'upstream-ok' },
      });
      const validRemoteRename = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'rename',
        name: 'upstream-ok',
        newName: 'upstream-renamed',
      });
      expect(validRemoteRename.isError).not.toBe(true);
      expect(validRemoteRename.structuredContent).toMatchObject({
        mode: 'rename',
        remote: { name: 'upstream-renamed' },
      });

      // 7. git_fetch: bad..name, a:b + valid + ref_not_found
      for (const badBranch of ['bad..name', 'a:b']) {
        expectContractError(
          await runToolContract(gitFetchTool, {
            path: repo.dir,
            remote: 'origin',
            branch: badBranch,
          }),
          JsonRpcErrorCode.ValidationError,
          'invalid_ref_name',
          `git_fetch ${badBranch}`,
        );
      }
      expectContractError(
        await runToolContract(gitFetchTool, {
          path: repo.dir,
          remote: 'origin',
          branch: 'no-such-branch',
        }),
        JsonRpcErrorCode.NotFound,
        'ref_not_found',
        'git_fetch unknown branch',
      );
      const validFetch = await runToolContract(gitFetchTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'main',
      });
      expect(validFetch.isError).not.toBe(true);
      expect(validFetch.structuredContent).toMatchObject({ remotes: ['origin'] });

      // 8. git_pull: bad..name, a:b + valid + ref_not_found
      for (const badBranch of ['bad..name', 'a:b']) {
        expectContractError(
          await runToolContract(gitPullTool, {
            path: repo.dir,
            remote: 'origin',
            branch: badBranch,
          }),
          JsonRpcErrorCode.ValidationError,
          'invalid_ref_name',
          `git_pull ${badBranch}`,
        );
      }
      expectContractError(
        await runToolContract(gitPullTool, {
          path: repo.dir,
          remote: 'origin',
          branch: 'no-such-branch',
        }),
        JsonRpcErrorCode.NotFound,
        'ref_not_found',
        'git_pull unknown branch',
      );
      const validPull = await runToolContract(gitPullTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'main',
      });
      expect(validPull.isError).not.toBe(true);
      expect(validPull.structuredContent).toMatchObject({ result: 'up-to-date' });
    });
  });
});
