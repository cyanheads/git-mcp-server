# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [3.0.4](changelog/3.0.x/3.0.4.md) — 2026-12-22 · 🛡️ Security

git_clone reports or checks out submodules; failing hooks return hook_rejected or a notice; oversized limits are clamped; calls that would destroy files in a nested repository are refused; commit and tag messages keep # lines; with GIT_BASE_DIR set, a clone source is checked however git reads it.

## [3.0.3](changelog/3.0.x/3.0.3.md) — 2026-12-16 · 🛡️ Security

Refuses wildcard refs in git_push, which pushed every match and skipped the protected-branch gate; adds opt-in GIT_BASE_DIR_FROM_ROOTS to resolve a relative GIT_BASE_DIR against MCP client roots; declares errors for unrelated histories, non-commit objects, and incomparable files; rejects NUL bytes in free-text inputs.

## [3.0.2](changelog/3.0.x/3.0.2.md) — 2026-12-14

Adds single-tag git_push support and streamed git_show blob line ranges, adds bare-repo and invalid ref-name guards across tools, and fixes git_diff mergeBase, git_merge squash/preview, git_log resolved date reporting, pagination notices, empty replay ranges, and delete+tags pushes.

## [3.0.1](changelog/3.0.x/3.0.1.md) — 2026-12-06 · 🛡️ Security

Security fixes: GIT_BASE_DIR containment now checks local clone sources and remote URLs as git opens them, and embedded repositories are refused. Also fixes bare-repository errors, duplicate unmerged diff entries, no_commits on an unborn branch, colon-leading suggested paths, and tag.forceSignAnnotated.

## [3.0.0](changelog/3.0.x/3.0.0.md) — 2026-12-05 · ⚠️ Breaking · 🛡️ Security

Rebuild on @cyanheads/mcp-ts-core with a redesigned 30-tool surface, pinned recovery captures, declarative rebase plans, three-layer argument safety, and read-only and elicitation modes.

## [2.15.3](changelog/2.15.x/2.15.3.md) — 2026-08-24

Allow git rev-parse validator probes and leading-dash messages through the strict flag allow-list, fix git_set_working_dir probe error handling, and add full 28-tool stdio argv e2e coverage.

## [2.15.2](changelog/2.15.x/2.15.2.md) — 2026-08-24 · 🛡️ Security

Advertise JSON Schema 2020-12 on tools/list and close git argument injection with leading-dash schema guards, a strict flag allow-list, and --end-of-options.

## [2.15.1](changelog/2.15.x/2.15.1.md) — 2026-05-06

Remove JSON Schema uri and email formats on git_remote.url and git_commit.author.email for OpenAI validator compatibility, pin zod to ~4.3.6, and add shell-injection regression tests.

## [2.15.0](changelog/2.15.x/2.15.0.md) — 2026-04-28 · ⚠️ Breaking

Make all tool input schemas strict, normalize input/output field names across git_add, git_blame, git_branch, and git_clone, and populate git_show metadata for commits.

## [2.14.2](changelog/2.14.x/2.14.2.md) — 2026-04-23

Add verify mode to git_tag for structured GPG, SSH, and X.509 tag signature verification.

## [2.14.1](changelog/2.14.x/2.14.1.md) — 2026-04-23

Expose git_tag limit input and annotationBody output field in the tool-layer Zod schemas.

## [2.14.0](changelog/2.14.x/2.14.0.md) — 2026-04-23 · ⚠️ Breaking

Add shared repository snapshots to git_set_working_dir and git_wrapup_instructions, upstream tracking to git_status, fast show-current to git_branch, and limit inputs across list tools.

## [2.13.0](changelog/2.13.x/2.13.0.md) — 2026-04-23 · ⚠️ Breaking

Default GIT_SIGN_COMMITS to true as a single server-wide signing policy with unsigned fallback, surface signed and signingWarning fields, and remove per-call sign overrides.

## [2.12.1](changelog/2.12.x/2.12.1.md) — 2026-04-23

Realign the git_wrapup prompt with the acceptance-criteria protocol, default createTag to true, and remove skipDocumentation and updateAgentFiles inputs.

## [2.12.0](changelog/2.12.x/2.12.0.md) — 2026-04-23

Reframe git_wrapup_instructions as a goals-strict acceptance-criteria checklist, add project Agent Skills under skills/, and upgrade @hono/node-server to 2.0.

## [2.11.1](changelog/2.11.x/2.11.1.md) — 2026-04-20

Clarify tri-state SignSchema description so LLM callers omit sign to follow GIT_SIGN_COMMITS.

## [2.11.0](changelog/2.11.x/2.11.0.md) — 2026-04-19

Return structured conflict results instead of errors for merge, rebase, cherry-pick, and pull, and fix porcelain parsing in git_status, git_checkout, git_pull, and git_reset.

## [2.10.6](changelog/2.10.x/2.10.6.md) — 2026-04-19

Fix GIT_BASE_DIR relative working-directory anchoring, pre-flight cwd existence checks before spawning git, and refresh 28 dev dependencies.

## [2.10.5](changelog/2.10.x/2.10.5.md) — 2026-03-25

Fix tool and CLI parsing bugs across git_add, git_branch, git_clean, git_show, git_checkout, git_rebase, git_diff, git_init, git_pull, git_stash, and git_tag.

## [2.10.4](changelog/2.10.x/2.10.4.md) — 2026-03-24

Upgrade to TypeScript 6.0 and Vite 8, update tsconfig path mappings, and refresh dev dependencies.

## [2.10.3](changelog/2.10.x/2.10.3.md) — 2026-03-09

Remove invalid structuredContent from error results in createMcpToolHandler.

## [2.10.2](changelog/2.10.x/2.10.2.md) — 2026-03-08

Improve git_tag message parameter description to encourage descriptive annotated tag notes.

## [2.10.1](changelog/2.10.x/2.10.1.md) — 2026-03-08

Auto-exclude lock and generated files from git_diff by default, include untracked file totals in diff stats, and disable file logging unless LOGS_DIR is set.

## [2.10.0](changelog/2.10.x/2.10.0.md) — 2026-03-06

Remove unused template services, parsers, cron scheduler, HTML sanitization, and 17 unused dependencies.

## [2.9.2](changelog/2.9.x/2.9.2.md) — 2026-03-06

Fix 13 tool and CLI edge cases across git_add, git_remote, git_reset, git_merge, git_rebase, git_clone, git_blame, git_fetch, git_push, git_stash, and git_show.

## [2.9.1](changelog/2.9.x/2.9.1.md) — 2026-03-06

Fix git flag ordering before positionals, add git_merge abort support, and fix output parsing in git_blame, git_stash, git_push, git_branch, and git_reset.

## [2.9.0](changelog/2.9.x/2.9.0.md) — 2026-03-06

Add git_push delete/refspec, git_commit filesToStage, git_cherry_pick options, and git_reset merge/keep modes, plus output parsing fixes across 10 git operations.

## [2.8.5](changelog/2.8.x/2.8.5.md) — 2026-02-28

Support multi-path arrays in git_diff, fix flag ordering and stat mode with untracked files, and handle zero-count diffstat lines.

## [2.8.4](changelog/2.8.x/2.8.4.md) — 2026-02-14

Spawn git_clone from the target parent directory instead of the non-existent destination to fix false ENOENT errors.

## [2.8.3](changelog/2.8.x/2.8.3.md) — 2026-02-12

Isolate McpServer and StreamableHTTPTransport instances per HTTP session with expiry cleanup and SDK-managed protocol version validation.

## [2.8.2](changelog/2.8.x/2.8.2.md) — 2026-02-12 · 🛡️ Security

Add protected-branch confirmation guards on git_push and git_reset, reject newlines and null bytes in git identity config, and remove environment from GET /mcp.

## [2.8.1](changelog/2.8.x/2.8.1.md) — 2026-02-12

Add explicit sign option to git_tag and forceUnsignedOnFailure fallback retry to git_commit and git_tag.

## [2.8.0](changelog/2.8.x/2.8.0.md) — 2026-02-12

Add read-only git_changelog_analyze tool with six structured changelog review modes and unit tests.

## [2.7.1](changelog/2.7.x/2.7.1.md) — 2026-02-12

Normalize literal newline, carriage-return, and tab escape sequences in commit, tag, and stash messages.

## [2.7.0](changelog/2.7.x/2.7.0.md) — 2026-02-12

Add GitHub Actions CI and 41 unit test suites, remove unused roots/elicitation/sampling registrations, and upgrade to ESLint 10, Zod 4.3, and MCP SDK 1.26.

## [2.6.5](changelog/2.6.x/2.6.5.md) — 2025-12-13

Add stat, patch, and skip options to git_log, includeUntracked to git_diff, and track to git_checkout.

## [2.6.4](changelog/2.6.x/2.6.4.md) — 2025-12-12

Rebuild dist artifacts to embed the correct package version string.

## [2.6.3](changelog/2.6.x/2.6.3.md) — 2025-12-12

Use cross-spawn in the Node runtime adapter to fix Windows PATH resolution for git.

## [2.6.2](changelog/2.6.x/2.6.2.md) — 2025-12-12

Replace .positive() with .min(1) on integer schemas for JSON Schema Draft 4 compatibility with Go clients.

## [2.6.1](changelog/2.6.x/2.6.1.md) — 2025-12-12 · 🛡️ Security

Fix cross-platform absolute path validation for GIT_BASE_DIR and harden path traversal normalization.

## [2.6.0](changelog/2.6.x/2.6.0.md) — 2025-12-12

Upgrade to MCP SDK 1.24.3, Zod 4.x, and MCP spec 2025-11-25, and recommend Node.js/npx as the primary user runtime.

## [2.5.8](changelog/2.5.x/2.5.8.md) — 2025-10-27

Update core and testing dependencies including axios, hono, validator, and vitest.

## [2.5.7](changelog/2.5.x/2.5.7.md) — 2025-10-24

Rename git_set_working_dir includeContext to includeMetadata (default false) and expand git_commit message examples.

## [2.5.6](changelog/2.5.x/2.5.6.md) — 2025-10-24

Externalize pino and pino-pretty from the bundle to fix ThreadStream worker thread crashes on startup.

## [2.5.5](changelog/2.5.x/2.5.5.md) — 2025-10-24

Supersede v2.5.4 to resolve a changelog publishing conflict.

## [2.5.4](changelog/2.5.x/2.5.4.md) — 2025-10-24

Gate ANSI and debug output behind TTY checks in non-TTY and STDIO environments and move pino to runtime dependencies.

## [2.5.3](changelog/2.5.x/2.5.3.md) — 2025-10-15

Route all STDIO mode logs to stderr (fd 2) so stdout carries only MCP JSON-RPC messages.

## [2.5.2](changelog/2.5.x/2.5.2.md) — 2025-10-15

Disable pino-pretty ANSI escape codes in STDIO mode to keep stdout JSON-RPC compliant.

## [2.5.1](changelog/2.5.x/2.5.1.md) — 2025-10-15

Move bundled dependencies to devDependencies so bunx/npx installs a self-contained single-file bundle without linking conflicts.

## [2.5.0](changelog/2.5.x/2.5.0.md) — 2025-10-13

Add MCP 2025-06-18 HTTP session lifecycle management, protocol version validation, and AbortSignal cancellation for git subprocesses.

## [2.4.9](changelog/2.4.x/2.4.9.md) — 2025-10-13

Add GIT_AUTHOR and GIT_COMMITTER environment configuration and extend GPG/SSH signing to merge, rebase, cherry-pick, and tag.

## [2.4.8](changelog/2.4.x/2.4.8.md) — 2025-10-13

Reorganize package.json scripts to match template order and fix STDIO transport connection detection.

## [2.4.7](changelog/2.4.x/2.4.7.md) — 2025-10-13

Add cross-runtime Bun and Node.js detection and process-spawning adapter for bunx and npx support.

## [2.4.6](changelog/2.4.x/2.4.6.md) — 2025-10-11

Polish README tool, resource, and prompt documentation and organize package.json metadata.

## [2.4.5](changelog/2.4.x/2.4.5.md) — 2025-10-11

Add tilde expansion for path env vars, commit-ref branch filtering in git_branch, and shared flattenChanges formatting.

## [2.4.4](changelog/2.4.x/2.4.4.md) — 2025-10-11

Add GIT_BASE_DIR sandboxing, default repository context on git_set_working_dir, and change default HTTP port to 3015.

## [2.4.3](changelog/2.4.x/2.4.3.md) — 2025-10-11

Fix git for-each-ref command construction, git rebase --continue compatibility, and PATH preservation in git env.

## [2.4.2](changelog/2.4.x/2.4.2.md) — 2025-10-10

Introduce structured JSON response formatting with configurable verbosity levels across all tools.

## [2.4.1](changelog/2.4.x/2.4.1.md) — 2025-10-11

Add MarkdownBuilder utility, SDK context validation, enhanced git_add post-staging status, and improved handler type safety.

## [2.4.0](changelog/2.4.x/2.4.0.md) — 2025-10-10

Refactor to mcp-ts-template v2.3.5 on Bun with DI, dual-output declarative tools, and new git_wrapup, git_blame, and git_reflog capabilities.

## [2.3.5](changelog/2.3.x/2.3.5.md) — 2025-09-29

Return nothingToCommit instead of throwing in git_commit, relax git_status schema with passthrough, and remove legacy publishing files.

## [2.3.4](changelog/2.3.x/2.3.4.md) — 2025-09-26

Support custom git_wrapup_instructions from GIT_WRAPUP_INSTRUCTIONS_PATH and remove manual registry publish scripts.

## [2.3.3](changelog/2.3.x/2.3.3.md) — 2025-09-15

Add MCP registry publishing metadata and validation script, update .gitignore, and refresh dependencies.

## [2.3.2](changelog/2.3.x/2.3.2.md) — 2025-07-31

Include post-operation git status output in 10 write tools and update ESLint ignores and npx config.

## [2.3.1](changelog/2.3.x/2.3.1.md) — 2025-07-31 · 🛡️ Security

Add auth, utility, and transport tests with Vitest/MSW, reject null bytes in path sanitization, and fix git_log body parsing.

## [2.3.0](changelog/2.3.x/2.3.0.md) — 2025-07-31

Migrate to tsx, ESLint, and TypeDoc, enforce Logic Throws Handler Catches across the codebase, and thread RequestContext everywhere.

## [2.2.4](changelog/2.2.x/2.2.4.md) — 2025-07-29

Add the git://working-directory MCP resource and document it in README.

## [2.2.3](changelog/2.2.x/2.2.3.md) — 2025-07-29

Add Vitest setup, automatic GPG/SSH commit signing via GIT_SIGN_COMMITS, Zod config validation, strategy-based auth, and decoupled HTTP transport managers.

## [2.2.1](changelog/2.2.x/2.2.1.md) — 2025-07-17

Remove try/catch from tool logic in favor of handler-level ErrorHandler catches and return structured error details.

## [2.2.0](changelog/2.2.x/2.2.0.md) — 2025-07-16

Align with MCP 2025-06-18 structured outputs and tool annotations, and enforce refined Zod schemas on git_tag and git_worktree.

## [2.1.8](changelog/2.1.x/2.1.8.md) — 2025-06-29

Downgrade dotenv to ^16.6.1 to prevent dotenvx stdout banners from breaking the STDIO transport.

## [2.1.7](changelog/2.1.x/2.1.7.md) — 2025-06-29

Suppress dotenv debug output for STDIO hygiene and refine fallback package naming.

## [2.1.6](changelog/2.1.x/2.1.6.md) — 2025-06-29

Update core and dev dependencies including MCP SDK 1.13.2, Hono 4.8.3, and OpenAI 5.8.2.

## [2.1.5](changelog/2.1.x/2.1.5.md) — 2025-06-29 · 🛡️ Security

Patch command injection (GHSA-3q26-f695-pp76) by replacing child_process.exec with array-based execFile.

## [2.1.4](changelog/2.1.x/2.1.4.md) — 2025-06-20

Migrate HTTP transport from Express to Hono with modular JWT/OAuth strategy authentication and centralized session state.

## [2.1.3](changelog/2.1.x/2.1.3.md) — 2025-06-20

Update README capabilities and npx setup guidance and refresh dependencies.

## [2.1.2](changelog/2.1.x/2.1.2.md) — 2025-06-14

Surface clearer pre-commit hook errors in git_commit and standardize tool failures on structured McpError codes.

## [2.1.1](changelog/2.1.x/2.1.1.md) — 2025-06-13

Refine git_wrapup_instructions description and prompt text and update dependencies.

## [2.1.0](changelog/2.1.x/2.1.0.md) — 2025-06-03

Categorize staged and unstaged changes in git_status output and embed live status in git_wrapup_instructions.

## [2.0.15](changelog/2.0.x/2.0.15.md) — 2025-05-30

Update MCP SDK to 1.12.1, pin chrono-node to 2.8.0, and refine git_wrapup_instructions text.

## [2.0.14](changelog/2.0.x/2.0.14.md) — 2025-05-30

Add includeUntracked parameter to git_diff to diff untracked files against /dev/null.

## [2.0.13](changelog/2.0.x/2.0.13.md) — 2025-05-30

Add git_wrapup_instructions tool for structured session wrap-up workflows.

## [2.0.12](changelog/2.0.x/2.0.12.md) — 2025-05-25

Add git_worktree tool, initializeIfNotPresent on git_set_working_dir, main default branch on git_init, and AuthInfo middleware alignment.

## [2.0.11](changelog/2.0.x/2.0.11.md) — 2025-05-14

Replace startup console.log calls with logger.notice and gate pre-init console output on TTY for STDIO compatibility.

## [2.0.10](changelog/2.0.x/2.0.10.md) — 2025-05-07

Add MCP Inspector configuration (mcp.json) and inspector npm scripts.

## [2.0.9](changelog/2.0.x/2.0.9.md) — 2025-05-07

Group git_log commits by author, return structured SanitizedPathInfo from sanitizePath, and standardize empty git_diff output.

## [2.0.8](changelog/2.0.x/2.0.8.md) — 2025-05-07

Pass allowAbsolute: true to sanitizePath across git tools to stop stripping Windows drive letters.

## [2.0.5](changelog/2.0.x/2.0.5.md) — 2025-05-05

Include commit message and committed files in git_commit results and alphabetize server tool registration.

## [2.0.4](changelog/2.0.x/2.0.4.md) — 2025-05-05

Add smithery.yaml deployment manifest.

## [2.0.3](changelog/2.0.x/2.0.3.md) — 2025-05-05

Improve git_commit escaping, add showSignature to git_log, and reorganize core transport, auth, and utility modules.
