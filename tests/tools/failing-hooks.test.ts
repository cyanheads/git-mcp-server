/**
 * @fileoverview Real-git contract tests for hooks that fail outside
 * `git_commit` and `git_merge`: a finished operation returns its normal result
 * with a notice, an unfinished one throws `hook_rejected` naming the state
 * left, and each recovery is followed to its end. What a hook prints never
 * decides, and failures no hook caused keep their own reasons.
 * @module tests/tools/failing-hooks.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitBranchTool } from '@/mcp-server/tools/definitions/git-branch.tool.js';
import { gitCherryPickTool } from '@/mcp-server/tools/definitions/git-cherry-pick.tool.js';
import { gitCloneTool } from '@/mcp-server/tools/definitions/git-clone.tool.js';
import { gitCommitTool } from '@/mcp-server/tools/definitions/git-commit.tool.js';
import { gitFetchTool } from '@/mcp-server/tools/definitions/git-fetch.tool.js';
import { gitMergeTool } from '@/mcp-server/tools/definitions/git-merge.tool.js';
import { gitPullTool } from '@/mcp-server/tools/definitions/git-pull.tool.js';
import { gitPushTool } from '@/mcp-server/tools/definitions/git-push.tool.js';
import { gitRebaseTool } from '@/mcp-server/tools/definitions/git-rebase.tool.js';
import { gitResetTool } from '@/mcp-server/tools/definitions/git-reset.tool.js';
import { gitRestoreTool } from '@/mcp-server/tools/definitions/git-restore.tool.js';
import { gitRevertTool } from '@/mcp-server/tools/definitions/git-revert.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitTagTool } from '@/mcp-server/tools/definitions/git-tag.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import { getGitRunner, initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  runGitSync,
  type TempGitRepo,
} from '../helpers/git-test-repo.js';
import {
  type ContractResult,
  errorOf,
  structuredOf as structured,
  textOf,
} from '../helpers/tool-result.js';

const HOOK_LINE = 'npm ci failed';
const FAIL = `echo "${HOOK_LINE}" >&2\nexit 3`;

/** Asserts a success whose notice carries the hook's output on both surfaces; returns the notice. */
function expectHookNotice(result: ContractResult, hook: string, line = HOOK_LINE): string {
  expect(result.isError, textOf(result)).not.toBe(true);
  const { notice } = structured<{ notice?: string }>(result);
  expect(notice).toContain(hook);
  expect(notice).toContain(line);
  expect(textOf(result)).toContain(line);
  return notice ?? '';
}

/** Asserts a declared `hook_rejected`, its output on both surfaces, and returns its data. */
function expectHookRejected(
  result: ContractResult,
  hook: string,
  line = HOOK_LINE,
): Record<string, unknown> & { recovery?: { hint?: string } } {
  const error = errorOf(result);
  expect(error, textOf(result)).toMatchObject({
    code: JsonRpcErrorCode.ValidationError,
    data: { reason: 'hook_rejected', hook },
  });
  expect(error.data?.hookOutput).toContain(line);
  expect(textOf(result)).toContain(line);
  expect(textOf(result)).toContain(error.data?.recovery?.hint);
  return error.data ?? {};
}

async function writeHook(hooksDir: string, name: string, script: string): Promise<string> {
  await fs.mkdir(hooksDir, { recursive: true });
  const file = path.join(hooksDir, name);
  await fs.writeFile(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}

describe('Failing hooks (real git)', () => {
  let repo: TempGitRepo;
  let scratch: string;
  const cleanups: Array<() => Promise<void>> = [];

  const hook = (name: string, script = FAIL): Promise<string> =>
    writeHook(path.join(repo.dir, '.git', 'hooks'), name, script);
  const branch = (dir = repo.dir): string => runGitSync(dir, ['branch', '--show-current']).trim();
  const read = (file: string): Promise<string> => fs.readFile(path.join(repo.dir, file), 'utf8');
  const subject = (rev = 'HEAD'): string => repo.git(['log', '-1', '--format=%s', rev]).trim();

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    repo = await createTempGitRepo();
    const dir = await createTempDir();
    scratch = dir.dir;
    cleanups.push(repo.cleanup, dir.cleanup);
    await repo.commitFile('a.txt', 'side\n', 'feat: side');
    repo.git(['branch', 'side']);
    await repo.commitFile('a.txt', 'main\n', 'feat: main');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  /** Points git's global config at a file, for hooks that must exist before the repository does. */
  async function useGlobalHooks(name: string, script = FAIL): Promise<void> {
    const hooksDir = path.join(scratch, 'global-hooks');
    await writeHook(hooksDir, name, script);
    const config = path.join(scratch, 'gitconfig');
    await fs.writeFile(
      config,
      `[core]\n\thooksPath = ${hooksDir}\n[protocol "file"]\n\tallow = always\n`,
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
  }

  describe('post-checkout, which runs once the files are in place', () => {
    it('git_switch returns the switch it made, on an existing branch, a new one, and a detached HEAD', async () => {
      await hook('post-checkout');
      const switched = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'side' });
      expect(expectHookNotice(switched, 'post-checkout')).toContain('exited with code 3');
      expect(structured(switched)).toMatchObject({
        branch: 'side',
        previousBranch: 'main',
        created: false,
        snapshot: { isClean: true },
      });

      const created = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'n1',
        create: true,
      });
      expectHookNotice(created, 'post-checkout');
      expect(structured(created)).toMatchObject({ branch: 'n1', created: true });
      expect(branch()).toBe('n1');

      const detached = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'main',
        detach: true,
      });
      expectHookNotice(detached, 'post-checkout');
      expect(structured(detached)).toMatchObject({
        branch: null,
        head: repo.git(['rev-parse', 'main']).trim(),
      });
    });

    it('git_switch keeps the recovery capture it made', async () => {
      repo.git(['switch', '-q', 'side']);
      await repo.commitFile('new.txt', 'tracked\n', 'feat: new');
      repo.git(['switch', '-q', 'main']);
      await repo.writeFile('.git/info/exclude', 'new.txt\n');
      await repo.writeFile('new.txt', 'mine\n');
      await hook('post-checkout');
      const result = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'side' });
      expectHookNotice(result, 'post-checkout');
      expect(structured(result)).toMatchObject({ recovery: [{ paths: ['new.txt'] }] });
    });

    it("never reads the hook's words as git's: a missing ref, a held lock, or a signing failure it prints", async () => {
      const runs = path.join(scratch, 'runs');
      await hook(
        'post-checkout',
        [
          `echo run >> '${runs}'`,
          'echo "fatal: invalid reference: side" >&2',
          `echo "fatal: Unable to create '/x/index.lock': File exists." >&2`,
          'echo "error: gpg failed to sign the data" >&2',
          'exit 128',
        ].join('\n'),
      );
      const result = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'n1',
        create: true,
      });
      expectHookNotice(result, 'post-checkout', 'invalid reference: side');
      expect(await fs.readFile(runs, 'utf8')).toBe('run\n');
    });

    it('git_switch reports hook_rejected when the hook switched back', async () => {
      await hook(
        'post-checkout',
        `[ "$(git branch --show-current)" = side ] || exit 0\ngit switch -q main\n${FAIL}`,
      );
      const result = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'side' });
      const data = expectHookRejected(result, 'post-checkout');
      expect(errorOf(result).message).toContain('HEAD is on branch "main"');
      expect(branch()).toBe('main');

      await hook('post-checkout', 'exit 0');
      expect(data.recovery?.hint).toContain('git_switch');
      const retry = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'side' });
      expect(structured(retry)).toMatchObject({ branch: 'side' });
    });

    it('leaves git_switch failures alone when the hook never ran, or is not executable', async () => {
      const file = await hook('post-checkout');
      await repo.writeFile('a.txt', 'uncommitted\n');
      const blocked = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'side' });
      expect(errorOf(blocked).data?.reason).toBe('local_changes_conflict');
      const missing = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'nope' });
      expect(errorOf(missing).data?.reason).toBe('branch_not_found');
      repo.git(['-c', 'core.hooksPath=/dev/null', 'restore', 'a.txt']);

      await fs.chmod(file, 0o644);
      const ignored = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'side' });
      expect(ignored.isError).not.toBe(true);
      expect(structured(ignored)).not.toHaveProperty('notice');
    });

    it('finds the hook through a relative core.hooksPath in a linked worktree, and in config', async () => {
      const wt = path.join(scratch, 'wt');
      repo.git(['worktree', 'add', '-q', '-b', 'wt', wt]);
      repo.git(['config', 'core.hooksPath', '.husky']);
      await writeHook(path.join(wt, '.husky'), 'post-checkout', FAIL);
      const relative = await runToolContract(gitSwitchTool, {
        path: wt,
        target: 'n1',
        create: true,
      });
      expectHookNotice(relative, 'post-checkout');
      repo.git(['config', '--unset', 'core.hooksPath']);

      const { major, minor } = getGitRunner().getVersion();
      if (major === 2 && minor < 54) return;
      repo.git(['config', 'hook.deps.event', 'post-checkout']);
      repo.git(['config', 'hook.deps.command', `sh -c 'echo "${HOOK_LINE}" >&2; exit 3'`]);
      const configured = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'side' });
      expectHookNotice(configured, 'post-checkout');
    });

    it('redacts credentials in the output, whole, on both surfaces', async () => {
      const lines = Array.from({ length: 200 }, (_, i) => `echo "line ${i}" >&2`).join('\n');
      await hook(
        'post-checkout',
        `${lines}\necho "GET https://bob:hunter2@example.com/x" >&2\nexit 1`,
      );
      const result = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'side' });
      const notice = expectHookNotice(result, 'post-checkout', 'line 0');
      for (const surface of [notice, textOf(result)]) {
        expect(surface).toContain('line 199');
        expect(surface).toContain('https://REDACTED@example.com/x');
        expect(surface).not.toContain('hunter2');
      }
    });

    it('git_restore returns what it restored, for each target and any exit code', async () => {
      await hook('post-checkout', `echo "${HOOK_LINE}" >&2\nexit 128`);
      await repo.writeFile('a.txt', 'edited\n');
      repo.git(['add', 'a.txt']);
      const staged = await runToolContract(gitRestoreTool, { path: repo.dir, paths: ['a.txt'] });
      expect(expectHookNotice(staged, 'post-checkout')).toContain('exited with code 128');
      expect(structured(staged)).toMatchObject({
        restored: ['a.txt'],
        target: 'staged',
        status: { stagedCount: 0, unstagedCount: 1 },
      });

      for (const target of ['worktree', 'both'] as const) {
        await repo.writeFile('a.txt', 'edited\n');
        const result = await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['a.txt'],
          target,
        });
        expectHookNotice(result, 'post-checkout');
        expect(structured(result)).toMatchObject({ restored: ['a.txt'], recovery: [{}] });
        expect(await read('a.txt')).toBe('main\n');
      }
    });

    it('git_restore reports hook_rejected with its captures when the hook undid the restore', async () => {
      await hook('post-checkout', `echo again > a.txt\n${FAIL}`);
      await repo.writeFile('a.txt', 'edited\n');
      const result = await runToolContract(gitRestoreTool, {
        path: repo.dir,
        paths: ['a.txt'],
        target: 'worktree',
      });
      const data = expectHookRejected(result, 'post-checkout');
      expect(data).toMatchObject({ paths: ['a.txt'], captures: [{ kind: 'files' }] });
      expect(textOf(result)).toContain((data.captures as Array<{ hash: string }>)[0]?.hash);
    });

    it('git_clone keeps the clone and sets the session directory', async () => {
      await useGlobalHooks('post-checkout');
      const destination = path.join(scratch, 'clone');
      const result = await runToolContract(gitCloneTool, { url: repo.dir, path: destination });
      expectHookNotice(result, 'post-checkout');
      expect(structured(result)).toMatchObject({
        branch: 'main',
        head: repo.git(['rev-parse', 'HEAD']).trim(),
        workingDirSet: true,
      });
      expect(await fs.readFile(path.join(destination, 'a.txt'), 'utf8')).toBe('main\n');
    });

    it('git_clone keeps submodules whose checkout only the hook failed', async () => {
      const parent = await createTempGitRepo();
      cleanups.push(parent.cleanup);
      const allow = ['-c', 'protocol.file.allow=always'];
      parent.git([...allow, 'submodule', '--quiet', 'add', repo.dir, 'sub']);
      parent.git(['commit', '-qm', 'feat: sub']);
      await useGlobalHooks('post-checkout');
      const destination = path.join(scratch, 'clone');
      const result = await runToolContract(gitCloneTool, {
        url: parent.dir,
        path: destination,
        recurseSubmodules: true,
      });
      expect(expectHookNotice(result, 'post-checkout')).toContain('"sub"');
      expect(structured<{ submodules: object[] }>(result).submodules).toEqual([
        { path: 'sub', commit: repo.git(['rev-parse', 'HEAD']).trim() },
      ]);
      expect(await fs.readFile(path.join(destination, 'sub', 'a.txt'), 'utf8')).toBe('main\n');
    });

    it('git_worktree add returns the worktree with both notices', async () => {
      await hook('post-checkout');
      const worktreePath = path.join(scratch, 'wt');
      const result = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath,
        branch: 'w',
        lock: true,
      });
      expect(expectHookNotice(result, 'post-checkout')).toContain(`Pass path: "${worktreePath}"`);
      expect(structured(result)).toMatchObject({ worktree: { path: worktreePath, branch: 'w' } });
      expect(branch(worktreePath)).toBe('w');
      expect(repo.git(['worktree', 'list', '--porcelain'])).toContain('locked');
    });
  });

  describe('git_push', () => {
    let remote: TempGitRepo;
    const push = (args: Record<string, unknown> = {}): Promise<ContractResult> =>
      runToolContract(gitPushTool, { path: repo.dir, remote: 'origin', ...args });

    beforeEach(async () => {
      remote = await createTempGitRepo({ bare: true });
      cleanups.push(remote.cleanup);
      repo.git(['remote', 'add', 'origin', remote.dir]);
    });

    it('reports hook_rejected with nothing pushed when pre-push fails, on a dry run too', async () => {
      // The hook prints a line of git's own porcelain output, on the stream git uses for it.
      await hook(
        'pre-push',
        `printf '!\\trefs/heads/main:refs/heads/main\\t[rejected] (non-fast-forward)\\n'\necho "lint failed: 3 errors"\nexit 1`,
      );
      for (const dryRun of [false, true]) {
        const result = await push({ dryRun, setUpstream: true });
        const data = expectHookRejected(result, 'pre-push', 'lint failed: 3 errors');
        expect(errorOf(result).message).toContain('Nothing was pushed to "origin".');
        expect(JSON.stringify(data)).not.toContain('noVerify');
      }
      expect(remote.git(['for-each-ref'])).toBe('');

      await hook('pre-push', 'exit 0');
      const retry = await push({ setUpstream: true });
      expect(structured(retry)).toMatchObject({ upstreamSet: true, updates: [{ result: 'new' }] });
    });

    it('covers a tag push and a remote delete', async () => {
      repo.git(['tag', 'v1']);
      await push();
      await hook('pre-push');
      for (const args of [{ tag: 'v1' }, { tags: 'all' }, { branch: 'main', delete: true }]) {
        expectHookRejected(await push({ ...args, confirmed: true }), 'pre-push');
      }
      expect(remote.git(['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main\n');
    });

    it('leaves pushes alone that no local hook failed', async () => {
      const passed = `echo "error: the pre-push hook failed" >&2\nexit 0`;
      await hook('pre-push', passed);
      await writeHook(path.join(remote.dir, 'hooks'), 'pre-receive', 'echo no\nexit 1');
      const declined = await push();
      expect(errorOf(declined).data?.reason).toBe('remote_rejected');

      await fs.rm(path.join(remote.dir, 'hooks', 'pre-receive'));
      await push();
      repo.git(['reset', '-q', '--hard', 'side']);
      const behind = await push();
      expect(errorOf(behind).data?.reason).toBe('non_fast_forward');

      await fs.rm(remote.dir, { recursive: true });
      const gone = await push();
      expect(errorOf(gone).data?.reason).toBe('repository_not_found');
    });

    it("says a submodule's hook stopped the push, and that this repository pushed nothing", async () => {
      const subRemote = await createTempGitRepo({ bare: true });
      cleanups.push(subRemote.cleanup);
      repo.git(['push', '-q', subRemote.dir, 'main']);
      const allow = ['-c', 'protocol.file.allow=always'];
      repo.git([...allow, 'submodule', '--quiet', 'add', subRemote.dir, 'sub']);
      repo.git(['commit', '-qm', 'feat: sub']);
      const sub = path.join(repo.dir, 'sub');
      const identity = ['-c', 'user.name=S', '-c', 'user.email=s@example.com'];
      runGitSync(sub, [...identity, 'commit', '-q', '--allow-empty', '-m', 'feat: in sub']);
      repo.git(['commit', '-qam', 'feat: bump sub']);
      repo.git(['config', 'push.recurseSubmodules', 'on-demand']);
      await writeHook(path.join(repo.dir, '.git', 'modules', 'sub', 'hooks'), 'pre-push', FAIL);
      const result = await push();
      expectHookRejected(result, 'pre-push');
      expect(errorOf(result).message).toContain('push of a submodule');
      expect(remote.git(['for-each-ref'])).toBe('');
    });
  });

  describe('rebase, cherry-pick, and revert', () => {
    let flag: string;

    /** A hook that fails while the flag file exists, so a test can fix it between two calls. */
    const flaggedHook = async (name: string, when = 'true'): Promise<void> => {
      flag = path.join(scratch, `failing-${name}`);
      await fs.writeFile(flag, '');
      await hook(name, `[ -e '${flag}' ] || exit 0\n{ ${when}; } || exit 0\n${FAIL}`);
    };
    const fixHook = (): Promise<void> => fs.rm(flag);
    const isInProgress = async (marker: string): Promise<boolean> =>
      await fs.access(path.join(repo.dir, '.git', marker)).then(
        () => true,
        () => false,
      );
    /** Author, author date, message, and tree of every commit since main. */
    const history = (since = 'main'): string =>
      repo.git(['log', '--format=%an %ad %B%T', '--date=raw', `${since}..`]);

    const commitAs = async (author: string, file: string, message: string): Promise<string> => {
      await repo.writeFile(file, `${file}\n`);
      repo.git(['add', file]);
      repo.git([
        'commit',
        '-q',
        `--author=${author} <${author}@example.com>`,
        '--date=@1600000000 +0100',
        '-m',
        message,
      ]);
      return repo.git(['rev-parse', 'HEAD']).trim();
    };

    /** Three commits on `side`, which main has moved past; returns their hashes. */
    async function threeCommits(second = 'feat: two\n\n# kept line'): Promise<string[]> {
      repo.git(['switch', '-q', 'side']);
      return [
        await commitAs('Ann', 'one.txt', 'feat: one'),
        await commitAs('Bob', 'two.txt', second),
        await commitAs('Cyd', 'three.txt', 'feat: three'),
      ];
    }

    const rebase = (args: Record<string, unknown>): Promise<ContractResult> =>
      runToolContract(gitRebaseTool, { path: repo.dir, ...args });

    /**
     * Asserts that `continue` is offered exactly when git recorded the commit it
     * stopped on, which git 2.54 does not for a pick or fixup; returns whether it is.
     */
    async function expectContinueOffered(
      data: ReturnType<typeof expectHookRejected>,
    ): Promise<boolean> {
      const isRecorded = await isInProgress('rebase-merge/stopped-sha');
      expect(data.recovery?.hint?.includes("mode: 'continue'")).toBe(isRecorded);
      return isRecorded;
    }

    async function followRebaseHint(
      data: ReturnType<typeof expectHookRejected>,
      startAgain: () => Promise<ContractResult>,
    ): Promise<void> {
      if (await expectContinueOffered(data)) {
        const finished = await rebase({ mode: 'continue' });
        expect(structured(finished)).toMatchObject({ result: 'continued' });
        return;
      }
      expect((await rebase({ mode: 'abort' })).isError).not.toBe(true);
      expect(structured(await startAgain())).toMatchObject({ result: 'rebased' });
    }

    it('git_rebase says nothing changed when pre-rebase fails, and starts once it passes', async () => {
      await threeCommits();
      const before = repo.git(['rev-parse', 'HEAD']);
      await flaggedHook('pre-rebase');
      const data = expectHookRejected(await rebase({ upstream: 'main' }), 'pre-rebase');
      expect(data).not.toHaveProperty('captures');
      expect(data.recovery?.hint).toContain('call git_rebase again');
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(before);
      expect(repo.git(['status', '--porcelain'])).toBe('');
      await fixHook();
      expect(structured(await rebase({ upstream: 'main' }))).toMatchObject({ result: 'rebased' });
    });

    it.each([
      ['a pick', {}, 'feat: two\n\n# kept line'],
      ['a fixup', { autosquash: true }, 'fixup! feat: one'],
      ['a squash', { autosquash: true }, 'squash! feat: one\n\nmore'],
    ])('git_rebase continue finishes %s a hook stopped', async (_, args, second) => {
      await threeCommits(second);
      const start = repo.git(['rev-parse', 'HEAD']).trim();
      expect(structured(await rebase({ upstream: 'main', ...args }))).toMatchObject({
        result: 'rebased',
      });
      const clean = history();
      repo.git(['reset', '-q', '--hard', start]);

      // The second step: `two.txt` is staged, and not yet committed.
      await flaggedHook('prepare-commit-msg', 'git diff --cached --name-only | grep -q two.txt');
      const stopped = await rebase({ upstream: 'main', ...args });
      const data = expectHookRejected(stopped, 'prepare-commit-msg');
      expect(errorOf(stopped).message).toContain('still in progress');
      expect(data).toMatchObject({ captures: [{ kind: 'tip', hash: start }] });

      if (await expectContinueOffered(data)) {
        // Continuing over the unfixed hook stops at the same place.
        expectHookRejected(await rebase({ mode: 'continue' }), 'prepare-commit-msg');
      }
      await fixHook();
      await followRebaseHint(data, () => rebase({ upstream: 'main', ...args }));
      expect(history()).toBe(clean);
      expect(branch()).toBe('side');
    });

    it('git_rebase sends a plan whose amend the hook stopped back to the start', async () => {
      const [one, two, three] = await threeCommits();
      const plan = [
        { action: 'pick', commit: one },
        { action: 'reword', commit: two, message: 'feat: reworded' },
        { action: 'pick', commit: three },
      ];
      // Only the amend finds nothing staged beyond the commit it replaces.
      await flaggedHook('prepare-commit-msg', 'git diff --cached --quiet');
      const stopped = await rebase({ upstream: 'main', plan });
      const data = expectHookRejected(stopped, 'prepare-commit-msg');
      expect(data.recovery?.hint).toContain("mode: 'abort'");
      expect(data.recovery?.hint).not.toContain("mode: 'continue'");
      await fixHook();
      expect((await rebase({ mode: 'abort' })).isError).not.toBe(true);
      expect(structured(await rebase({ upstream: 'main', plan }))).toMatchObject({ rewritten: 3 });
      expect(subject('HEAD~1')).toBe('feat: reworded');
    });

    it.each(['applypatch-msg', 'pre-applypatch'])(
      'git_rebase on the apply backend restarts after %s',
      async (name) => {
        await threeCommits();
        repo.git(['config', 'rebase.backend', 'apply']);
        await flaggedHook(name);
        const data = expectHookRejected(await rebase({ upstream: 'main' }), name);
        expect(data.recovery?.hint).toContain("mode: 'abort'");
        await fixHook();
        expect((await rebase({ mode: 'abort' })).isError).not.toBe(true);
        expect(structured(await rebase({ upstream: 'main' }))).toMatchObject({ rewritten: 3 });
      },
    );

    it('git_rebase ignores the hooks git ignores, and keeps an empty stop and a conflict', async () => {
      await threeCommits();
      for (const name of ['post-checkout', 'post-commit', 'post-rewrite', 'commit-msg']) {
        await hook(name);
      }
      const done = await rebase({ upstream: 'main' });
      expect(structured(done)).toMatchObject({ result: 'rebased', rewritten: 3 });
      await fs.rm(path.join(repo.dir, '.git', 'hooks'), { recursive: true });

      await repo.commitFile('a.txt', 'ours\n', 'feat: ours');
      repo.git(['switch', '-q', 'main']);
      await repo.commitFile('a.txt', 'theirs\n', 'feat: theirs');
      repo.git(['switch', '-q', 'side']);
      await hook('prepare-commit-msg', 'exit 0');
      expect(structured(await rebase({ upstream: 'main' }))).toMatchObject({ result: 'conflicts' });
      await repo.writeFile('a.txt', 'resolved\n');
      repo.git(['add', 'a.txt']);
      await flaggedHook('prepare-commit-msg', 'echo "nothing to commit" >&2');
      const stopped = await rebase({ mode: 'continue' });
      expectHookRejected(stopped, 'prepare-commit-msg', 'nothing to commit');
      await fixHook();
      expect(structured(await rebase({ mode: 'continue' }))).toMatchObject({ result: 'continued' });
      expect(subject()).toBe('feat: ours');
    });

    it('git_pull with rebase reports the stop, and git_rebase finishes it', async () => {
      const remote = await createTempGitRepo({ bare: true });
      cleanups.push(remote.cleanup);
      repo.git(['remote', 'add', 'origin', remote.dir]);
      repo.git(['push', '-q', 'origin', 'main:side']);
      await threeCommits();
      const pull = () =>
        runToolContract(gitPullTool, {
          path: repo.dir,
          remote: 'origin',
          branch: 'side',
          strategy: 'rebase',
        });
      await flaggedHook('pre-rebase');
      const refused = expectHookRejected(await pull(), 'pre-rebase');
      expect(refused.recovery?.hint).toContain('git_pull again');
      await fixHook();
      await flaggedHook('prepare-commit-msg');
      const data = expectHookRejected(await pull(), 'prepare-commit-msg');
      expect(data.recovery?.hint).toContain('call git_rebase { mode:');
      await fixHook();
      await followRebaseHint(data, pull);
    });

    it('git_cherry_pick continue finishes a sequence the hook stopped, on start and on continue', async () => {
      const commits = await threeCommits();
      repo.git(['switch', '-q', 'main']);
      const base = repo.git(['rev-parse', 'HEAD']).trim();
      const pick = (args: Record<string, unknown>) =>
        runToolContract(gitCherryPickTool, { path: repo.dir, ...args });
      await pick({ commits, signoff: true });
      const clean = history(base);
      repo.git(['reset', '-q', '--hard', base]);

      await flaggedHook('prepare-commit-msg', 'git diff --cached --name-only | grep -q two.txt');
      const stopped = await pick({ commits, signoff: true });
      const data = expectHookRejected(stopped, 'prepare-commit-msg');
      expect(data).toMatchObject({ created: [{ source: commits[0] }] });
      expect(data.recovery?.hint).toContain("mode: 'continue'");
      expect(await isInProgress('CHERRY_PICK_HEAD')).toBe(true);
      expectHookRejected(await pick({ mode: 'continue' }), 'prepare-commit-msg');
      await fixHook();

      await flaggedHook('commit-msg');
      expectHookRejected(await pick({ mode: 'continue' }), 'commit-msg');
      await fixHook();
      const finished = await pick({ mode: 'continue' });
      expect(structured(finished)).toMatchObject({
        result: 'continued',
        created: [{ source: commits[1] }, { source: commits[2] }],
      });
      expect(history(base)).toBe(clean);
    });

    it('git_revert starts over after the hook stopped it, one commit or several', async () => {
      await threeCommits();
      const revert = (args: Record<string, unknown>) =>
        runToolContract(gitRevertTool, { path: repo.dir, ...args });
      await flaggedHook('prepare-commit-msg');
      const single = await revert({ commits: ['HEAD'] });
      const data = expectHookRejected(single, 'prepare-commit-msg');
      expect(errorOf(single).message).toContain('No revert is in progress, but the changes');
      expect(data.recovery?.hint).toContain("git_reset { mode: 'merge' }");
      await fixHook();
      await runToolContract(gitResetTool, { path: repo.dir, mode: 'merge' });
      expect(repo.git(['status', '--porcelain'])).toBe('');
      expect(structured(await revert({ commits: ['HEAD'] }))).toMatchObject({ result: 'applied' });

      await flaggedHook('prepare-commit-msg', 'git diff --cached --name-only | grep -q one.txt');
      const several = await revert({ commits: ['HEAD~2', 'HEAD~3'] });
      const sequence = expectHookRejected(several, 'prepare-commit-msg');
      expect(sequence).toMatchObject({ created: [{}] });
      expect(sequence.recovery?.hint).toContain("mode: 'abort'");
      await fixHook();
      expect((await revert({ mode: 'abort' })).isError).not.toBe(true);
      expect(subject()).toBe('Revert "feat: three"');
      const again = await revert({ commits: ['HEAD~2', 'HEAD~3'] });
      expect(structured(again)).toMatchObject({ result: 'applied', created: [{}, {}] });
    });

    it('tells a signing failure from a hook that prints one', async () => {
      const [, , three] = await threeCommits();
      repo.git(['switch', '-q', 'main']);
      const pick = () =>
        runToolContract(gitCherryPickTool, { path: repo.dir, commits: [three ?? ''] });
      await hook('prepare-commit-msg', 'echo "error: gpg failed to sign the data" >&2\nexit 1');
      expectHookRejected(await pick(), 'prepare-commit-msg', 'gpg failed to sign');
      repo.git(['cherry-pick', '--abort']);

      vi.stubEnv('GIT_SIGN_COMMITS', undefined);
      resetServerConfig();
      repo.git(['config', 'commit.gpgSign', 'true']);
      repo.git(['config', 'gpg.program', 'false']);
      await hook('prepare-commit-msg', 'exit 0');
      expect(errorOf(await pick()).data?.reason).toBe('signing_failed');
    });

    it.each(['signing failed: checksum mismatch', 'error: gpg failed to sign the data'])(
      'reports a commit-msg hook that prints "%s" as the hook, and keeps the merge',
      async (line) => {
        vi.stubEnv('GIT_SIGN_COMMITS', undefined);
        resetServerConfig();
        const upstream = path.join(scratch, 'upstream.git');
        runGitSync(scratch, ['init', '-q', '--bare', upstream]);
        repo.git(['switch', '-q', '-c', 'topic']);
        await repo.commitFile('t.txt', 't\n', 'feat: t');
        repo.git(['remote', 'add', 'origin', upstream]);
        repo.git(['push', '-q', 'origin', 'topic:main']);
        repo.git(['switch', '-q', 'main']);
        await repo.commitFile('m.txt', 'm\n', 'feat: m');
        await hook('commit-msg', `echo "${line}" >&2\nexit 1`);
        const calls = [
          () => runToolContract(gitMergeTool, { path: repo.dir, ref: 'topic' }),
          () => runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' }),
          () =>
            runToolContract(gitPullTool, {
              path: repo.dir,
              remote: 'origin',
              branch: 'main',
              strategy: 'merge',
            }),
        ];
        for (const [idx, call] of calls.entries()) {
          if (idx === 2) repo.git(['merge', '--abort']);
          const error = errorOf(await call());
          expect(error.data, `call ${idx}`).toMatchObject({ reason: 'hook_rejected' });
          expect(error.data?.hookOutput).toContain(line);
          expect(repo.git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).trim()).not.toBe('');
        }
      },
    );
  });

  describe('reference-transaction', () => {
    const call = (
      tool: Parameters<typeof runToolContract>[0],
      args: Record<string, unknown>,
    ): Promise<ContractResult> => runToolContract(tool, { path: repo.dir, ...args });

    /** Refuses every update of a ref matching the shell pattern. */
    const refuse = (pattern: string): Promise<string> =>
      hook(
        'reference-transaction',
        `[ "$1" = prepared ] || exit 0\nwhile read -r old new ref; do\n  case "$ref" in ${pattern}) ${FAIL.replace('\n', '; ')};; esac\ndone\nexit 0`,
      );
    const allow = (): Promise<void> =>
      fs.rm(path.join(repo.dir, '.git', 'hooks', 'reference-transaction'));
    const REFUSED = 'reference-transaction';
    const refs = (): string => repo.git(['for-each-ref', '--format=%(refname) %(objectname)']);

    it('git_branch, git_tag, and git_commit leave their refs, say where they are, and work once allowed', async () => {
      repo.git(['tag', 'v0']);
      await repo.writeFile('a.txt', 'staged\n');
      repo.git(['add', 'a.txt']);
      const main = repo.git(['rev-parse', 'main']).trim();
      const cases = [
        ['heads/n2', gitBranchTool, 'Branch "n2" does not exist.', { mode: 'create', name: 'n2' }],
        [
          'heads/side',
          gitBranchTool,
          'Branch "side" is at ',
          { mode: 'create', name: 'side', force: true },
        ],
        // git asks the hook about the old name only.
        [
          'heads/side',
          gitBranchTool,
          'Branch "s9" does not exist. Branch "side" is at ',
          { mode: 'rename', name: 'side', newName: 's9' },
        ],
        ['tags/v1', gitTagTool, 'Tag "v1" does not exist.', { mode: 'create', name: 'v1' }],
        [
          'tags/v0',
          gitTagTool,
          `Tag "v0" is at ${main}.`,
          { mode: 'create', name: 'v0', target: 's9', force: true },
        ],
        ['tags/v0', gitTagTool, 'Tag "v0" is at ', { mode: 'delete', name: 'v0' }],
        ['heads/main', gitCommitTool, 'still is', { message: 'feat: c' }],
        [
          'heads/s9',
          gitBranchTool,
          'Branch "s9" is at ',
          { mode: 'delete', name: 's9', force: true },
        ],
      ] as const;
      for (const [refName, tool, state, args] of cases) {
        const pattern = `refs/${refName}`;
        const before = refs().replace(/^refs\/git-mcp-server.*\n/gm, '');
        await refuse(pattern);
        const result = await call(tool, args);
        const label = `${pattern} ${JSON.stringify(args)}`;
        expectHookRejected(result, REFUSED);
        expect(errorOf(result).message, label).toContain(state);
        expect(refs().replace(/^refs\/git-mcp-server.*\n/gm, ''), label).toBe(before);
        await allow();
        const retried = await call(tool, args);
        expect(retried.isError, `${label}: ${textOf(retried)}`).not.toBe(true);
      }
    });

    it('git_switch says which half was done, and both ways on work', async () => {
      await refuse('HEAD');
      const switched = await call(gitSwitchTool, { target: 'side' });
      const data = expectHookRejected(switched, REFUSED);
      expect(errorOf(switched).message).toContain('HEAD is on branch "main". The working tree');
      expect(data.recovery?.hint).toContain("git_reset { mode: 'merge' }");
      expect(await read('a.txt')).toBe('side\n');
      expect((await call(gitResetTool, { mode: 'merge' })).isError).not.toBe(true);
      expect(await read('a.txt')).toBe('main\n');
      expect(repo.git(['status', '--porcelain'])).toBe('');

      const created = await call(gitSwitchTool, { target: 'n1', create: true, startPoint: 'side' });
      const createdData = expectHookRejected(created, REFUSED);
      expect(errorOf(created).message).toContain('Branch "n1" was created.');
      expect(createdData.recovery?.hint).toContain('without create');
      await allow();
      expect(structured(await call(gitSwitchTool, { target: 'n1' }))).toMatchObject({
        branch: 'n1',
        snapshot: { isClean: true },
      });

      await refuse('refs/heads/n2');
      const unborn = await call(gitSwitchTool, { target: 'n2', create: true });
      expectHookRejected(unborn, REFUSED);
      expect(errorOf(unborn).message).toContain('No switched files were left behind.');
      await allow();
      expect(structured(await call(gitSwitchTool, { target: 'n2', create: true }))).toMatchObject({
        branch: 'n2',
      });
    });

    it.each(['soft', 'mixed', 'hard', 'merge', 'keep'])(
      'git_reset %s says what it already reset; the retry and the way back both work',
      async (mode) => {
        const main = repo.git(['rev-parse', 'main']).trim();
        const side = repo.git(['rev-parse', 'side']).trim();
        for (const way of ['retry', 'undo'] as const) {
          await refuse('refs/heads/main');
          const result = await call(gitResetTool, { mode, target: 'side' });
          const data = expectHookRejected(result, REFUSED);
          expect(errorOf(result).message).toContain(`HEAD did not move from ${main}.`);
          expect(data).toMatchObject({ captures: [{ kind: 'tip', hash: main }] });
          await allow();
          if (way === 'retry') {
            const retried = await call(gitResetTool, { mode, target: 'side' });
            expect(retried.isError, textOf(retried)).not.toBe(true);
            expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(side);
            repo.git(['reset', '-q', '--hard', main]);
          } else if (mode !== 'soft') {
            const undo = mode === 'mixed' ? 'mixed' : 'merge';
            expect(data.recovery?.hint).toContain(`git_reset { mode: '${undo}' }`);
            await call(gitResetTool, { mode: undo });
            expect(repo.git(['status', '--porcelain'])).toBe('');
          }
        }
      },
    );

    it('git_reset to the commit HEAD is on is complete, whatever the hook says', async () => {
      await repo.writeFile('a.txt', 'edited\n');
      await refuse('refs/heads/main');
      const result = await call(gitResetTool, { mode: 'hard' });
      expectHookNotice(result, REFUSED);
      expect(structured(result)).toMatchObject({ filesAffected: ['a.txt'], recovery: [{}] });
      expect(await read('a.txt')).toBe('main\n');
    });

    it('git_fetch names the remote it refused and the refs that did move', async () => {
      for (const name of ['origin', 'o2']) {
        const remote = await createTempGitRepo({ bare: true });
        cleanups.push(remote.cleanup);
        repo.git(['push', '-q', remote.dir, 'main', 'side']);
        repo.git(['remote', 'add', name, remote.dir]);
      }
      await refuse('refs/remotes/origin/side');
      const single = expectHookRejected(await call(gitFetchTool, { remote: 'origin' }), REFUSED);
      expect(single).toMatchObject({ remotes: ['origin'] });
      expect(single).not.toHaveProperty('updated');

      const all = await call(gitFetchTool, { all: true });
      const data = expectHookRejected(all, REFUSED);
      expect(data.remotes).toEqual(['origin']);
      expect((data.updated as Array<{ ref: string }>).map(({ ref }) => ref)).toEqual([
        'refs/remotes/o2/main',
        'refs/remotes/o2/side',
      ]);
      expect(errorOf(all).message).toContain('refs/remotes/o2/side');

      // A remote that cannot be reached is not the hook's doing.
      repo.git(['remote', 'set-url', 'o2', path.join(scratch, 'gone')]);
      const mixed = await call(gitFetchTool, { all: true });
      expect(errorOf(mixed).data?.reason).toBe('repository_not_found');

      await allow();
      expect((await call(gitFetchTool, { remote: 'origin' })).isError).not.toBe(true);
    });

    it('git_fetch does not ask for unshallow again once the history is here', async () => {
      const remote = await createTempGitRepo({ bare: true });
      cleanups.push(remote.cleanup);
      repo.git(['push', '-q', remote.dir, 'main']);
      const shallow = path.join(scratch, 'shallow');
      repo.git(['clone', '-q', '--depth=1', `file://${remote.dir}`, shallow]);
      repo.git(['push', '-q', remote.dir, 'side']);
      runGitSync(shallow, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
      const hooks = path.join(shallow, '.git', 'hooks');
      await writeHook(hooks, 'reference-transaction', `[ "$1" = prepared ] || exit 0\n${FAIL}`);
      const result = await runToolContract(gitFetchTool, { path: shallow, unshallow: true });
      const data = expectHookRejected(result, REFUSED);
      const isShallow = runGitSync(shallow, ['rev-parse', '--is-shallow-repository']).trim();
      expect(data.recovery?.hint?.includes('without unshallow')).toBe(isShallow === 'false');
      await fs.rm(path.join(hooks, 'reference-transaction'));
      const retry = await runToolContract(gitFetchTool, {
        path: shallow,
        ...(isShallow === 'true' ? { unshallow: true } : {}),
      });
      expect(retry.isError, textOf(retry)).not.toBe(true);
    });

    it('git_push succeeds with a notice when only the tracking branch was refused', async () => {
      const remote = await createTempGitRepo({ bare: true });
      cleanups.push(remote.cleanup);
      repo.git(['remote', 'add', 'origin', remote.dir]);
      await refuse('refs/remotes/*');
      const result = await call(gitPushTool, { remote: 'origin', setUpstream: true });
      expect(expectHookNotice(result, REFUSED)).toContain('git_fetch updates them');
      expect(structured(result)).toMatchObject({ updates: [{ result: 'new' }], upstreamSet: true });
      expect(remote.git(['rev-parse', 'main'])).toBe(repo.git(['rev-parse', 'main']));
      expect(repo.git(['config', 'branch.main.remote']).trim()).toBe('origin');
      await allow();
      const fetched = await call(gitFetchTool, { remote: 'origin' });
      expect(structured(fetched)).toMatchObject({ updated: [{ ref: 'refs/remotes/origin/main' }] });
    });

    it('git_merge and git_pull go on from a refused fast-forward and a refused merge commit', async () => {
      repo.git(['switch', '-q', 'side']);
      const side = repo.git(['rev-parse', 'side']).trim();
      await refuse('refs/heads/side');
      const forward = await call(gitMergeTool, { ref: 'main' });
      expectHookRejected(forward, REFUSED);
      expect(errorOf(forward).message).toContain('HEAD did not move, but the working tree');
      await allow();
      expect(structured(await call(gitMergeTool, { ref: 'main' }))).toMatchObject({
        result: 'fast-forward',
      });

      repo.git(['reset', '-q', '--hard', side]);
      const remote = await createTempGitRepo({ bare: true });
      cleanups.push(remote.cleanup);
      repo.git(['push', '-q', remote.dir, 'main']);
      repo.git(['remote', 'add', 'origin', remote.dir]);
      const pullArgs = { remote: 'origin', branch: 'main' };
      await refuse('refs/remotes/*');
      const unfetched = await call(gitPullTool, pullArgs);
      expectHookRejected(unfetched, REFUSED);
      expect(errorOf(unfetched).message).toContain('nothing was pulled');
      await refuse('refs/heads/side');
      expectHookRejected(await call(gitPullTool, pullArgs), REFUSED);
      await allow();
      expect(structured(await call(gitPullTool, pullArgs))).toMatchObject({
        result: 'fast-forward',
      });

      repo.git(['reset', '-q', '--hard', side]);
      await repo.commitFile('b.txt', 'b\n', 'feat: b');
      await refuse('refs/heads/side');
      const merged = await call(gitPullTool, { ...pullArgs, strategy: 'merge' });
      const data = expectHookRejected(merged, REFUSED);
      expect(data.recovery?.hint).toContain("git_merge { mode: 'continue' }");
      expectHookRejected(await call(gitMergeTool, { mode: 'continue' }), REFUSED);
      expectHookRejected(await call(gitMergeTool, { mode: 'abort' }), REFUSED);
      await allow();
      if (repo.git(['status', '--porcelain']).length > 0) {
        expect(structured(await call(gitMergeTool, { mode: 'continue' }))).toMatchObject({
          result: 'continued',
        });
      } else {
        expect((await call(gitMergeTool, { mode: 'abort' })).isError).not.toBe(true);
        const again = await call(gitPullTool, { ...pullArgs, strategy: 'merge' });
        expect(structured(again)).toMatchObject({ result: 'merged' });
      }
    });

    it.each(['ORIG_HEAD', 'HEAD', 'refs/heads/side'])(
      'git_rebase restarts after %s was refused',
      async (ref) => {
        repo.git(['switch', '-q', 'side']);
        await repo.commitFile('b.txt', 'b\n', 'feat: b');
        await refuse(ref);
        const stopped = await call(gitRebaseTool, { upstream: 'main' });
        const data = expectHookRejected(stopped, REFUSED);
        expect(data.recovery?.hint).toContain("mode: 'abort'");
        await allow();
        expect((await call(gitRebaseTool, { mode: 'abort' })).isError).not.toBe(true);
        expect(structured(await call(gitRebaseTool, { upstream: 'main' }))).toMatchObject({
          result: 'rebased',
          rewritten: 1,
        });
      },
    );

    it('git_cherry_pick continues, and an abort the hook refuses can be repeated', async () => {
      repo.git(['switch', '-q', 'side']);
      const pickMe = await repo.commitFile('b.txt', 'b\n', 'feat: b');
      repo.git(['switch', '-q', 'main']);
      await refuse('refs/heads/main');
      const data = expectHookRejected(
        await call(gitCherryPickTool, { commits: [pickMe] }),
        REFUSED,
      );
      expect(data.recovery?.hint).toContain("mode: 'continue'");
      await allow();
      expect(structured(await call(gitCherryPickTool, { mode: 'continue' }))).toMatchObject({
        result: 'continued',
        created: [{ source: pickMe }],
      });

      repo.git(['reset', '-q', '--hard', 'HEAD~1']);
      await refuse('refs/heads/main');
      expectHookRejected(await call(gitCherryPickTool, { commits: [pickMe] }), REFUSED);
      const aborted = await call(gitCherryPickTool, { mode: 'abort' });
      const abortData = expectHookRejected(aborted, REFUSED);
      await allow();
      if (abortData.recovery?.hint?.includes("mode: 'abort'")) {
        expect((await call(gitCherryPickTool, { mode: 'abort' })).isError).not.toBe(true);
      }
      expect(repo.git(['status', '--porcelain'])).toBe('');
      expect(subject()).toBe('feat: main');
    });

    it('git_worktree and git_clone leave nothing half made', async () => {
      const worktreePath = path.join(scratch, 'wt');
      const args = { mode: 'add', worktreePath, branch: 'w' };
      await refuse('HEAD');
      const headless = await call(gitWorktreeTool, args);
      const data = expectHookRejected(headless, REFUSED);
      expect(errorOf(headless).message).toContain('but branch "w" was created');
      expect(data.recovery?.hint).toContain('commitish: "w"');
      await allow();
      const { branch: _branch, ...withoutBranch } = args;
      expect(
        structured(await call(gitWorktreeTool, { ...withoutBranch, commitish: 'w' })),
      ).toMatchObject({ worktree: { branch: 'w' } });

      await useGlobalHooks('reference-transaction', `[ "$1" = prepared ] || exit 0\n${FAIL}`);
      const destination = path.join(scratch, 'clone');
      const clone = () => runToolContract(gitCloneTool, { url: repo.dir, path: destination });
      expectHookRejected(await clone(), REFUSED);
      vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
      expect(structured(await clone())).toMatchObject({ branch: 'main', workingDirSet: true });
    });

    it('is told from a hook that only prints the line git prints for it', async () => {
      await hook(
        'pre-push',
        `echo "fatal: in 'prepared' phase, update aborted by the reference-transaction hook" >&2\nexit 0`,
      );
      repo.git(['remote', 'add', 'origin', path.join(scratch, 'gone')]);
      const result = await call(gitPushTool, { remote: 'origin' });
      expect(errorOf(result).data?.reason).toBe('repository_not_found');
      await hook(
        'post-checkout',
        `echo "fatal: in 'prepared' phase, update aborted by the reference-transaction hook" >&2\nexit 1`,
      );
      expectHookNotice(
        await call(gitSwitchTool, { target: 'side' }),
        'post-checkout',
        'aborted by the reference-transaction hook',
      );
    });
  });
});
