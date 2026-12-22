# git-mcp-server - Directory Structure

Generated on: 2026-12-22 17:22:21

```text
git-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 2.0.x/
│   ├── 2.1.x/
│   ├── 2.10.x/
│   ├── 2.11.x/
│   ├── 2.12.x/
│   ├── 2.13.x/
│   ├── 2.14.x/
│   ├── 2.15.x/
│   ├── 2.2.x/
│   ├── 2.3.x/
│   ├── 2.4.x/
│   ├── 2.5.x/
│   ├── 2.6.x/
│   ├── 2.7.x/
│   ├── 2.8.x/
│   ├── 2.9.x/
│   ├── 3.0.x/
│   └── template.md
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── prune-musl-packages.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── git-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   ├── instructions.ts
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       ├── git-wrapup.prompt.ts
│   │   │       └── index.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── index.ts
│   │   │       └── working-directory.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── git-add.tool.ts
│   │       │   ├── git-blame.tool.ts
│   │       │   ├── git-branch.tool.ts
│   │       │   ├── git-changelog-analyze.tool.ts
│   │       │   ├── git-cherry-pick.tool.ts
│   │       │   ├── git-clean.tool.ts
│   │       │   ├── git-clone.tool.ts
│   │       │   ├── git-commit.tool.ts
│   │       │   ├── git-diff.tool.ts
│   │       │   ├── git-fetch.tool.ts
│   │       │   ├── git-init.tool.ts
│   │       │   ├── git-list-refs.tool.ts
│   │       │   ├── git-log.tool.ts
│   │       │   ├── git-merge.tool.ts
│   │       │   ├── git-pull.tool.ts
│   │       │   ├── git-push.tool.ts
│   │       │   ├── git-rebase.tool.ts
│   │       │   ├── git-reflog.tool.ts
│   │       │   ├── git-remote.tool.ts
│   │       │   ├── git-reset.tool.ts
│   │       │   ├── git-restore.tool.ts
│   │       │   ├── git-revert.tool.ts
│   │       │   ├── git-set-working-dir.tool.ts
│   │       │   ├── git-show.tool.ts
│   │       │   ├── git-stash.tool.ts
│   │       │   ├── git-status.tool.ts
│   │       │   ├── git-switch.tool.ts
│   │       │   ├── git-tag.tool.ts
│   │       │   ├── git-worktree.tool.ts
│   │       │   ├── git-wrapup-instructions.tool.ts
│   │       │   └── index.ts
│   │       ├── format/
│   │       │   ├── commits.ts
│   │       │   ├── diff-file-stats.ts
│   │       │   ├── markdown-safety.ts
│   │       │   ├── next-tool-suggestions.ts
│   │       │   ├── recovery-captures.ts
│   │       │   ├── repository-state.ts
│   │       │   └── sections.ts
│   │       └── schemas/
│   │           ├── capped-inputs.ts
│   │           ├── enrichment.ts
│   │           ├── git-url-schema.ts
│   │           ├── input-schemas.ts
│   │           └── output-schemas.ts
│   ├── services/
│   │   └── git/
│   │       ├── operations/
│   │       │   ├── local-write/
│   │       │   │   ├── clean-repository.ts
│   │       │   │   ├── commit-changes.ts
│   │       │   │   ├── manage-branch.ts
│   │       │   │   ├── manage-tag.ts
│   │       │   │   ├── reset-repository.ts
│   │       │   │   ├── restore-paths.ts
│   │       │   │   ├── stage-changes.ts
│   │       │   │   ├── stash-operation.ts
│   │       │   │   ├── status-changes.ts
│   │       │   │   └── switch-branch.ts
│   │       │   ├── read/
│   │       │   │   ├── analyze-changelog.ts
│   │       │   │   ├── blame-file.ts
│   │       │   │   ├── diff-repository.ts
│   │       │   │   ├── list-refs.ts
│   │       │   │   ├── log-repository.ts
│   │       │   │   ├── omitted-patches.ts
│   │       │   │   ├── reflog-entries.ts
│   │       │   │   ├── show-object.ts
│   │       │   │   └── untracked-files-diff.ts
│   │       │   ├── remote/
│   │       │   │   ├── branch-upstream-config.ts
│   │       │   │   ├── clone-repository.ts
│   │       │   │   ├── clone-submodules.ts
│   │       │   │   ├── fetch-remote.ts
│   │       │   │   ├── init-repository.ts
│   │       │   │   ├── manage-remote.ts
│   │       │   │   ├── manage-worktree.ts
│   │       │   │   ├── pull-remote.ts
│   │       │   │   ├── push-remote.ts
│   │       │   │   └── remote-url-containment.ts
│   │       │   ├── sequencer/
│   │       │   │   ├── commit-replay.ts
│   │       │   │   ├── merge-operation.ts
│   │       │   │   ├── operation-state.ts
│   │       │   │   ├── pending-commit.ts
│   │       │   │   ├── rebase-operation.ts
│   │       │   │   ├── rebase-plan.ts
│   │       │   │   └── stopped-by-hook.ts
│   │       │   ├── commit-message.ts
│   │       │   ├── commit-range.ts
│   │       │   ├── diff-file-stats.ts
│   │       │   ├── hook-failure.ts
│   │       │   ├── multi-mode-fields.ts
│   │       │   ├── next-tool-suggestions.ts
│   │       │   ├── path-listing.ts
│   │       │   ├── posix-shell-quote.ts
│   │       │   ├── ref-resolution.ts
│   │       │   ├── remote-config.ts
│   │       │   ├── repo-snapshot.ts
│   │       │   ├── repository-status.ts
│   │       │   ├── stash-listing.ts
│   │       │   ├── tag-listing.ts
│   │       │   ├── tracking-branches.ts
│   │       │   ├── unread-directories.ts
│   │       │   └── worktree-listing.ts
│   │       ├── parsers/
│   │       │   ├── blame.ts
│   │       │   ├── clean.ts
│   │       │   ├── conventional-commit.ts
│   │       │   ├── diff.ts
│   │       │   ├── log.ts
│   │       │   ├── merge-tree.ts
│   │       │   ├── push.ts
│   │       │   ├── refs.ts
│   │       │   ├── status.ts
│   │       │   └── unread-directories.ts
│   │       ├── ascii-control-char.ts
│   │       ├── confirmation.ts
│   │       ├── git-runner.ts
│   │       ├── git-url.ts
│   │       ├── hook-trace.ts
│   │       ├── nested-repositories.ts
│   │       ├── path-exists.ts
│   │       ├── recovery.ts
│   │       ├── repository-layout.ts
│   │       ├── signing.ts
│   │       ├── types.ts
│   │       └── working-directory.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── instructions-and-modes.test.ts
│   ├── fuzz/
│   ├── helpers/
│   │   ├── git-daemon.ts
│   │   ├── git-test-repo.ts
│   │   └── tool-result.ts
│   ├── integration/
│   │   └── stdio-e2e.test.ts
│   ├── prompts/
│   │   └── git-wrapup.test.ts
│   ├── resources/
│   │   └── working-directory.test.ts
│   ├── services/
│   │   ├── argument-injection.test.ts
│   │   ├── bare-repositories.test.ts
│   │   ├── conventional-commit.test.ts
│   │   ├── git-runner-and-parsers.test.ts
│   │   ├── hook-trace.test.ts
│   │   ├── path-listing.test.ts
│   │   ├── pending-commit.test.ts
│   │   ├── recovery.test.ts
│   │   ├── security-hardening-batch2.test.ts
│   │   ├── security-hardening.test.ts
│   │   ├── shared-operations.test.ts
│   │   ├── signing.test.ts
│   │   └── working-directory-and-containment.test.ts
│   ├── setup/
│   │   └── git-config-isolation.ts
│   ├── smoke/
│   │   └── definitions.smoke.test.ts
│   └── tools/
│       ├── branch-sequencer-tools.test.ts
│       ├── clamped-limits.test.ts
│       ├── failing-hooks.test.ts
│       ├── format-renderers.test.ts
│       ├── git-add-patch.test.ts
│       ├── git-clone-submodules.test.ts
│       ├── git-diff-untracked.test.ts
│       ├── input-schemas.test.ts
│       ├── local-write-tools.test.ts
│       ├── message-lines.test.ts
│       ├── nested-repositories.test.ts
│       ├── read-tools.test.ts
│       ├── remote-branch-guess.test.ts
│       ├── remote-worktree-tools.test.ts
│       ├── shared-ref-names.test.ts
│       ├── truncation-notices.test.ts
│       └── user-git-config.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
