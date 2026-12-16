/**
 * @fileoverview Security hardening regression tests (Wave 4.4 Batch 2):
 * 1. High #5: CommonMark code-span breakout injection in tool `format()`,
 *    `resolvedRepoEnrichmentTrailer`, and `git_wrapup` prompt
 * 2. Medium #7: `isValidGitUrl` leading-dash username rejection
 * 3. Medium #8: Resource bounds (`blameFile` size check, `diffRepository`
 *    untracked byte/file caps, schema `.max()` caps, client roots cap)
 * 4. Medium #9: Temp file cleanup leaks (`rebaseOperation` error cleanup,
 *    `recovery.ts` `.lock` cleanup)
 * 5. Low #11 & #12: `SUBCOMMAND_ALLOWED_FLAGS` prototype guard, credential
 *    redaction in `file://` URL error and `gatherRepoSnapshot` warnings,
 *    POSIX quoting in `fallbackHint` strings
 * @module tests/services/security-hardening-batch2.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, expectInputRequired } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { gitWrapupPrompt } from '@/mcp-server/prompts/definitions/git-wrapup.prompt.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitCherryPickTool } from '@/mcp-server/tools/definitions/git-cherry-pick.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { gitListRefsTool } from '@/mcp-server/tools/definitions/git-list-refs.tool.js';
import { gitLogTool } from '@/mcp-server/tools/definitions/git-log.tool.js';
import { gitReflogTool } from '@/mcp-server/tools/definitions/git-reflog.tool.js';
import { gitRevertTool } from '@/mcp-server/tools/definitions/git-revert.tool.js';
import { gitStatusTool } from '@/mcp-server/tools/definitions/git-status.tool.js';
import { safeCodeSpan } from '@/mcp-server/tools/format/markdown-safety.js';
import { resolvedRepoEnrichmentTrailer } from '@/mcp-server/tools/schemas/enrichment.js';
import { isValidGitUrl } from '@/mcp-server/tools/schemas/git-url-schema.js';
import {
  getGitRunner,
  initGitRunner,
  resetGitRunner,
  validateGitArgs,
} from '@/services/git/git-runner.js';
import { cleanRepository } from '@/services/git/operations/local-write/clean-repository.js';
import { blameFile } from '@/services/git/operations/read/blame-file.js';
import { diffRepository } from '@/services/git/operations/read/diff-repository.js';
import { pushRemote } from '@/services/git/operations/remote/push-remote.js';
import { gatherRepoSnapshot } from '@/services/git/operations/repo-snapshot.js';
import { rebaseOperation } from '@/services/git/operations/sequencer/rebase-operation.js';
import { captureWorkingTreeAndPaths } from '@/services/git/recovery.js';
import {
  assertLocalUrlInsideBaseDir,
  initWorkingDirectory,
  resetWorkingDirectory,
  resolveRepository,
} from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  type TempGitRepo,
  toResolvedRepo,
} from '../helpers/git-test-repo.js';

function getFormatText(blocks: Array<{ text?: string; type: string }>): string {
  return blocks
    .filter(
      (b): b is { text: string; type: 'text' } => b.type === 'text' && typeof b.text === 'string',
    )
    .map((b) => b.text)
    .join('\n');
}

describe('Security hardening regressions (Batch 2)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    resetServerConfig();
    resetWorkingDirectory();
    resetGitRunner();
    initServerConfig({});
    initWorkingDirectory({ mcpTransportType: 'http', mcpStatefulSessionStaleTimeoutMs: 60_000 });
    await initGitRunner();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    resetWorkingDirectory();
    resetGitRunner();
    resetServerConfig();
    vi.unstubAllEnvs();
  });

  async function makeRepo(options?: Parameters<typeof createTempGitRepo>[0]): Promise<TempGitRepo> {
    const repo = await createTempGitRepo(options);
    cleanups.push(repo.cleanup);
    return repo;
  }

  async function makeDir(prefix?: string): Promise<string> {
    const temp = await createTempDir(prefix);
    cleanups.push(temp.cleanup);
    return temp.dir;
  }

  // ==========================================================================
  // 1. High #5: CommonMark code-span breakout injection
  // ==========================================================================
  describe('High #5: CommonMark code-span breakout injection', () => {
    it('exports safeCodeSpan handling backticks, padding, and newlines per CommonMark §6.1', () => {
      expect(safeCodeSpan('plain.ts')).toBe('`plain.ts`');
      expect(safeCodeSpan('a`b')).toBe('``a`b``');
      expect(safeCodeSpan('`a`b`')).toBe('`` `a`b` ``');
      expect(safeCodeSpan('a``b')).toBe('```a``b```');
      expect(safeCodeSpan(' padded ')).toBe('`  padded  `');
      expect(safeCodeSpan('   ')).toBe('`   `');
      expect(safeCodeSpan('line1\nline2\r\nline3')).toBe('`"line1\\nline2\\r\\nline3"`');
      expect(safeCodeSpan('')).toBe('');
    });

    it('prevents code-span breakout in tool format() for backtick-bearing filenames, sources, and suggestion args', () => {
      const breakoutPath = 'evil` [click](https://evil.example) `end';

      const statusText = getFormatText(
        gitStatusTool.format!({
          branch: 'main',
          head: 'abc1234',
          isClean: false,
          staged: [],
          unstaged: [],
          untracked: [breakoutPath],
          conflicts: [],
          stashCount: 0,
          nextToolSuggestions: [
            {
              toolName: 'git_add',
              reason: 'Stage files',
              args: { paths: [breakoutPath] },
            },
          ],
        }),
      );
      // Must wrap with >= 2 backticks (no single-backtick fence breakout, no backslash-escaped backticks inside single backticks).
      expect(statusText).toContain(`\`\`${breakoutPath}\`\``);
      expect(statusText).not.toContain('`evil\\`');
      // Suggestion args JSON containing backticks must also use a multi-backtick fence.
      const argsJson = JSON.stringify({ paths: [breakoutPath] });
      expect(statusText).toContain(`\`\`${argsJson}\`\``);

      const cpText = getFormatText(
        gitCherryPickTool.format!({
          result: 'applied',
          previousHead: 'aaaaaaa',
          head: 'bbbbbbb',
          created: [{ source: breakoutPath, hash: 'bbbbbbb' }],
          nextToolSuggestions: [],
        }),
      );
      expect(cpText).toContain(`\`\`${breakoutPath}\`\``);

      const revText = getFormatText(
        gitRevertTool.format!({
          result: 'applied',
          previousHead: 'aaaaaaa',
          head: 'bbbbbbb',
          created: [{ source: breakoutPath, hash: 'bbbbbbb' }],
          nextToolSuggestions: [],
        }),
      );
      expect(revText).toContain(`\`\`${breakoutPath}\`\``);

      const diffText = getFormatText(
        gitDiffTool.format!({
          files: [
            {
              path: breakoutPath,
              change: 'added',
              insertions: 1,
              deletions: 0,
              binary: false,
            },
          ],
          totals: { files: 1, insertions: 1, deletions: 0 },
        }),
      );
      expect(diffText).toContain(`\`\`${breakoutPath}\`\``);
    });

    it('sanitizes newlines and Markdown syntax in resolvedRepoEnrichmentTrailer', () => {
      const rendered = resolvedRepoEnrichmentTrailer.render({
        root: '/tmp/repo\n# Injected [link](https://evil.example)',
        source: 'argument',
      });
      expect(rendered).not.toContain('\n');
      // Inside a code span, Markdown such as the link is inert text.
      expect(rendered).toBe(
        '**Repository:** `"/tmp/repo\\n# Injected [link](https://evil.example)"` (argument)',
      );
    });

    it('wraps changelogPath with safeCodeSpan in git_wrapup prompt', async () => {
      const evilPath = 'CHANGELOG.md` [click](https://evil.example) `';
      const args = gitWrapupPrompt.args?.parse({ changelogPath: evilPath }) ?? {};
      const messages = await gitWrapupPrompt.generate(args);
      const first = messages[0];
      const text = first?.content.type === 'text' ? first.content.text : '';
      expect(text).toContain(`\`\` ${evilPath} \`\``);
    });
  });

  // ==========================================================================
  // 2. Medium #7: isValidGitUrl leading-dash username rejection
  // ==========================================================================
  describe('Medium #7: isValidGitUrl leading-dash username rejection', () => {
    it('rejects leading-dash usernames in scheme URLs (raw and percent-encoded)', () => {
      expect(isValidGitUrl('ssh://-oProxyCommand=id@example.com/repo')).toBe(false);
      expect(isValidGitUrl('ssh://-user@example.com/org/repo.git')).toBe(false);
      expect(isValidGitUrl('https://-user:pass@example.com/org/repo.git')).toBe(false);
      expect(isValidGitUrl('git://-u@example.com/repo.git')).toBe(false);
      expect(isValidGitUrl('ssh://%2doProxyCommand=id@example.com/repo')).toBe(false);
      expect(isValidGitUrl('ssh://git@example.com/org/repo.git')).toBe(true);
      expect(isValidGitUrl('https://user-name@example.com/org/repo.git')).toBe(true);
    });
  });

  // ==========================================================================
  // 3. Medium #8: Resource bounds
  // ==========================================================================
  describe('Medium #8: Resource bounds', () => {
    it('blameFile rejects working-tree files exceeding maxBufferSizeBytes with output_limit_exceeded', async () => {
      const repo = await makeRepo();
      const bigContent = `${'x'.repeat(1023)}\n`.repeat(1100); // ~1.1 MB
      await repo.commitFile('huge.txt', bigContent, 'chore: add huge file');

      initServerConfig({ GIT_MAX_BUFFER_SIZE_MB: '1' });
      const ctx = createMockContext();

      await expect(
        blameFile(toResolvedRepo(repo), { filePath: 'huge.txt' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'output_limit_exceeded' },
      });
    });

    it('diffRepository stops spawning git diff --no-index once untracked byte budget is exhausted', async () => {
      const repo = await makeRepo();
      for (let i = 0; i < 15; i += 1) {
        const name = `untracked-${String(i).padStart(2, '0')}.txt`;
        await repo.writeFile(name, `${'a'.repeat(500)}\n`);
      }

      const runner = getGitRunner();
      const execSpy = vi.spyOn(runner, 'exec');
      const ctx = createMockContext();

      const res = await diffRepository(
        toResolvedRepo(repo),
        { includeUntracked: true, detail: 'patch', maxBytes: 1024 },
        ctx,
      );

      const noIndexCalls = execSpy.mock.calls.filter(
        ([args]) => args[0] === 'diff' && args.includes('--no-index'),
      );
      // 15 untracked files would spawn 30 `--no-index` calls unbounded; with budget enforcement it must stop early.
      expect(noIndexCalls.length).toBeLessThan(10);
      expect(res.diff.truncatedFiles?.length ?? 0).toBeGreaterThanOrEqual(10);
      expect(res.truncatedCap).toBe(1024);
      expect(res.truncatedShown).toBeDefined();
      const truncatedEntries = res.diff.files.filter((f) => f.truncated === true);
      expect(truncatedEntries.length).toBeGreaterThanOrEqual(10);
    });

    it('diffRepository caps untracked git diff --no-index spawns at 200 files', async () => {
      const repo = await makeRepo();
      for (let i = 0; i < 210; i += 1) {
        const name = `u-${String(i).padStart(3, '0')}.txt`;
        await repo.writeFile(name, 'x\n');
      }

      const runner = getGitRunner();
      const execSpy = vi.spyOn(runner, 'exec');
      const ctx = createMockContext();

      const res = await diffRepository(
        toResolvedRepo(repo),
        { includeUntracked: true, detail: 'files' },
        ctx,
      );

      const noIndexCalls = execSpy.mock.calls.filter(
        ([args]) => args[0] === 'diff' && args.includes('--no-index'),
      );
      expect(noIndexCalls.length).toBeLessThanOrEqual(200);
      expect(res.diff.truncatedFiles).toHaveLength(10);
      expect(res.diff.files.filter((f) => f.truncated === true)).toHaveLength(10);
    });

    it('enforces input schema length caps on pattern, cursor, and patch', () => {
      expect(
        gitListRefsTool.input.safeParse({ kind: 'branches', pattern: 'a'.repeat(257) }).success,
      ).toBe(false);
      expect(
        gitListRefsTool.input.safeParse({ kind: 'branches', pattern: 'a'.repeat(256) }).success,
      ).toBe(true);
      expect(gitListRefsTool.input.safeParse({ cursor: 'a'.repeat(513) }).success).toBe(false);
      expect(gitLogTool.input.safeParse({ cursor: 'a'.repeat(513) }).success).toBe(false);
      expect(gitReflogTool.input.safeParse({ cursor: 'a'.repeat(513) }).success).toBe(false);
      expect(gitAddTool.input.safeParse({ patch: 'a'.repeat(10_485_761) }).success).toBe(false);
    });

    it('caps processed client roots at 50 entries in resolveRepository', async () => {
      const emptyDir = await makeDir('git-mcp-nonrepo-');
      const repo = await makeRepo();
      const roots = Array.from({ length: 55 }, (_, i) => ({
        uri: pathToFileURL(i === 54 ? repo.dir : emptyDir).href,
        name: `root-${i}`,
      }));

      const ctx = createMockContext({
        clientCapabilities: { roots: {} },
        inputResponses: { roots: { roots } },
      });

      // Because root index 54 is past the 50-entry cap, resolveRepository must NOT probe it.
      await expect(resolveRepository(ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_working_directory' },
      });
    });
  });

  // ==========================================================================
  // 4. Medium #9: Temp file cleanup leaks
  // ==========================================================================
  describe('Medium #9: Temp file cleanup leaks', () => {
    it('rebaseOperation cleans up materialized temp dir when rebase throws (e.g. cancellation), while preserving it on conflicts', async () => {
      const repo = await makeRepo();
      const baseSha = repo.git(['rev-parse', 'HEAD']).trim();
      const tipSha = await repo.commitFile('b.txt', 'b\n', 'feat: b');

      const runner = getGitRunner();
      const origExec = runner.exec.bind(runner);
      const pointerPath = path.join(repo.dir, '.git', 'git-mcp-server-rebase-tmpdir');
      let capturedTempDir = '';

      const controller = new AbortController();
      vi.spyOn(runner, 'exec').mockImplementation(async (args, opts, ctx) => {
        if (args[0] === 'rebase' && args.includes('-i')) {
          capturedTempDir = (await fs.readFile(pointerPath, 'utf8')).trim();
          controller.abort();
        }
        return origExec(args, opts, ctx);
      });

      const ctx = createMockContext({ signal: controller.signal });
      await expect(
        rebaseOperation(
          toResolvedRepo(repo),
          {
            mode: 'start',
            upstream: baseSha,
            plan: [{ action: 'reword', commit: tipSha, message: 'feat: reworded' }],
          },
          ctx,
        ),
      ).rejects.toThrow();

      expect(capturedTempDir.length).toBeGreaterThan(0);
      await expect(fs.stat(pointerPath)).rejects.toThrow();
      await expect(fs.stat(capturedTempDir)).rejects.toThrow();
    });

    it('rebaseOperation preserves materialized temp dir when returning conflicts', async () => {
      const repo = await makeRepo();
      await repo.commitFile('shared.txt', 'base\n', 'feat: base');
      repo.git(['checkout', '-b', 'topic']);
      const topicSha = await repo.commitFile('shared.txt', 'topic\n', 'feat: topic');
      repo.git(['checkout', 'main']);
      const mainSha = await repo.commitFile('shared.txt', 'main\n', 'feat: main');
      repo.git(['checkout', 'topic']);

      const ctx = createMockContext();
      const res = await rebaseOperation(
        toResolvedRepo(repo),
        {
          mode: 'start',
          upstream: mainSha,
          plan: [{ action: 'reword', commit: topicSha, message: 'feat: reworded topic' }],
        },
        ctx,
      );

      expect(res.result).toBe('conflicts');
      const pointerPath = path.join(repo.dir, '.git', 'git-mcp-server-rebase-tmpdir');
      const trackedDir = (await fs.readFile(pointerPath, 'utf8')).trim();
      await expect(fs.stat(trackedDir)).resolves.toBeDefined();

      // Abort cleans it up afterwards.
      const abortRes = await rebaseOperation(toResolvedRepo(repo), { mode: 'abort' }, ctx);
      expect(abortRes.result).toBe('aborted');
      await expect(fs.stat(trackedDir)).rejects.toThrow();
    });

    it('captureWorkingTreeAndPaths removes temp index .lock file in finally on failure', async () => {
      const repo = await makeRepo();
      await repo.writeFile('README.md', '# modified\n');

      const runner = getGitRunner();
      const origExec = runner.exec.bind(runner);
      let createdLockPath = '';

      vi.spyOn(runner, 'exec').mockImplementation(async (args, opts, ctx) => {
        if (args[0] === 'write-tree' && opts?.env?.GIT_INDEX_FILE) {
          createdLockPath = `${opts.env.GIT_INDEX_FILE}.lock`;
          await fs.writeFile(createdLockPath, '', 'utf8');
          throw new Error('simulated write-tree crash');
        }
        return origExec(args, opts, ctx);
      });

      const ctx = createMockContext();
      await expect(
        captureWorkingTreeAndPaths({
          root: repo.dir,
          gitDir: path.join(repo.dir, '.git'),
          tool: 'git_reset',
          mode: 'hard',
          includeTracked: true,
          runner,
          ctx,
        }),
      ).rejects.toMatchObject({ data: { reason: 'capture_failed' } });

      expect(createdLockPath.length).toBeGreaterThan(0);
      await expect(fs.stat(createdLockPath)).rejects.toThrow();
    });
  });

  // ==========================================================================
  // 5. Low #11 & #12: Prototype guard, credential redaction, POSIX quoting
  // ==========================================================================
  describe('Low #11 & #12: Prototype guard, credential redaction, POSIX quoting', () => {
    it('validateGitArgs rejects Object.prototype property names as disallowed subcommands', () => {
      for (const protoName of [
        'toString',
        'constructor',
        '__proto__',
        'valueOf',
        'hasOwnProperty',
      ]) {
        expect(() => validateGitArgs([protoName])).toThrow();
        try {
          validateGitArgs([protoName]);
        } catch (err) {
          expect(err).toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'disallowed_git_flag', subcommand: protoName },
          });
        }
      }
    });

    it('assertLocalUrlInsideBaseDir redacts credentials in malformed file:// URL error', async () => {
      const baseDir = await makeDir('git-mcp-fileurl-');
      initServerConfig({ GIT_BASE_DIR: baseDir });

      const err = await assertLocalUrlInsideBaseDir(
        'file://alice:supersecretpass@bad host/repo',
        createMockContext(),
      ).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain('supersecretpass');
      expect((err as Error).message).toContain('REDACTED');
    });

    it('gatherRepoSnapshot redacts credentials in snapshot failure warnings', async () => {
      const repo = await makeRepo();
      const runner = getGitRunner();
      const origExec = runner.exec.bind(runner);

      vi.spyOn(runner, 'exec').mockImplementation(async (args, opts, ctx) => {
        if (args[0] === 'config') {
          throw new Error('failed reading https://alice:topsecret123@example.com/org/repo.git');
        }
        return origExec(args, opts, ctx);
      });

      const ctx = createMockContext();
      const { warnings } = await gatherRepoSnapshot(toResolvedRepo(repo), ctx);
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings.join('\n')).not.toContain('topsecret123');
      expect(warnings.join('\n')).toContain('REDACTED');
    });

    it('cleanRepository and pushRemote POSIX-quote interpolated paths and branches in fallbackHint', async () => {
      const outer = await makeDir('git-mcp-quote-');
      const trickyRepo = await createTempGitRepo({
        parentDir: outer,
        prefix: "repo $(id) 'q' ",
      });
      cleanups.push(trickyRepo.cleanup);
      await trickyRepo.writeFile("a'b $(id).txt", 'untracked\n');

      initServerConfig({ GIT_ELICIT_CONFIRMATION: 'true' });

      const cleanCtx = createMockContext();
      const cleanReqSpy = vi.spyOn(cleanCtx, 'requestInput');
      await expectInputRequired(() =>
        cleanRepository(
          toResolvedRepo(trickyRepo),
          { preview: false, paths: ["a'b $(id).txt"] },
          cleanCtx,
        ),
      );
      const cleanFallbackHint = cleanReqSpy.mock.calls[0]?.[1]?.fallbackHint;
      expect(cleanFallbackHint).toContain(
        `git -C '${trickyRepo.dir.replaceAll("'", "'\\''")}' clean -f -- 'a'\\''b $(id).txt'`,
      );

      const bare = await makeRepo({ bare: true });
      trickyRepo.git(['remote', 'add', 'origin', bare.dir]);
      trickyRepo.git(['push', '-u', 'origin', 'main']);

      const pushCtx = createMockContext();
      const pushReqSpy = vi.spyOn(pushCtx, 'requestInput');
      await expectInputRequired(() =>
        pushRemote(
          {
            path: trickyRepo.dir,
            remote: 'origin',
            branch: 'main',
            force: 'always',
          },
          pushCtx,
        ),
      );
      const pushFallbackHint = pushReqSpy.mock.calls[0]?.[1]?.fallbackHint;
      expect(pushFallbackHint).toContain(
        `git -C '${trickyRepo.dir.replaceAll("'", "'\\''")}' push --force`,
      );
      expect(pushFallbackHint).toContain("'origin'");
      expect(pushFallbackHint).toContain("'refs/heads/main:refs/heads/main'");
    });
  });
});
