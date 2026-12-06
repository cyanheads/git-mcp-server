/**
 * @fileoverview Pins the canonical `content[]` layout of the shared renderers in
 * `src/mcp-server/tools/format/`, so every tool that renders the same element
 * renders it the same way.
 * @module tests/tools/format-renderers
 */

import { describe, expect, it } from 'vitest';
import {
  renderCommitLine,
  renderHeadTransition,
  renderSignature,
  renderSigningLines,
  renderTagLine,
} from '@/mcp-server/tools/format/commits.js';
import {
  renderChangeEntry,
  renderFileStatList,
} from '@/mcp-server/tools/format/diff-file-stats.js';
import { safeCodeSpan } from '@/mcp-server/tools/format/markdown-safety.js';
import { renderNextToolSuggestions } from '@/mcp-server/tools/format/next-tool-suggestions.js';
import {
  renderRecoveryCaptureLine,
  renderRecoveryCaptures,
} from '@/mcp-server/tools/format/recovery-captures.js';
import {
  renderBranchHead,
  renderConflicts,
  renderInProgressOperation,
  renderShaRange,
  renderStashEntry,
  renderStatusCounts,
  renderTracking,
} from '@/mcp-server/tools/format/repository-state.js';
import { renderListSection } from '@/mcp-server/tools/format/sections.js';

describe('shared content[] renderers', () => {
  it('labels lists as **Label (N):** and empty named lists as **Label:** none', () => {
    expect(renderListSection('Files', ['- `a`'])).toEqual(['**Files (1):**', '- `a`']);
    expect(renderListSection('Files', [])).toEqual([]);
    expect(renderListSection('Files', [], 'none')).toEqual(['**Files:** none']);
  });

  it('renders recovery captures kind-first with code-spanned paths', () => {
    expect(
      renderRecoveryCaptures([
        { kind: 'tip', ref: 'refs/r/1', hash: 'h1' },
        { kind: 'files', ref: 'refs/r/2', hash: 'h2', paths: ['a b.ts', 'c.ts'] },
      ]),
    ).toEqual([
      '**Recovery captures (2):**',
      '- `tip` `refs/r/1` -> `h1`',
      '- `files` `refs/r/2` -> `h2` (paths: `a b.ts`, `c.ts`)',
    ]);
    expect(
      renderRecoveryCaptureLine({
        kind: 'tip',
        ref: 'refs/r/3',
        hash: 'h3',
        tool: 'git_reset',
        date: '2024-01-02',
        subject: 'wip',
      }),
    ).toBe('- `tip` `refs/r/3` -> `h3` (tool: `git_reset`, 2024-01-02) — wip');
  });

  it('renders next-tool suggestions under **Next steps (N):**', () => {
    expect(
      renderNextToolSuggestions([{ toolName: 'git_add', args: { all: true }, reason: 'stage it' }]),
    ).toEqual(['**Next steps (1):**', '- `git_add` `{"all":true}` — stage it']);
  });

  it('renders conflicts kind-first, dropping an absent kind', () => {
    expect(renderConflicts([{ path: 'a.ts', kind: 'both-modified' }, { path: 'b.ts' }])).toEqual([
      '**Conflicts (2):**',
      '- `both-modified` `a.ts`',
      '- `b.ts`',
    ]);
  });

  it('renders path changes and file stats with one shape', () => {
    expect(renderChangeEntry({ change: 'renamed', path: 'new.ts', from: 'old.ts' })).toBe(
      '- `renamed` `new.ts` (from `old.ts`)',
    );
    expect(
      renderFileStatList([
        {
          path: 'a.bin',
          change: 'added',
          insertions: 0,
          deletions: 0,
          binary: true,
          truncated: true,
        },
      ]),
    ).toEqual(['**Files (1):**', '- `added` `a.bin`: +0/-0 (binary: true, truncated: true)']);
  });

  it('renders a path holding control characters C-quoted, one rendering per path', () => {
    expect(renderChangeEntry({ change: 'added', path: 'x\ny' })).toBe('- `added` `"x\\ny"`');
    expect(renderChangeEntry({ change: 'added', path: 'x y' })).toBe('- `added` `x y`');
    expect(safeCodeSpan('tab\tcr\resc\u001b[0m')).toBe('`"tab\\tcr\\resc\\033[0m"`');
    // A leading quote is quoted too, so no plain value reads as a quoted one.
    expect(safeCodeSpan('"x\\ny"')).toBe('`"\\"x\\\\ny\\""`');
    expect(safeCodeSpan('back\\slash "mid"')).toBe('`back\\slash "mid"`');
  });

  it('renders detached and unborn HEAD with one wording', () => {
    expect(renderBranchHead({ branch: null, head: null })).toBe(
      '**Branch:** (detached HEAD) | **HEAD:** (unborn)',
    );
    expect(renderHeadTransition('', 'abc')).toBe('(unborn) -> `abc`');
    expect(
      renderStatusCounts({
        branch: null,
        isClean: true,
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 2,
      }),
    ).toBe(
      '**Branch:** (detached HEAD) | **Clean:** true | **Staged:** 0 | **Unstaged:** 1 | **Untracked:** 2',
    );
  });

  it('renders upstream tracking and in-progress operations as labeled values', () => {
    expect(renderTracking({ upstream: 'origin/main', ahead: 1, behind: 0 })).toEqual([
      '**Upstream:** `origin/main` | **Ahead:** 1 | **Behind:** 0',
    ]);
    expect(renderTracking({})).toEqual([]);
    expect(renderInProgressOperation({ kind: 'rebase', step: 1, total: 3, onto: 'main' })).toBe(
      '**In-progress operation:** `rebase` (step: 1, total: 3, onto: `main`)',
    );
  });

  it('renders a fetched or pushed ref update range from the SHAs git reported', () => {
    expect(renderShaRange({ from: 'aaa', to: 'bbb' })).toBe(' (`aaa` -> `bbb`)');
    expect(renderShaRange({ to: 'bbb' })).toBe(' (`bbb`)');
    expect(renderShaRange({ from: 'aaa' })).toBe(' (was `aaa`)');
    expect(renderShaRange({})).toBe('');
  });

  it('renders signing state and signatures with bold labels', () => {
    expect(renderSigningLines({ signed: false, signingWarning: 'no key' })).toEqual([
      '**Signed:** false',
      '**Signing warning:** no key',
    ]);
    expect(renderSignature({ status: 'good', format: 'ssh', key: 'SHA256:x' })).toBe(
      '**Signature:** `good` (format: `ssh`, key: `SHA256:x`)',
    );
  });

  it('renders commit, tag, and stash lines with identifiers in code spans', () => {
    expect(
      renderCommitLine({
        shortHash: 'abc',
        hash: 'abcdef',
        subject: 'fix: x',
        author: 'Ada',
        authorEmail: 'ada@example.com',
        date: '2024-01-02',
        refs: ['main'],
      }),
    ).toBe('- `abc` (`abcdef`) fix: x (`main`) — Ada <ada@example.com> (2024-01-02)');
    expect(
      renderTagLine({
        name: 'v1',
        targetType: 'commit',
        target: 't',
        annotated: true,
        date: '2024-01-02',
        subject: 'Release',
      }),
    ).toBe('- `v1` (target: commit `t`, annotated: true, 2024-01-02) — Release');
    expect(renderTagLine({ name: 'v2', date: '2024-01-02' })).toBe('- `v2` (2024-01-02)');
    expect(
      renderStashEntry({ selector: 'stash@{0}', hash: 'h', branch: 'main', message: 'wip' }),
    ).toBe('`stash@{0}` (`h`, branch: `main`) — wip');
  });
});
