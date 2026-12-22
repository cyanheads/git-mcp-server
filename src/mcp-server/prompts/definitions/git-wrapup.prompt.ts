/**
 * @fileoverview `git_wrapup` prompt — drives a full session wrap-up using the
 * 3.0.0 tool surface (`git_wrapup_instructions`, `git_diff`, `git_add`,
 * `git_commit`, `git_status`, and `git_tag`).
 * @module mcp-server/prompts/definitions/git-wrapup
 */

import { completable, prompt, z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { safeCodeSpan } from '../../tools/format/markdown-safety.js';

const CREATE_TAG_OPTIONS = ['true', 'false'] as const;

const CreateTagSchema = z.stringbool();

/**
 * Reads the hand-typed `createTag` argument, defaulting to true when blank.
 * Parsed here, not in `args`, so the advertised argument stays a plain string.
 *
 * @throws {McpError} `ValidationError` when the value reads as neither true nor false.
 */
function parseCreateTag(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return true;
  const parsed = CreateTagSchema.safeParse(trimmed);
  if (parsed.success) return parsed.data;
  throw validationError(
    `createTag ${JSON.stringify(value)} is not a yes-or-no value: pass "true" to include the release tag step or "false" to leave it out.`,
  );
}

export const gitWrapupPrompt = prompt('git_wrapup', {
  title: 'Git Wrap-up',
  description:
    'Drive a complete git wrap-up: load the project-aware acceptance-criteria protocol from git_wrapup_instructions, review the diff, satisfy each criterion per project convention, commit atomically, and optionally tag the release.',
  args: z.object({
    changelogPath: z
      .string()
      .optional()
      .describe(
        'Path to the changelog file when the project uses a flat file (defaults to CHANGELOG.md). The protocol itself defers to project convention.',
      ),
    createTag: completable(
      z
        .string()
        .describe(
          "Whether to include the annotated release tag step ('true' or 'false'). Defaults to 'true'; pass 'false' when tagging is deferred to a separate release step.",
        ),
      (partial) => CREATE_TAG_OPTIONS.filter((opt) => opt.startsWith(partial)),
    ).optional(),
  }),

  generate(args) {
    const changelogPath = args.changelogPath?.trim() || 'CHANGELOG.md';
    const includeTag = parseCreateTag(args.createTag);

    const wrapupCall = includeTag
      ? '`git_wrapup_instructions`'
      : '`git_wrapup_instructions` with `createTag: false`';

    const tagStep = includeTag
      ? "\n\n7. **Tag the Release**: Create an annotated tag with `git_tag` (`mode: 'create'`) following the project's version convention (typically `v<version>`) and a concise annotation summarizing the real changes — no filler."
      : '';

    return [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `You are running a complete git wrap-up for the current session.

## Session Flow

1. **Load Protocol**: Call ${wrapupCall}. It returns the acceptance-criteria checklist that must be satisfied before the wrap-up is complete, along with live repository diagnostics and pre-filled next tool suggestions.

2. **Confirm Repository**: If no repository resolved in step 1, call \`git_set_working_dir\` with the repository's absolute path (or pass \`path\` on every subsequent call).

3. **Review Changes End-to-End**: Run \`git_diff\` with \`includeUntracked: true\` and \`git_diff\` with \`staged: true\` to understand every modification before grouping commits.

4. **Satisfy Acceptance Criteria**: Work through each checkbox from step 1. Follow the project's own conventions for version declarations, changelog format (default flat path: ${safeCodeSpan(changelogPath)}, and \`git_changelog_analyze\` if auditing history), affected docs, and verification suite. If \`AGENTS.md\` or \`CLAUDE.md\` documents a project-specific wrap-up flow, follow it.

5. **Commit Atomically**: Create logical, self-contained Conventional Commits with \`git_commit\` (using \`filesToStage\` per group, or \`git_add\` with \`patch\` to stage selected hunks when splitting a file). Do not mix unrelated concerns in one commit.

6. **Verify Clean**: Run \`git_status\` to confirm the working tree is clean and every intended change is committed.${tagStep}

## Constraints

- **Do not push** to any remote unless explicitly instructed.
- **Do not bypass** verification failures to land a green commit.
- **Stop on conflicts** or unexpected errors and surface the blocker.

Begin by calling ${wrapupCall}.`,
        },
      },
    ];
  },
});
