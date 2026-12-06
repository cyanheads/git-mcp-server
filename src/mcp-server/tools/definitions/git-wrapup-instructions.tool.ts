/**
 * @fileoverview `git_wrapup_instructions` tool — returns the project-aware
 * wrap-up protocol merged with live repository diagnostics and pre-filled next
 * steps. Disabled in `GIT_READ_ONLY` deployments.
 * @module mcp-server/tools/definitions/git-wrapup-instructions
 */

import { disabledTool, nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { getServerConfig, isReadOnlyMode } from '@/config/server-config.js';
import { getGitRunner } from '@/services/git/git-runner.js';
import {
  gatherRepoSnapshot,
  type NextToolSuggestion,
} from '@/services/git/operations/shared-ops.js';
import { tryResolveRepository } from '@/services/git/working-directory.js';
import {
  inlineSafe,
  optionalNonBlank,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
} from '../schemas/common.js';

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
    branch: z.string().nullable().describe('Current branch name, or null when detached.'),
    isClean: z.boolean().describe('True when the working tree and index have no changes.'),
    stagedCount: z.number().int().min(0).describe('Number of staged changes.'),
    unstagedCount: z.number().int().min(0).describe('Number of unstaged tracked changes.'),
    untrackedCount: z.number().int().min(0).describe('Number of untracked files.'),
    ahead: z.number().int().min(0).optional().describe('Commits ahead of upstream.'),
    behind: z.number().int().min(0).optional().describe('Commits behind upstream.'),
    headTagged: z.boolean().describe('True when at least one tag already points at HEAD.'),
    recentCommits: z.array(DiagnosticsCommitSchema).describe('Up to 5 recent commits.'),
    recentTags: z.array(DiagnosticsTagSchema).describe('Up to 3 recent tags by creator date.'),
  })
  .describe('Live repository diagnostics gathered to orient the wrap-up workflow.');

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
        render(warnings) {
          if (!warnings || warnings.length === 0) return '';
          return warnings.map((w) => `Snapshot warning: ${inlineSafe(w)}`).join('\n');
        },
      },
    },

    async handler(input, ctx) {
      const serverConfig = getServerConfig();
      const guidance =
        serverConfig.wrapupInstructionsContent ?? buildDefaultWrapupProtocol(input.createTag);

      const repo = await tryResolveRepository(ctx, input.path);
      if (repo === null) {
        ctx.enrich.notice(
          'No git repository resolved for this call; diagnostics omitted. Pass path or call git_set_working_dir to include repository diagnostics.',
        );
        return {
          guidance,
          nextToolSuggestions: [],
        };
      }

      ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

      const runner = getGitRunner();
      const [snapshotRes, headTagRes] = await Promise.all([
        gatherRepoSnapshot(repo, ctx),
        runner.exec(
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
        ),
      ]);

      const { snapshot, warnings } = snapshotRes;
      const headTagged = headTagRes.exitCode === 0 && headTagRes.stdout.trim().length > 0;

      if (warnings.length > 0) {
        ctx.enrich({ snapshotWarnings: warnings });
      }

      const pathArg = input.path !== undefined ? { path: input.path } : {};
      const nextToolSuggestions: NextToolSuggestion[] = [];

      if (snapshot.unstagedCount > 0) {
        nextToolSuggestions.push({
          toolName: 'git_diff',
          reason: 'Review unstaged working-tree changes before planning commits.',
          args: { ...pathArg },
        });
      }
      if (snapshot.stagedCount > 0) {
        nextToolSuggestions.push({
          toolName: 'git_diff',
          reason: 'Review staged index changes before committing.',
          args: { ...pathArg, staged: true },
        });
      }
      if (snapshot.untrackedCount > 0 && snapshot.unstagedCount === 0) {
        nextToolSuggestions.push({
          toolName: 'git_diff',
          reason: 'Review untracked files before planning commits.',
          args: { ...pathArg, includeUntracked: true },
        });
      }
      if (
        snapshot.isClean &&
        snapshot.upstream !== undefined &&
        snapshot.ahead !== undefined &&
        snapshot.ahead > 0
      ) {
        nextToolSuggestions.push({
          toolName: 'git_log',
          reason: `Review the ${snapshot.ahead} local commit(s) ahead of ${snapshot.upstream}.`,
          args: { ...pathArg, revision: `${snapshot.upstream}..HEAD` },
        });
      }

      return {
        guidance,
        diagnostics: {
          branch: snapshot.branch,
          isClean: snapshot.isClean,
          stagedCount: snapshot.stagedCount,
          unstagedCount: snapshot.unstagedCount,
          untrackedCount: snapshot.untrackedCount,
          ...(snapshot.ahead !== undefined ? { ahead: snapshot.ahead } : {}),
          ...(snapshot.behind !== undefined ? { behind: snapshot.behind } : {}),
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
        const branchLabel = d.branch !== null ? inlineSafe(d.branch) : '(detached HEAD)';
        lines.push('');
        lines.push('---');
        lines.push('## Repository Diagnostics');
        lines.push(
          `**Branch:** ${branchLabel} | **Clean:** ${d.isClean} | **HEAD tagged:** ${d.headTagged}`,
        );
        lines.push(
          `**Staged:** ${d.stagedCount} | **Unstaged:** ${d.unstagedCount} | **Untracked:** ${d.untrackedCount}`,
        );
        if (d.ahead !== undefined || d.behind !== undefined) {
          const parts: string[] = [];
          if (d.ahead !== undefined) parts.push(`ahead ${d.ahead}`);
          if (d.behind !== undefined) parts.push(`behind ${d.behind}`);
          lines.push(`**Divergence:** ${parts.join(', ')}`);
        }

        if (d.recentCommits.length > 0) {
          lines.push('');
          lines.push('### Recent commits');
          for (const c of d.recentCommits) {
            lines.push(
              `- ${safeCodeSpan(c.shortHash)} (${safeCodeSpan(c.hash)}) ${inlineSafe(c.subject)} — ${inlineSafe(c.author)} (${inlineSafe(c.date)})`,
            );
          }
        }

        if (d.recentTags.length > 0) {
          lines.push('');
          lines.push('### Recent tags');
          for (const t of d.recentTags) {
            const meta: string[] = [];
            if (t.date !== undefined) meta.push(inlineSafe(t.date));
            if (t.subject !== undefined) meta.push(inlineSafe(t.subject));
            lines.push(
              `- ${safeCodeSpan(t.name)}${meta.length > 0 ? ` — ${meta.join(' — ')}` : ''}`,
            );
          }
        }
      }

      if (result.nextToolSuggestions.length > 0) {
        lines.push('');
        lines.push('### Next tool suggestions');
        for (const s of result.nextToolSuggestions) {
          lines.push(
            `- ${safeCodeSpan(s.toolName)} ${safeCodeSpan(JSON.stringify(s.args))} — ${inlineSafe(s.reason)}`,
          );
        }
      }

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
