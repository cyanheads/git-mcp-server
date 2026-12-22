/**
 * @fileoverview Real-git contract tests for ref names git itself would lengthen
 * or split: a branch and tag sharing a name, a local branch shaped like a
 * remote-tracking one, and names holding a comma. Every name a tool reports must
 * work where a branch or tag name is taken.
 * @module tests/tools/shared-ref-names.test
 */

import path from 'node:path';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitBranchTool } from '@/mcp-server/tools/definitions/git-branch.tool.js';
import { gitChangelogAnalyzeTool } from '@/mcp-server/tools/definitions/git-changelog-analyze.tool.js';
import { gitListRefsTool } from '@/mcp-server/tools/definitions/git-list-refs.tool.js';
import { gitLogTool } from '@/mcp-server/tools/definitions/git-log.tool.js';
import { gitPushTool } from '@/mcp-server/tools/definitions/git-push.tool.js';
import { gitSetWorkingDirTool } from '@/mcp-server/tools/definitions/git-set-working-dir.tool.js';
import { gitShowTool } from '@/mcp-server/tools/definitions/git-show.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitTagTool } from '@/mcp-server/tools/definitions/git-tag.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { readCurrentBranch } from '@/services/git/operations/ref-resolution.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempDir, createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';
import { successOf as structured, textOf } from '../helpers/tool-result.js';

function names(entries: unknown): string[] {
  return (entries as Array<{ name: string }>).map((e) => e.name);
}

const DUP_BRANCH_NOTICE =
  'Names another ref also uses: dup (heads/dup). Inputs that take a branch name accept the listed name; in a revision input, pass the form in parentheses to read the branch.';
const DUP_TAG_NOTICE =
  'Names another ref also uses: dup (tags/dup). Inputs that take a tag name accept the listed name; in a revision input, pass the form in parentheses to read the tag.';

describe('Shared and unusual ref names (real git)', () => {
  let repo: TempGitRepo;
  let tagSha: string;
  let branchSha: string;
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    repo = await createTempGitRepo();
    cleanups.push(repo.cleanup);
    // The tag names the first commit and the branch a later one, so a misread name shows.
    tagSha = repo.git(['rev-parse', 'HEAD']).trim();
    repo.git(['tag', 'dup']);
    repo.git(['switch', '-c', 'dup']);
    branchSha = await repo.commitFile('dup.txt', 'dup\n', 'feat: on the dup branch');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it('lists a shared branch and tag by name, and notes the revision form', async () => {
    const branches = await runToolContract(gitListRefsTool, { path: repo.dir });
    expect(structured(branches)).toMatchObject({
      branches: [{ name: 'dup', current: true, head: branchSha }, { name: 'main' }],
      notice: DUP_BRANCH_NOTICE,
    });
    expect(textOf(branches)).toContain('- `dup` (current: true');
    expect(textOf(branches)).toContain('heads/dup');

    const tags = await runToolContract(gitListRefsTool, { path: repo.dir, kind: 'tags' });
    expect(structured(tags)).toMatchObject({
      tags: [{ name: 'dup', target: tagSha }],
      notice: DUP_TAG_NOTICE,
    });

    const filtered = await runToolContract(gitListRefsTool, { path: repo.dir, pattern: 'dup' });
    expect(names(structured(filtered).branches)).toEqual(['dup']);

    for (const [ref, sha] of [
      ['heads/dup', branchSha],
      ['tags/dup', tagSha],
    ]) {
      const log = await runToolContract(gitLogTool, { path: repo.dir, revision: ref, limit: 1 });
      expect(structured(log)).toMatchObject({ commits: [{ hash: sha }] });
    }
  });

  it('joins the shared-name note to the page notice, for the names on that page only', async () => {
    const page1 = await runToolContract(gitListRefsTool, { path: repo.dir, limit: 1 });
    expect(structured(page1).notice).toBe(
      `Showing 1 of 2 branches, by name; pass nextCursor to read the next page. ${DUP_BRANCH_NOTICE}`,
    );

    const page2 = await runToolContract(gitListRefsTool, {
      path: repo.dir,
      limit: 1,
      cursor: structured(page1).nextCursor as string,
    });
    expect(names(structured(page2).branches)).toEqual(['main']);
    expect(structured(page2).notice).toBeUndefined();
  });

  it('takes the revision form from git when heads/<name> is itself taken', async () => {
    repo.git(['tag', 'heads/dup', 'main']);
    const res = structured(await runToolContract(gitListRefsTool, { path: repo.dir }));
    expect(names(res.branches)).toEqual(['dup', 'main']);
    const revision = /dup \(([^)]+)\)/.exec(res.notice as string)?.[1] ?? '';
    expect(revision).not.toBe('heads/dup');
    const log = await runToolContract(gitLogTool, { path: repo.dir, revision, limit: 1 });
    expect(structured(log)).toMatchObject({ commits: [{ hash: branchSha }] });
  });

  it('names a local branch shaped like a remote-tracking one, and leaves the remote name lengthened', async () => {
    repo.git(['update-ref', 'refs/remotes/origin/main', tagSha]);
    repo.git(['update-ref', 'refs/heads/origin/main', branchSha]);
    repo.git(['update-ref', 'refs/remotes/origin/solo', tagSha]);
    const res = structured(
      await runToolContract(gitListRefsTool, { path: repo.dir, scope: 'all' }),
    );
    expect(res.branches).toMatchObject([
      { name: 'dup' },
      { name: 'main' },
      { name: 'origin/main', head: branchSha },
      { name: 'remotes/origin/main', head: tagSha, remote: 'origin' },
      { name: 'origin/solo', remote: 'origin' },
    ]);
  });

  it('names the remote that fetches a remote-tracking branch, not the first part of its name', async () => {
    repo.git(['remote', 'add', 'team/origin', repo.dir]);
    repo.git(['remote', 'add', 'mirror', repo.dir]);
    repo.git(['config', 'remote.mirror.fetch', '+refs/heads/*:refs/remotes/copies/*']);
    repo.git(['config', '--add', 'remote.mirror.fetch', '^refs/heads/dup']);
    repo.git(['remote', 'add', 'pinned', repo.dir]);
    repo.git(['config', 'remote.pinned.fetch', '+refs/heads/main:refs/remotes/pinned/main']);
    repo.git(['fetch', '--all']);
    // Left behind by a remote that is no longer configured, and by a refspec since narrowed.
    repo.git(['update-ref', 'refs/remotes/former/feat/x', tagSha]);
    repo.git(['update-ref', 'refs/remotes/pinned/feat/y', tagSha]);

    const result = await runToolContract(gitListRefsTool, { path: repo.dir, scope: 'remote' });
    const { branches } = structured(result) as {
      branches: Array<{ name: string; remote?: string }>;
    };
    expect(branches.map(({ name, remote }) => [name, remote])).toEqual([
      ['copies/main', 'mirror'],
      ['former/feat/x', 'former'],
      ['pinned/feat/y', 'pinned'],
      ['pinned/main', 'pinned'],
      ['team/origin/dup', 'team/origin'],
      ['team/origin/main', 'team/origin'],
    ]);
    expect(textOf(result)).toContain('remote: `team/origin`');
    expect(textOf(result)).toContain('remote: `mirror`');
  });

  it('pushes the current branch with no arguments, to its configured upstream remote', async () => {
    const bare = await createTempGitRepo({ bare: true });
    cleanups.push(bare.cleanup);
    repo.git(['remote', 'add', 'hub', bare.dir]);
    repo.git(['config', 'branch.dup.remote', 'hub']);

    const push = structured(await runToolContract(gitPushTool, { path: repo.dir }));
    expect(push).toMatchObject({
      remote: 'hub',
      updates: [{ localRef: 'refs/heads/dup', remoteRef: 'refs/heads/dup', result: 'new' }],
    });
    expect(bare.git(['for-each-ref', '--format=%(refname) %(objectname)']).trim()).toBe(
      `refs/heads/dup ${branchSha}`,
    );
  });

  it('accepts the listed name in git_switch, git_branch, and git_tag', async () => {
    const checkedOut = await runToolContract(gitBranchTool, {
      path: repo.dir,
      mode: 'delete',
      name: 'dup',
      force: true,
    });
    expect(checkedOut.structuredContent).toMatchObject({
      error: { data: { reason: 'branch_checked_out' } },
    });

    structured(await runToolContract(gitSwitchTool, { path: repo.dir, target: 'main' }));
    expect(
      structured(await runToolContract(gitSwitchTool, { path: repo.dir, target: 'dup' })),
    ).toMatchObject({ branch: 'dup', head: branchSha });

    // Renaming the current branch by default, onto a name a tag also uses.
    repo.git(['tag', 'dup2']);
    expect(
      structured(
        await runToolContract(gitBranchTool, { path: repo.dir, mode: 'rename', newName: 'dup2' }),
      ),
    ).toMatchObject({ branch: { name: 'dup2', head: branchSha }, renamedFrom: 'dup' });

    structured(await runToolContract(gitTagTool, { path: repo.dir, mode: 'delete', name: 'dup' }));
    expect(repo.git(['tag', '--list']).trim()).toBe('dup2');
  });

  it('creates a branch from the current one without startPoint, tracking as git does', async () => {
    repo.git(['config', 'branch.autoSetupMerge', 'always']);
    expect(
      structured(
        await runToolContract(gitBranchTool, { path: repo.dir, mode: 'create', name: 'next' }),
      ),
    ).toMatchObject({ branch: { name: 'next', head: branchSha } });
    expect(repo.git(['config', 'branch.next.merge']).trim()).toBe('refs/heads/dup');

    repo.git(['switch', '--detach', tagSha]);
    expect(
      structured(
        await runToolContract(gitBranchTool, { path: repo.dir, mode: 'create', name: 'loose' }),
      ),
    ).toMatchObject({ branch: { name: 'loose', head: tagSha } });
  });

  it('reports the plain name in the changelog, snapshot, and new-worktree results', async () => {
    const changelog = structured(
      await runToolContract(gitChangelogAnalyzeTool, { path: repo.dir, reviewTypes: ['gaps'] }),
    );
    expect(changelog).toMatchObject({ branch: 'dup', tags: [{ name: 'dup' }] });

    const snapshot = structured(await runToolContract(gitSetWorkingDirTool, { path: repo.dir }));
    expect(snapshot).toMatchObject({
      snapshot: { branch: 'dup', recentTags: [{ name: 'dup' }] },
    });

    const parent = await createTempDir('git-mcp-shared-');
    cleanups.push(parent.cleanup);
    repo.git(['tag', 'wt']);
    const added = structured(
      await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: path.join(parent.dir, 'linked'),
        branch: 'wt',
      }),
    );
    expect(added).toMatchObject({ worktree: { branch: 'wt' } });
  });

  it('readCurrentBranch reads the full symbolic ref: unborn, detached, and outside refs/heads', async () => {
    const ctx = createMockContext();
    expect(await readCurrentBranch(repo.dir, ctx)).toBe('dup');
    repo.git(['symbolic-ref', 'HEAD', 'refs/heads/fresh']);
    repo.git(['tag', 'fresh', branchSha]);
    expect(await readCurrentBranch(repo.dir, ctx)).toBe('fresh');
    repo.git(['symbolic-ref', 'HEAD', 'refs/other/x']);
    expect(await readCurrentBranch(repo.dir, ctx)).toBe('refs/other/x');
    repo.git(['switch', '--detach', branchSha]);
    expect(await readCurrentBranch(repo.dir, ctx)).toBeNull();
  });

  it('keeps a ref name holding a comma whole in commit decorations', async () => {
    repo.git(['tag', 'v1,rc']);
    repo.git(['branch', 'a,b', 'HEAD']);

    const log = await runToolContract(gitLogTool, { path: repo.dir, limit: 1 });
    const [commit] = structured(log).commits as Array<{ refs: string[] }>;
    expect([...(commit?.refs ?? [])].sort()).toEqual(['HEAD -> dup', 'a,b', 'tag: v1,rc']);
    expect(textOf(log)).toContain('`tag: v1,rc`');

    const show = structured(await runToolContract(gitShowTool, { path: repo.dir, ref: 'HEAD' }));
    expect(JSON.stringify(show)).toContain('"tag: v1,rc"');

    const changelog = structured(
      await runToolContract(gitChangelogAnalyzeTool, { path: repo.dir, reviewTypes: ['gaps'] }),
    );
    expect((changelog.commits as Array<{ refs: string[] }>)[0]?.refs).toContain('tag: v1,rc');
  });
});
