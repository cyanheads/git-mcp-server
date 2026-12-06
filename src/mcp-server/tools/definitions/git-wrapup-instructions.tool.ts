/**
 * @fileoverview `git_wrapup_instructions` tool — returns the project-aware
 * wrap-up protocol merged with live repository diagnostics and pre-filled next
 * steps. Disabled in `GIT_READ_ONLY` deployments.
 * @module mcp-server/tools/definitions/git-wrapup-instructions
 */

import { disabledTool, nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig, isReadOnlyMode } from '@/config/server-config.js';
import { getGitRunner } from '@/services/git/git-runner.js';
import type { NextToolSuggestion } from '@/services/git/operations/next-tool-suggestions.js';
import { gatherRepoSnapshot } from '@/services/git/operations/repo-snapshot.js';
import { tryResolveRepository } from '@/services/git/working-directory.js';
import { renderCommitLine, renderTagLine } from '../format/commits.js';
import { inlineSafe } from '../format/markdown-safety.js';
import { renderNextToolSuggestions } from '../format/next-tool-suggestions.js';
import {
  renderBranchName,
  renderTracking,
  renderWorkingTreeCounts,
} from '../format/repository-state.js';
import { renderListSection, spaced } from '../format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import { optionalNonBlank, safePathSchema } from '../schemas/input-schemas.js';

/** Builds the default goals-strict, mechanism-generic wrap-up protocol updated for 3.0.0 tools. */
function buildDefaultWrapupProtocol(createTag: boolean): string {
  const tagCriterion = createTag
    ? "\n- [ ] Annotated tag created with `git_tag` (`mode: 'create'`) at the project's convention (typically `v<version>`) with a concise message summarizing the real changes — no filler. Flag if a tag already exists at this commit."
    : '';

  return `# Git Wrap-up

**Outcome**: a new release — version bumped, changes documented and verified, committed atomically${createTag ? ', and tagged' : ''}.

**Philosophy**: strict on goals, generic on mechanism. The acceptance checkboxes are fixed; everything beneath them is guidance that defers to project convention.

## Orient

Before touching git, read the project. Check the root agent-instruction file (\`AGENTS.md\`, \`CLAUDE.md\`, or equivalent) for wrap-up expectations, version locations, and any bespoke checklist. Identify:

- how changes are recorded (flat changelog, directory-based, release-notes tooling, or none)
- where versions are declared (manifest, server descriptor, \`VERSION\` file, tag-driven, or embedded in docs)
- what verification looks like (the project's check-suite, which may be a single combined command or several run in sequence)
- what mirrors version or structure (badges, generated docs, agent-instruction files, templated files)

If the project documents its own wrap-up procedure, follow it — the checklist below is the baseline, not an override.

## Acceptance criteria

A wrap-up is complete when every checkbox is satisfied. Every wrap-up is a release: minimum patch bump unless the change warrants minor or major.

- [ ] Full diff reviewed end-to-end with \`git_diff\` (\`includeUntracked: true\`) and \`git_diff\` (\`staged: true\`) before commits are planned
- [ ] Version bumped per semver (default patch; minor/major when warranted) across every place the project declares it — manifest, server descriptor, badges, agent-instruction files, templated mirrors
- [ ] Changelog updated under the new version in the project's existing format, or created conventionally if none exists (use \`git_changelog_analyze\` if auditing history)
- [ ] Documentation that references changed behaviour is current
- [ ] Verification suite passes against the tree being committed
- [ ] Commits are atomic and in Conventional Commits form using \`git_commit\` (\`filesToStage\` per logical group, or \`git_add\` with \`patch\` to split a file) and confirmed clean with \`git_status\`${tagCriterion}

**Commonly relevant files** (check these if present; exact names vary by project):

- **Documentation**: \`README.md\`, generated structure docs like \`docs/tree.md\`, and any usage or reference docs affected by the change.
- **Agent-instruction files**: \`AGENTS.md\`, \`CLAUDE.md\`, or equivalents — if the code changes alter anything these files describe (architecture, available tools, conventions, file layout), update them to match. If they are symlinked or mirrored, edit the source; the link or mirror reflects automatically.
- **Version sources**: manifests (\`package.json\`, \`pyproject.toml\`, \`Cargo.toml\`), server descriptors (\`server.json\`), \`VERSION\` files — bump in lockstep.

**Style defaults** (overridable by project convention):

- Cross-reference issues and PRs with full URLs — \`[#42](https://github.com/owner/repo/pull/42)\` or \`owner/repo#42\`. Bare \`#42\` breaks outside the GitHub web UI.
- Commit and changelog entries lead with specifics — name the tool, service, or module affected in the first few words.

## Constraints

- Do not push to the remote unless explicitly instructed.
- Do not bypass verification failures to land a green commit.
- Do not rewrite published history.
`;
}

const DiagnosticsCommitSchema = z
  .object({
    hash: z.string().describe('Full commit SHA.'),
    shortHash: z.string().describe('Abbreviated commit SHA.'),
    subject: z.string().describe('First line of the commit message.'),
    author: z.string().describe('Author name.'),
    date: z.string().describe('ISO 8601 author timestamp.'),
  })
  .describe('Recent commit entry in wrap-up diagnostics.');

const DiagnosticsTagSchema = z
  .object({
    name: z.string().describe('Tag name.'),
    date: z.string().optional().describe('ISO 8601 creator timestamp when available.'),
    subject: z.string().optional().describe('Tag annotation or target commit subject.'),
  })
  .describe('Recent tag entry in wrap-up diagnostics.');

const WrapupDiagnosticsSchema = z
  .object({
    branch: z
      .string()
      .nullable()
      .optional()
      .describe('Current branch name, or null when detached.'),
    isClean: z
      .boolean()
      .optional()
      .describe('True when the working tree and index have no changes.'),
    stagedCount: z.number().int().min(0).optional().describe('Number of staged changes.'),
    unstagedCount: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Number of unstaged tracked changes.'),
    untrackedCount: z.number().int().min(0).optional().describe('Number of untracked files.'),
    ahead: z.number().int().min(0).optional().describe('Commits ahead of upstream.'),
    behind: z.number().int().min(0).optional().describe('Commits behind upstream.'),
    headTagged: z.boolean().describe('True when at least one tag already points at HEAD.'),
    recentCommits: z.array(DiagnosticsCommitSchema).describe('Up to 5 recent commits.'),
    recentTags: z.array(DiagnosticsTagSchema).describe('Up to 3 recent tags by creator date.'),
  })
  .describe(
    'Live repository diagnostics gathered to orient the wrap-up workflow. When the status read fails, branch, the counts, and tracking are omitted and snapshotWarnings names the failure.',
  );

/** Builds the `git_wrapup_instructions` tool definition, wrapped in `disabledTool()` when read-only. */
export function createGitWrapupInstructionsTool(readOnly = isReadOnlyMode()) {
  const def = tool('git_wrapup_instructions', {
    title: 'Git Wrap-up Instructions',
    description:
      'Return the configured wrap-up acceptance-criteria protocol (or the built-in protocol when no custom protocol file is set) merged with live repository diagnostics and pre-filled next steps. Succeeds even when no repository resolves, omitting diagnostics with a notice.',
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    auth: ['tool:git:read'],
    input: z.object({
      path: optionalNonBlank(safePathSchema).describe(
        'Optional repository path to gather wrap-up diagnostics from.',
      ),
      createTag: z
        .boolean()
        .default(true)
        .describe(
          'When false, omits the annotated release tag criterion from the default protocol.',
        ),
    }),
    output: z.object({
      guidance: z
        .string()
        .describe('Markdown wrap-up protocol and acceptance criteria to satisfy before shipping.'),
      diagnostics: WrapupDiagnosticsSchema.optional().describe(
        'Live repository diagnostics; omitted when no repository resolved.',
      ),
      nextToolSuggestions: nextToolSuggestionsSchema,
    }),
    enrichment: {
      resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
      notice: z
        .string()
        .optional()
        .describe('Guidance notice when repository resolution was skipped.'),
      snapshotWarnings: z
        .array(z.string().describe('Non-fatal warning from a diagnostics sub-query.'))
        .optional()
        .describe('Warnings raised while gathering partial repository diagnostics.'),
    },
    enrichmentTrailer: {
      resolvedRepo: resolvedRepoEnrichmentTrailer,
      notice: safeNoticeEnrichmentTrailer,
      snapshotWarnings: {
        render(warnings: string[]) {
          return warnings.map((w) => `**Snapshot warning:** ${inlineSafe(w)}`).join('\n');
        },
      },
    },
    errors: [
      {
        reason: 'ambiguous_working_directory',
        code: JsonRpcErrorCode.ValidationError,
        when: 'No path or session repository is set and more than one client root is a git repository.',
        recovery:
          'Pass path naming one of the repositories in data.roots, or call git_set_working_dir with it.',
        thrownBy: 'service',
      },
      {
        reason: 'outside_base_dir',
        code: JsonRpcErrorCode.Forbidden,
        when: 'The resolved repository lies outside GIT_BASE_DIR.',
        recovery:
          'Use a path inside GIT_BASE_DIR (data.baseDir); call git_set_working_dir with a repository under it.',
        thrownBy: 'service',
      },
      {
        reason: 'embedded_repository',
        code: JsonRpcErrorCode.Forbidden,
        when: 'The path resolves to a bare repository or git directory inside the working tree of another repository, whose config could name programs for git to run.',
        recovery:
          'Use the containing repository in data.containingRepository instead, or move the embedded repository outside every working tree.',
        thrownBy: 'service',
      },
    ],

    async handler(input, ctx) {
      const serverConfig = getServerConfig();
      const guidance =
        serverConfig.wrapupInstructionsContent ?? buildDefaultWrapupProtocol(input.createTag);

      const repo = await tryResolveRepository(ctx, input.path);
      if (repo === null) {
        ctx.enrich.notice(
          input.path !== undefined
            ? 'The path argument did not resolve to a git repository; diagnostics omitted. Pass the path of an existing repository to include them.'
            : 'No git repository resolved for this call; diagnostics omitted. Pass path or call git_set_working_dir to include repository diagnostics.',
        );
        return {
          guidance,
          nextToolSuggestions: [],
        };
      }

      ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

      const { snapshot, warnings } = await gatherRepoSnapshot(repo, ctx);
      const { branch, isClean, stagedCount, unstagedCount, untrackedCount, ahead, behind } =
        snapshot;

      // An unborn HEAD (head === null) has no tag pointing at it, and `--points-at=HEAD` exits 129 there.
      let headTagged = false;
      if (snapshot.head !== null) {
        const headTagRes = await getGitRunner().exec(
          [
            'for-each-ref',
            '--points-at=HEAD',
            '--count=1',
            '--format=%(refname:short)',
            '--end-of-options',
            'refs/tags',
          ],
          { cwd: repo.root, allowNonZeroExit: [128] },
          ctx,
        );
        headTagged = headTagRes.exitCode === 0 && headTagRes.stdout.trim().length > 0;
      }

      if (warnings.length > 0) {
        ctx.enrich({ snapshotWarnings: warnings });
      }

      const pathArg = input.path !== undefined ? { path: input.path } : {};
      const nextToolSuggestions: NextToolSuggestion[] = [];

      // Counts are absent when the status read failed; nothing is suggested from them then.
      if ((unstagedCount ?? 0) > 0) {
        nextToolSuggestions.push({
          toolName: 'git_diff',
          reason: 'Review unstaged working-tree changes before planning commits.',
          args: { ...pathArg },
        });
      }
      if ((stagedCount ?? 0) > 0) {
        nextToolSuggestions.push({
          toolName: 'git_diff',
          reason: 'Review staged index changes before committing.',
          args: { ...pathArg, staged: true },
        });
      }
      if ((untrackedCount ?? 0) > 0 && unstagedCount === 0) {
        nextToolSuggestions.push({
          toolName: 'git_diff',
          reason: 'Review untracked files before planning commits.',
          args: { ...pathArg, includeUntracked: true },
        });
      }
      if (isClean && snapshot.upstream !== undefined && ahead !== undefined && ahead > 0) {
        nextToolSuggestions.push({
          toolName: 'git_log',
          reason: `Review the ${ahead} local commit(s) ahead of ${snapshot.upstream}.`,
          args: { ...pathArg, revision: `${snapshot.upstream}..HEAD` },
        });
      }

      return {
        guidance,
        diagnostics: {
          ...(branch !== undefined ? { branch } : {}),
          ...(isClean !== undefined ? { isClean } : {}),
          ...(stagedCount !== undefined ? { stagedCount } : {}),
          ...(unstagedCount !== undefined ? { unstagedCount } : {}),
          ...(untrackedCount !== undefined ? { untrackedCount } : {}),
          ...(ahead !== undefined ? { ahead } : {}),
          ...(behind !== undefined ? { behind } : {}),
          headTagged,
          recentCommits: snapshot.recentCommits,
          recentTags: snapshot.recentTags,
        },
        nextToolSuggestions,
      };
    },

    format(result) {
      const lines: string[] = [result.guidance];

      if (result.diagnostics !== undefined) {
        const d = result.diagnostics;
        const { branch, isClean } = d;
        const headLine = `**HEAD tagged:** ${d.headTagged}`;
        lines.push(
          '',
          '---',
          '## Repository Diagnostics',
          branch !== undefined ? `**Branch:** ${renderBranchName(branch)} | ${headLine}` : headLine,
          ...(isClean !== undefined ? [renderWorkingTreeCounts({ ...d, isClean })] : []),
          ...renderTracking(d),
          ...spaced(renderListSection('Recent commits', d.recentCommits.map(renderCommitLine))),
          ...spaced(renderListSection('Recent tags', d.recentTags.map(renderTagLine))),
        );
      }

      lines.push(...spaced(renderNextToolSuggestions(result.nextToolSuggestions)));

      return [{ type: 'text', text: lines.join('\n') }];
    },
  });

  return readOnly
    ? disabledTool(def, {
        reason: 'GIT_READ_ONLY is set.',
        hint: 'Unset GIT_READ_ONLY or set GIT_READ_ONLY=false to enable wrap-up instructions.',
      })
    : def;
}

export const gitWrapupInstructionsTool = createGitWrapupInstructionsTool();
