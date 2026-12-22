# Developer Protocol

**Server:** @cyanheads/git-mcp-server
**Version:** 3.0.4
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.27`
**Engines:** Bun ≥1.4.4, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.5.0
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

---

## What's Next?

When the user asks what's next or needs direction, suggest options based on the current project state. Common next steps:

1. **Re-run the `setup` skill** — ensures CLAUDE.md, skills, structure, and metadata are populated and up to date with the current codebase
2. **Run the `design-mcp-server` skill** — if the tool/resource surface needs review or expansion
3. **Add tools/resources/prompts** — scaffold new definitions using the `add-tool`, `add-app-tool`, `add-resource`, `add-prompt` skills
4. **Add services** — scaffold domain service integrations using the `add-service` skill
5. **Add tests** — scaffold tests for existing definitions using the `add-test` skill
6. **Field-test definitions** — exercise tools/resources/prompts with real inputs using the `field-test` skill, get a report of issues and pain points
7. **Run `devcheck`** — lint, format, typecheck, and security audit
8. **Run the `security-pass` skill** — audit handlers for MCP-specific security gaps: output injection, scope blast radius, input sinks, tenant isolation
9. **Run the `polish-docs-meta` skill** — finalize README, CHANGELOG, metadata, and agent protocol for shipping
10. **Run the `maintenance` skill** — investigate changelogs, adopt upstream changes, and sync skills after `bun update --latest`

Tailor suggestions to what's actually missing or stale — don't recite the full list every time.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use typed `ctx.fail()` or error factories (`notFound()`, `validationError()`, etc.) when the error code matters.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage (such as HTTP session working directories and single-use elicitation approval records). Never access persistence directly.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded. Credentials embedded in git URLs are redacted from every output, enrichment, log, and error message.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

### Git Domain Rules

- **Real-git tests only — no mocked git CLI.** Every test runs against real temporary repositories on disk (and local bare remotes for remote operations) with an isolated `GIT_CONFIG_GLOBAL` so host git config (`commit.gpgSign`, aliases, `diff.external`, hooks) never leaks into test runs.
- **Git version floor (`git >= 2.24`).** Startup probes `git --version` and requires `>= 2.24` for `--end-of-options`. Newer features gate per call: `worktree list -z` requires `>= 2.36` (falls back to newline-delimited porcelain on older git), and `git_merge` preview (`merge-tree --write-tree`) requires `>= 2.38` (throws `git_version_unsupported` on older git).
- **Three-layer argument safety.** Every user-supplied positional value passes (1) Zod schema validation rejecting leading `-` (and leading `+` on branch/tag/remote names), (2) per-subcommand flag allow-lists in `src/services/git/git-runner.ts`, and (3) option delimiters (`--end-of-options` on subcommands that accept it alongside `--`, or `--` alone on pathspec-only commands like `add`, `restore`, `clean`, and `blame`).
- **Recoverable by construction.** Destructive operations capture at-risk state before mutating and pin non-expiring commits/objects under `refs/git-mcp-server/recovery/`. If capture fails (`capture_failed`), the mutation does not run. A nested repository the operation would delete or overwrite files in cannot be captured, so the call is refused (`nested_repository`).
- **Results follow inputs, not user config.** The runner restates git's defaults with `-c` (`PINNED_CONFIG`, `READ_CONFIG`, and `COMMAND_CONFIG` in `git-runner.ts`). A config key that changes what a tool reports or writes is pinned there, on only the commands that need it since hooks inherit the pins, or overridden with an explicit flag where a more specific key outranks the pin.
- **A hook can fail a write.** A new git write that a hook can fail passes `blockingHooks` to the runner and handles `failedHookOf(res)`: read the resulting state, then add a notice if the operation finished, or throw `hookRejectedError` and declare `hook_rejected`.
- **Four operational feature modes:**
  - `GIT_READ_ONLY=true`: registers only 9 read tools (`git_set_working_dir`, `git_status`, `git_diff`, `git_log`, `git_show`, `git_blame`, `git_reflog`, `git_list_refs`, `git_changelog_analyze`), wraps `git_wrapup_instructions` and all 20 write tools in `disabledTool()`, and omits the `git_wrapup` prompt. Recovery hints and suggestions must never name disabled tools in read-only mode.
  - `GIT_BASE_DIR_FROM_ROOTS=true` (stdio only): resolves a relative `GIT_BASE_DIR` against the client roots each call sends. `ServerConfig.baseDir` is a union (`fixed` | `client-roots`), so containment goes through the `working-directory.ts` helpers with `ctx`, never through `getServerConfig().baseDir` directly. A call with no `file://` root refuses every path.
  - `GIT_ELICIT_CONFIRMATION=true`: omits `confirmed` from `git_clean` and `git_push` schemas, requires human confirmation via `ctx.requestInput` / `inputRequired.elicit` bound to a single-use `ctx.state` record, and configures `createApp({ sessionMode: { default: 'stateful', require: 'stateful' } })`.
  - `GIT_CLAMP_LIMITS` (default `true`): an integer input above its maximum is reduced to it with a notice, and the advertised schema carries no `maximum`; `false` rejects the call. A capped input uses `cappedIntSchema` and passes through `clampInputs` (`tools/schemas/capped-inputs.ts`), with the maximum stated in its description.
- **Flat multi-mode inputs.** Multi-mode tools (`git_list_refs`, `git_stash`, `git_branch`, `git_tag`, `git_remote`, `git_worktree`, and the four sequencer tools) use a flat `z.object` with a `mode` or `kind` enum discriminator and enforce per-arm fields in the handler (`missing_field`, `invalid_combination`) — never a `z.discriminatedUnion` root.

---

## Patterns

### Tool

```ts
import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getRepositoryStatus } from '@/services/git/operations/repository-status.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderBranchHead } from '../format/repository-state.js';
import { ResolvedRepoEnrichmentSchema, resolvedRepoEnrichmentTrailer } from '../schemas/enrichment.js';
import { optionalNonBlank, safePathSchema } from '../schemas/input-schemas.js';

export const gitStatusTool = tool('git_status', {
  title: 'Git Status',
  description:
    'Inspect working-tree status, branch and upstream divergence, stash count, conflicted files, and any merge, rebase, cherry-pick, or revert currently in progress.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  auth: ['tool:git:read'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe('Repository path (omit to use session repo).'),
    includeUntracked: z.boolean().default(true).describe('Include untracked files in status.'),
  }),
  output: z.object({
    branch: z.string().nullable().describe('Current branch name, or null when detached.'),
    head: z.string().nullable().describe('Current HEAD SHA, or null in an unborn repo.'),
    isClean: z.boolean().describe('True when no staged, unstaged, conflicted, or untracked files exist.'),
    nextToolSuggestions: nextToolSuggestionsSchema,
  }),
  enrichment: { resolvedRepo: ResolvedRepoEnrichmentSchema.optional() },
  enrichmentTrailer: { resolvedRepo: resolvedRepoEnrichmentTrailer },
  errors: [
    {
      reason: 'not_a_repository',
      code: JsonRpcErrorCode.NotFound,
      when: 'The path exists but is not inside a git repository.',
      recovery: 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    const status = await getRepositoryStatus(repo, ctx, { includeUntracked: input.includeUntracked });
    ctx.log.info('Repository status collected', { branch: status.branch, isClean: status.isClean });
    return { branch: status.branch, head: status.head, isClean: status.isClean, nextToolSuggestions: [] };
  },

  // format() populates content[] — the markdown twin of structuredContent.
  // Different clients read different surfaces (Claude Code → structuredContent,
  // Claude Desktop → content[]); both must carry the same data. Repository
  // values (branch names, paths) go through the format/ renderers, which
  // code-span them.
  format: (result) => [{
    type: 'text',
    text: `${renderBranchHead(result)}\n**Clean:** ${result.isClean}`,
  }],
});
```

### Resource

```ts
import { resource, z } from '@cyanheads/mcp-ts-core';
import { tryResolveRepository } from '@/services/git/working-directory.js';

export const workingDirectoryResource = resource('git://working-directory', {
  name: 'working-directory',
  title: 'Working Directory',
  description:
    'Return the currently resolved session repository root and how it was resolved, or null with a note when no repository is active.',
  mimeType: 'application/json',
  auth: ['resource:git:read'],
  cacheHint: { cacheScope: 'private' },
  output: z.object({
    root: z.string().nullable().describe('Normalized absolute repository root, or null when unset.'),
    source: z.enum(['argument', 'session', 'client-root', 'launch-directory']).optional().describe('Resolution source.'),
    note: z.string().optional().describe('Guidance note when root is null.'),
  }),
  async handler(_params, ctx) {
    const repo = await tryResolveRepository(ctx);
    if (repo === null) {
      return { root: null, note: 'No repository is currently set. Call git_set_working_dir first.' };
    }
    return { root: repo.root, source: repo.source };
  },
});
```

### Prompt

```ts
import { completable, prompt, z } from '@cyanheads/mcp-ts-core';

export const gitWrapupPrompt = prompt('git_wrapup', {
  title: 'Git Wrap-up',
  description: 'Drive a complete git wrap-up using git_wrapup_instructions, git_diff, git_commit, and git_tag.',
  args: z.object({
    changelogPath: z.string().optional().describe('Path to flat changelog file (defaults to CHANGELOG.md).'),
    createTag: completable(
      z.string().describe("Include annotated release tag step ('true' or 'false')."),
      (partial) => (['true', 'false'] as const).filter((opt) => opt.startsWith(partial)),
    ).optional(),
  }),
  generate: (args) => [
    { role: 'user', content: { type: 'text', text: `Run git wrap-up (changelog: ${args.changelogPath ?? 'CHANGELOG.md'}).` } },
  ],
});
```

### Server config

```ts
// src/config/server-config.ts — parsed via parseEnvConfig, separate from framework config
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const RawServerConfigSchema = z.object({
  baseDir: z.string().optional(),
  signCommits: z.stringbool().optional(),
  maxCommandTimeoutMs: z.coerce.number().int().min(1000).default(60_000),
  maxBufferSizeMb: z.coerce.number().int().min(1).max(256).default(10),
  readOnly: z.stringbool().default(false),
  protectedBranches: z.string().default('main,master,production,prod,develop,dev'),
  elicitConfirmation: z.stringbool().default(false),
  clampLimits: z.stringbool().default(true),
});
```

`parseEnvConfig` maps Zod schema paths → env var names so errors name the variable (`GIT_MAX_COMMAND_TIMEOUT_MS`) not the path (`maxCommandTimeoutMs`). Throws `ConfigurationError`, which the framework prints as a clean startup banner when `initServerConfig()` runs in `setup()`; import-time readers (`isReadOnlyMode()`, `isElicitConfirmationMode()`, `isClampLimitsMode()`) parse only their single boolean flag for conditional tool/prompt/schema registration.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false`, `1/0`, `yes/no`, `on/off`, `y/n`, and `enabled/disabled` (any case) and rejects anything else, so `=false` actually disables.

### Server identity, instructions, and session posture

```ts
await createApp({
  name: 'git-mcp-server',
  title: 'git-mcp-server', // must match the unscoped package name — enforced by lint:packaging
  tools: getToolDefinitions(readOnly),
  resources: allResourceDefinitions,
  prompts: getPromptDefinitions(readOnly),
  instructions: buildServerInstructions({ readOnly, elicitConfirmation, statelessHttp }),
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  ...(elicitConfirmation
    ? { sessionMode: { default: 'stateful' as const, require: 'stateful' as const } }
    : {}),
  async setup(core) {
    initServerConfig();
    initWorkingDirectory(core.config);
    await initGitRunner();
  },
});
```

`instructions` is built dynamically in `src/config/instructions.ts` (every variant strictly under 2,048 characters) and sent on every `initialize`. `sessionMode` is left to the operator unless `GIT_ELICIT_CONFIRMATION=true`, which enforces `stateful` so interactive confirmation prompts via `ctx.requestInput` work over HTTP (stdio is never refused).

---

## Context

Handlers receive a unified `ctx` object. Key properties:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.state` | Tenant-scoped KV — `.get(key)`, `.set(key, value, { ttl? })`, `.delete(key)`, `.getMany(keys)`, `.list(prefix, { cursor, limit })`. Stores stateful HTTP session working directories and single-use elicitation approval records. |
| `ctx.requestInput` | Suspend and ask the caller for client roots (repository resolution, `GIT_BASE_DIR_FROM_ROOTS`) or confirmation (`GIT_ELICIT_CONFIRMATION=true` on `git_clean`, protected-branch `git_push`, force-pushes with `tags`, single-tag force-push with `force: "always"`, and remote tag deletion) — `return ctx.requestInput({ inputRequests: { ... } })`. Never returns; the handler is re-entered with the answers. |
| `ctx.inputs` | The request's responses — `.accepted(key, schema)`, `.view(key)`, `.state()`, `.dropped` — limited to what the client declared (`elicitation`, `roots`). Consent gates trust only a single-use `ctx.state` record bound to the operation and target. |
| `ctx.clientCapabilities` | What the client declared for this request (`roots`, `elicitation`). Decides whether to inspect client roots; never a reason to skip a consent prompt. |
| `ctx.enrich` | Success-path agent context (`resolvedRepo`, applied comparison/filters, totals, truncation, notices) — `ctx.enrich(...)` or `.notice()` / `.total()` / `.truncated()`. |
| `ctx.signal` | `AbortSignal` forwarded to every spawned `git` child process for cancellation. |
| `ctx.requestId` | Request ID — carried on every log record and returned in error envelopes as `data.requestId`. |
| `ctx.tenantId` | Tenant ID from JWT; `'default'` for stdio or HTTP with auth off. |

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Typed error contracts.** Every tool declares `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` inline on the definition. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. Service throws carry `data: { reason }` so the framework populates `data.recovery.hint` and `data.retryable` onto the wire automatically. Mark service-thrown reasons with `thrownBy: 'service'` so `error-contract-unthrown` skips them. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant; per-tool repetition is the intended cost of locality.

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                              # createApp() entry point
  config/
    instructions.ts                     # Dynamic server instructions (< 2048 chars)
    server-config.ts                    # GIT_* env vars (Zod schema), protected-branch globs
  services/
    git/
      git-runner.ts                     # Subprocess execution, flag allow-list, stderr classification
      working-directory.ts              # Repo resolution chain, GIT_BASE_DIR realpath containment
      signing.ts                        # Commit/tag signing policy, fallback, signature read-back
      recovery.ts                       # Pinned captures under refs/git-mcp-server/recovery/
      confirmation.ts                   # Argument & MCP elicitation confirmation gates
      types.ts                          # Shared git domain types
      operations/                       # Domain operations (read, local-write, sequencer, remote, shared)
      parsers/                          # Machine-format parsers (porcelain v2, log, diff, blame, refs, push, merge-tree, clean)
  mcp-server/
    tools/
      definitions/                      # 30 tool definitions (*.tool.ts) + GIT_READ_ONLY barrel
      schemas/                          # Input validators (safe path/ref/URL), output and enrichment schemas
      format/                           # content[] renderers: markdown safety, commits, diffs, repo state, recovery
    resources/definitions/
      working-directory.resource.ts     # git://working-directory resource
    prompts/definitions/
      git-wrapup.prompt.ts              # git_wrapup prompt
skills/
  git-guide/SKILL.md                    # Published agent skill — served via createApp({ skills: 'skills' })
```

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `git-status.tool.ts` |
| Tool/resource/prompt names | snake_case | `git_status` |
| Directories | kebab-case | `src/services/git/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Inspect working-tree status and branch divergence.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill. Absent by default; usually none is needed |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

A published skill in root `skills/` reaches plugin installs and the `.mcpb` bundle as-is, ships in the npm package and the Docker image, and reaches MCP clients when the server opts in with `createApp({ skills: 'skills' })`. `lint:packaging` validates the tree. This server publishes `git-guide` (`skills/git-guide/SKILL.md` — parallel worktree isolation, conflict resolution, recovery capture restoration, declarative rebase plans, protected-branch confirmations, and wrap-up/changelog workflows) and serves it over MCP. When a tool change alters behavior the skill describes, update the skill in the same change.

**Agent skill directory:** Copy `framework-skills/` into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Scripts use Bun's native TypeScript execution — `bun run <cmd>` is the standard invocation. `npm run <cmd>` also works (npm delegates to bun).

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + packaging + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc (`docs/tree.md`) |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run test:coverage` | Run tests with coverage report |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean `dist/git-mcp-server.mcpb` for one-click Claude Desktop install |
| `bun run release:github` | Create GitHub Release from an annotated tag — enforces `v<VERSION>: <subject>` title, attaches `.mcpb` bundle |

**CI is one file.** `.github/workflows/codeql.yml` is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces `dist/git-mcp-server.mcpb` for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship — source, tests, docs, caches, logs, agent docs, plugin manifests, gitignored local files — needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. Root `skills/` ships on purpose. The pack step is followed by `scripts/clean-mcpb.ts`, which prunes dev dependencies (`mcpb clean`) and strips five classes of `node_modules/**` content that root-anchored `.mcpbignore` patterns cannot reach: dependency-shipped agent docs — `framework-skills/`, `skills/`, `.claude/`, `.agents/`, `AGENTS.md`, and `CLAUDE.md` at a package's root, and `SKILL.md` anywhere (a `skills/` deeper in a package is runtime code and stays); platform-specific native bindings; node-gyp build output beside a `binding.gyp`; build-only package files; and dependency test suites. A bundle built before `.mcpbignore` or `clean-mcpb.ts` changed fails `lint:packaging` until `bun run bundle` rebuilds it. MCPB is stdio-only — HTTP and Docker deployments are unaffected. The `release-and-publish` skill attaches the bundle to the GitHub Release at `releases/latest/download/git-mcp-server.mcpb`, which powers the README install badge.

**Adding an env var requires both files:** `server.json` stdio `environmentVariables[]` (registry discovery) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `bun run lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`. User-supplied variables also go into `.claude-plugin/plugin.json` (`userConfig` + `env`) and `.codex-plugin/mcp.json` (`env_vars`).

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/3.0.x/3.0.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `bun run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `bun run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 3.0.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

**Every release goes through a straight-through release PR** — `git-wrapup`'s "Release PR mode", mode `straight-through`. Verification runs locally (`devcheck`, `rebuild`, `test`); `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject, body = the release digest: theme line, `## Changes`, `## Gates`, changelog link last), then `release-and-publish` fast-forwards `main` locally with `git merge --ff-only`, creates the annotated tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge rewrite the stack (and rebase-merge strips SSH signatures), and a merge commit breaks linear history.

`release-and-publish` here: verification gate (`devcheck`, `rebuild`, `test`), fast-forward merge, tag, push, then npm, the MCP Registry, GHCR, and the `.mcpb` bundle attached to the GitHub Release, halting on the first failure. For reference, the underlying commands are:

```bash
bun publish --access public

docker buildx build --platform linux/amd64,linux/arm64 \
  --build-arg APP_VERSION=<version> \
  -t ghcr.io/cyanheads/git-mcp-server:<version> \
  -t ghcr.io/cyanheads/git-mcp-server:latest \
  --push .

mcp-publisher publish
```

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — via path alias
import { resolveRepository } from '@/services/git/working-directory.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type); positive integer inputs use `.min(1)` rather than `.positive()`
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). When regex/length constraints matter, use `z.union([z.literal(''), z.string().regex(...).describe(...)])` — literal variants are exempt from `describe-on-fields`
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.state` for session/approval storage
- [ ] Handlers throw on failure — typed `ctx.fail()`, error factories, or plain `Error`, no try/catch
- [ ] `format()` renders all data the LLM needs and fences untrusted repository content (code blocks for diffs/files, blockquotes for messages, flattened newlines inline) — both `structuredContent` and `content[]` carry the same data
- [ ] Three-layer argument safety preserved on every git subcommand: schema leading-dash/`+` rejection, flag allow-list in `git-runner.ts`, and `--end-of-options` / `--` delimiters
- [ ] Destructive mutations capture at-risk state under `refs/git-mcp-server/recovery/` before mutating and gate on `capture_failed`
- [ ] Registered in `getToolDefinitions()`, `allResourceDefinitions`, or `getPromptDefinitions()` with truthful `GIT_READ_ONLY` gating
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing` and real temporary git repositories with isolated `GIT_CONFIG_GLOBAL` (no mocked git CLI)
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = `git-mcp-server`; `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by `git-mcp-server`, `npx -y @cyanheads/git-mcp-server`, and the same fixed `env` as `.codex-plugin/mcp.json`. Neither file carries a user-supplied variable (no `""`, no `${…}` besides `${PLUGIN_ROOT}`/`${PLUGIN_DATA}`): env vars reach Codex through `.codex-plugin/mcp.json` `env_vars`, which works only while `.codex-plugin/plugin.json` keeps `"mcpServers": "./.codex-plugin/mcp.json"`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = `git-mcp-server` (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is `git-mcp-server`; every user-supplied `GIT_*` variable is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env`
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by `git-mcp-server`. Every user-supplied `GIT_*` variable is declared under `userConfig` (`type`, `title`, `description`, `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirroring `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] Published `skills/git-guide/SKILL.md` stays in sync with tool behavior and passes `lint:packaging`
- [ ] `bun run devcheck` passes
