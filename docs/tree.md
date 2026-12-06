# git-mcp-server - Directory Structure

Generated on: 2026-12-06 03:27:18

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
│   │       └── schemas/
│   │           └── common.ts
│   ├── services/
│   │   └── git/
│   │       ├── operations/
│   │       │   ├── local-write-ops.ts
│   │       │   ├── read-ops.ts
│   │       │   ├── remote-ops.ts
│   │       │   ├── sequencer-ops.ts
│   │       │   └── shared-ops.ts
│   │       ├── parsers/
│   │       │   ├── blame.ts
│   │       │   ├── clean.ts
│   │       │   ├── diff.ts
│   │       │   ├── index.ts
│   │       │   ├── log.ts
│   │       │   ├── merge-tree.ts
│   │       │   ├── push.ts
│   │       │   ├── refs.ts
│   │       │   └── status.ts
│   │       ├── confirmation.ts
│   │       ├── git-runner.ts
│   │       ├── recovery.ts
│   │       ├── signing.ts
│   │       ├── types.ts
│   │       └── working-directory.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── instructions-and-modes.test.ts
│   ├── fuzz/
│   ├── helpers/
│   │   └── git-test-repo.ts
│   ├── integration/
│   │   └── stdio-e2e.test.ts
│   ├── prompts/
│   │   └── git-wrapup.test.ts
│   ├── resources/
│   │   └── working-directory.test.ts
│   ├── services/
│   │   ├── argument-injection.test.ts
│   │   ├── git-runner-and-parsers.test.ts
│   │   ├── recovery.test.ts
│   │   ├── security-hardening-batch2.test.ts
│   │   ├── security-hardening.test.ts
│   │   ├── signing.test.ts
│   │   └── working-directory-and-containment.test.ts
│   ├── smoke/
│   │   └── definitions.smoke.test.ts
│   └── tools/
│       ├── branch-sequencer-tools.test.ts
│       ├── local-write-tools.test.ts
│       ├── read-tools.test.ts
│       └── remote-worktree-tools.test.ts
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
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
