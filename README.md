<div align="center">
  <h1>@cyanheads/git-mcp-server</h1>
  <p><b>Clone, commit, diff, branch, merge, rebase, cherry-pick, stash, tag, and manage worktrees in local git repos via MCP. STDIO or Streamable HTTP.</b>
  <div>30 Tools • 1 Resource • 1 Prompt</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-3.0.3-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/git-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/git-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/git-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.0.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/git-mcp-server/releases/latest/download/git-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22git-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fgit-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

---

## Overview

Local Git operations backed by the system `git` binary (`git >= 2.24`). Inspect status, diffs, history, blame, and refs; stage files or hunks; commit with signature read-back; branch, merge, rebase (including declarative todo plans), cherry-pick, revert, stash, tag, sync with remotes, and isolate parallel agents in linked worktrees. Runs locally over stdio or Streamable HTTP and ships the `git-guide` agent skill (`skill://git-guide/SKILL.md`), which MCP clients read for parallel worktree isolation, conflict resolution, recovery capture restoration, declarative rebase plans, protected-branch confirmations, and wrap-up workflows.

### Tools

#### Orientation & Read

| Tool | Description | Annotations |
|:---|:---|:---|
| `git_set_working_dir` | Set or clear the session repository and return an orientation snapshot | `read-only`, `idempotent` |
| `git_status` | Working-tree status, branch and upstream divergence, stash count, conflicts, and in-progress sequencer state | `read-only`, `idempotent` |
| `git_diff` | Differences across working tree, index, or refs with per-file stats and a file-boundary patch budget | `read-only`, `idempotent` |
| `git_log` | Commit history with ranges, path/rename tracking, author/grep/pickaxe search, signature verification, and cursor pagination | `read-only`, `idempotent` |
| `git_show` | Inspect a commit, annotated tag, tree, blob, or file at a revision, with optional blob line ranges and signature verification | `read-only`, `idempotent` |
| `git_blame` | Line-level authorship with deduplicated commit metadata and `blame.ignoreRevsFile` support | `read-only`, `idempotent` |
| `git_reflog` | Local ref movement ledger (`HEAD` by default) with cursor pagination | `read-only`, `idempotent` |
| `git_list_refs` | Read-only listing for branches, tags, remotes, stashes, worktrees, and recovery captures | `read-only`, `idempotent` |

#### Staging & Committing

| Tool | Description | Annotations |
|:---|:---|:---|
| `git_add` | Stage paths or selected unified-diff hunks into the index | `idempotent` |
| `git_commit` | Record or amend commits (optionally staging first), with `fixup!`/`squash!` targets and signature read-back | `write` |
| `git_restore` | Unstage index entries or restore working-tree files from a ref, capturing discarded edits first | `destructive` |
| `git_reset` | Move `HEAD` (`soft`, `mixed`, `hard`, `merge`, `keep`), capturing displaced tips and at-risk files first | `destructive` |
| `git_stash` | Push, pop, apply, drop, or clear stash entries with pinned recovery captures and structured conflicts | `destructive` |
| `git_clean` | Preview or permanently remove untracked files and directories behind explicit confirmation | `destructive` |

#### Branching & History

| Tool | Description | Annotations |
|:---|:---|:---|
| `git_switch` | Switch to, create, or detach onto a branch or commit without force-discarding local edits | `idempotent` |
| `git_branch` | Create, delete, or rename local branches, pinning displaced tips for recovery | `destructive` |
| `git_tag` | Create (lightweight or annotated/signed) or delete local tags, pinning replaced or deleted objects | `destructive` |

#### Merging & Rebasing

| Tool | Description | Annotations |
|:---|:---|:---|
| `git_merge` | Merge refs, preview conflicts (`git >= 2.38`), or continue/abort an in-progress merge | `destructive` |
| `git_rebase` | Rebase onto a ref with optional `autosquash`, `rebaseMerges`, or a declarative interactive `plan` | `destructive` |
| `git_cherry_pick` | Apply commits or ranges onto the current branch, or continue/skip/abort | `destructive` |
| `git_revert` | Record inverse commits for existing commits or ranges, or continue/skip/abort | `destructive` |

#### Remotes & Worktrees

| Tool | Description | Annotations |
|:---|:---|:---|
| `git_remote` | Add, remove, rename, or update URLs for configured remotes with credential redaction | `destructive` |
| `git_fetch` | Download objects and update remote-tracking refs from one or all configured remotes | `idempotent`, `open-world` |
| `git_pull` | Fetch and integrate upstream commits (defaults to `ff-only`, with `rebase` and `merge` strategies) | `open-world` |
| `git_push` | Push branches and tags (bulk or a single named tag), set upstream tracking, or delete remote branches or tags with confirmation | `destructive`, `open-world` |
| `git_clone` | Clone a repository into a new or empty directory and optionally set it as the session repository | `open-world` |
| `git_init` | Create or safely re-initialize a repository and optionally set it as the session repository | `idempotent` |
| `git_worktree` | Add, remove, move, or prune linked worktrees for isolated parallel branch work | `destructive` |

#### Workflows

| Tool | Description | Annotations |
|:---|:---|:---|
| `git_wrapup_instructions` | Return the wrap-up acceptance-criteria protocol merged with live repository diagnostics and next steps | `read-only`, `idempotent` |
| `git_changelog_analyze` | Gather recent commits, tags, branch state, and structured review frameworks for changelog auditing | `read-only`, `idempotent` |

### Resources

| Resource | Description |
|:---|:---|
| `git://working-directory` | Current session repository root and resolution source (`application/json`) |

Every tool also echoes `resolvedRepo` (`{ root, source }`) in enrichment, and `git_set_working_dir` returns the active root and snapshot directly for tool-only clients.

### Prompts

| Prompt | Description |
|:---|:---|
| `git_wrapup` | Drive a session wrap-up: load protocol, review diffs, satisfy criteria, commit atomically, optionally tag |

## Capability reference

All repository-scoped tools accept an optional `path`. When omitted, the server resolves `path` argument → session repository (`git_set_working_dir`) → MCP client `roots` (when unique) → stdio launch directory, and reports the result in `resolvedRepo`.

### `git_set_working_dir` <sub>tool</sub>

- Required `path`: absolute path, path relative to the current session repository, or `null` to clear
- Returns normalized `root`, `previousRoot`, and an orientation `snapshot` (branch, HEAD, upstream counts, clean state, active operation, up to 5 recent commits, up to 3 recent tags, credential-redacted remotes)
- Fails with `session_unavailable` on sessionless HTTP connections

---

### `git_status` <sub>tool</sub>

- Optional `includeUntracked` (default `true`); lock-free (`GIT_OPTIONAL_LOCKS=0`), never refreshes the index
- Returns `branch`, `head`, upstream tracking (`upstream`, `ahead`, `behind`, `upstreamGone`), `isClean`, `staged`, `unstaged`, `untracked`, `conflicts`, `stashCount`, `operation` (`merge` / `rebase` / `cherry-pick` / `revert` with step counts), and pre-filled `nextToolSuggestions`; a notice names any directory git could not read

---

### `git_diff` <sub>tool</sub>

- Compares working tree vs index (default), index vs `HEAD` (`staged: true`), or arbitrary `base` / `head` refs (`mergeBase: true` runs `base...head`, or diffs the working tree / index against `merge-base(base, HEAD)` when `head` is omitted, failing with `no_merge_base` when no merge base is found, history missing from a shallow clone included, or `HEAD` is unborn); `detail`: `"files"` or `"patch"` (default); `contextLines` 0–100 (default `3`); `includeUntracked` (default `false`) previews untracked files read-only, listing nested repositories and unreadable files without their contents
- `excludeGenerated` (default `true`) omits common lock files from `patch` while keeping them in `files` with `excluded: true`; `maxBytes` (1,024–1,048,576, default `100000`) cuts only on file boundaries and lists omitted paths in `truncatedFiles`

---

### `git_log` <sub>tool</sub>

- Accepts `revision` (default `HEAD`, supports ranges), `paths`, `follow` (requires exactly one path), `author`, `grep`, `pickaxe` (`-S`, or `-G` with `pickaxeRegex: true`), `ignoreCase` (ASCII letters in `author`, `grep`, and `pickaxe`), `since`, `until` (echoed with git-resolved ISO 8601 UTC `sinceResolved`/`untilResolved` in `appliedFilters`), `noMerges`, `firstParent`, `detail` (`"summary"` | `"stat"` | `"patch"`, default `"summary"`), and `verifySignatures`
- Paginates via `cursor` / `nextCursor` with `limit` 1–500 (default `20`); the cursor pins the commits the first page resolved (echoed in `appliedFilters.revision` on cursor pages) so later pages hold still while branches move, and returns an end-of-pagination notice when a cursor is exhausted

---

### `git_show` <sub>tool</sub>

- Inspects `ref` (default `HEAD`, including stash selectors like `stash@{0}`) or a specific `filePath` at `ref`; optional 1-based inclusive `startLine`/`endLine` slice blob objects (streaming past `maxBytes` and `GIT_MAX_BUFFER_SIZE_MB`, rejecting non-blobs with `invalid_combination` and out-of-bounds ranges with `line_range_invalid`); `detail` (`"stat"` | `"patch"`, default `"patch"`), `verifySignature` (default `false`), `maxBytes` 1,024–1,048,576 (default `100000`)
- Returns discriminated `type` (`"commit"` | `"tag"` | `"tree"` | `"blob"`), `hash`, type-specific metadata (`commit`, `tag`, `entries`, `files`, `patch`, `content`, `binary`, `size`, and `range: { start, end }` when ranged), and optional `signature`

---

### `git_blame` <sub>tool</sub>

- Required `filePath`; optional `startLine` / `endLine` (1-based inclusive), `revision`, `ignoreWhitespace`, and `limit` 1–5,000 (default `500`; applies unless both `startLine` and `endLine` are passed)
- Returns deduplicated `commits[]`, per-line `lines[]` (`{ line, hash, content }`), and effective `range`, honoring `blame.ignoreRevsFile` and disclosing truncation when `limit` cuts the requested lines short

---

### `git_reflog` <sub>tool</sub>

- Optional local `ref` (default `HEAD`), `limit` 1–500 (default `25`), and `cursor`
- Returns `entries[]` (`selector`, `hash`, `shortHash`, `action`, `message`, `date`) and `nextCursor`, with an end-of-pagination notice when a cursor is exhausted; fails with `ref_not_found` for non-local refs

---

### `git_list_refs` <sub>tool</sub>

- `kind`: `"branches"` (default), `"tags"`, `"remotes"`, `"stashes"`, `"recovery"`, or `"worktrees"`; `limit` 1–500 (default `25`) with `cursor` / `nextCursor`
- Per-kind filters: `branches` (`scope`: `"local"` | `"remote"` | `"all"`, `sort`: `"name"` | `"date"`, `merged`, `notMerged`, `contains`, `pattern`), `tags` (`pattern`, `contains`, `pointsAt`), `recovery` (`tool`); invalid field combinations fail with `invalid_combination`

---

### `git_add` <sub>tool</sub>

- Pass either `paths` (`["."]` to stage everything) or `patch` (unified diff hunks from `git_diff`), never both; optional `trackedOnly` (`-u`) and `force` (`-f`); a patch git cannot read is retried with a final newline, then recounted hunk headers, before failing with `patch_malformed`
- Returns staged entries plus `unstagedRemaining` and `untrackedRemaining` counts

---

### `git_commit` <sub>tool</sub>

- Optional `message`, `filesToStage` (stages in the same call), `amend`, `allowEmpty`, `fixup`, `squash`, `author`, `signoff`, and `noVerify`
- Returns `commit`, `files`, verified `signed` flag (read back from the created object), optional `signingWarning`, post-commit `status`, `amended`, and `recovery` (pinned previous commit when amending)

---

### `git_restore` <sub>tool</sub>

- Required `paths`; `target`: `"staged"` (default, unstages without discarding edits), `"worktree"`, or `"both"`; optional `source` ref (including a recovery capture SHA)
- Captures discarded working-tree edits and at-risk untracked/ignored files under `refs/git-mcp-server/recovery/` before mutating; returns `restored`, `target`, `recovery`, and `status`

---

### `git_reset` <sub>tool</sub>

- `mode`: `"soft"`, `"mixed"` (default), `"hard"`, `"merge"`, or `"keep"`; optional `target` ref (default `HEAD`)
- Captures displaced branch tips, discarded tracked edits, and overwritten untracked/ignored files before resetting; returns `previousHead`, `head`, `filesAffected`, `commitsLeft`, and `recovery`

---

### `git_stash` <sub>tool</sub>

- Required `mode`: `"push"` (`message`, `includeUntracked`, `keepIndex`, `paths`), `"pop"` / `"apply"` (`stash`, `restoreIndex`), `"drop"` (`stash`), or `"clear"`
- Captures dropped stashes and at-risk files before mutating; returns conflicts structurally with `nextToolSuggestions` while preserving the stash entry

---

### `git_clean` <sub>tool</sub>

- Defaults to safe `preview: true`; optional `directories` (`-d`), `ignored` (`-x`), and `paths`
- Deletion (`preview: false`) is irreversible and not covered by recovery refs: requires `confirmed: true` (or interactive MCP elicitation when `GIT_ELICIT_CONFIRMATION=true`), otherwise fails with `confirmation_required` or `confirmation_declined`

---

### `git_switch` <sub>tool</sub>

- Required `target`; optional `create` (`--create`), `startPoint`, `detach`, and `track`
- Never force-switches: conflicting edits fail with `local_changes_conflict`, a branch name on several remotes with `ambiguous_branch`; at-risk untracked/ignored files are captured first; returns `branch`, `head`, `previousBranch`, `created`, `upstream`, `snapshot`, and `recovery`

---

### `git_branch` <sub>tool</sub>

- Required `mode`: `"create"` (`name`, optional `startPoint`, `force`), `"delete"` (`name`, optional `force`), or `"rename"` (`name`, `newName`, optional `force`)
- Pins replaced or deleted branch tips under recovery refs before mutating; listing lives in `git_list_refs { kind: "branches" }`

---

### `git_tag` <sub>tool</sub>

- Required `mode` (`"create"` | `"delete"`) and `name`; `create` accepts optional `target`, `message` (creates an annotated tag), and `force`
- Signing follows `GIT_SIGN_COMMITS` / git config with signature read-back; replaced or deleted tag objects are pinned under recovery refs

---

### `git_merge` <sub>tool</sub>

- `mode`: `"start"` (default; requires `ref`, optional `preview`, `fastForward`: `"allow"` | `"only"` | `"never"`, `squash`, `message`, `strategy`, `strategyOption`), `"continue"`, or `"abort"`; `squash: true` + `fastForward: "never"` fails with `invalid_combination`, and `squash: true` + `message` pre-fills `git_commit` in `nextToolSuggestions` on `squashed` and `conflicts`
- `preview: true` checks conflicts without modifying the working tree (`git >= 2.38`, else `git_version_unsupported`), honors `fastForward: "only"` (`not_fast_forward` on diverged histories), and works on bare repositories (omitting `nextToolSuggestions`); conflicts return `result: "conflicts"`, `conflicts[]`, and pre-filled `nextToolSuggestions`
- A `message` that ends up unused (fast-forward or already up to date) is reported in a `notice`; `continue` keeps message lines that start with `#`

---

### `git_rebase` <sub>tool</sub>

- `mode`: `"start"` (default; requires `upstream`, optional `onto`, `plan`, `autosquash`, `rebaseMerges`), `"continue"`, `"skip"`, or `"abort"`
- Declarative `plan` accepts ordered `{ action: "pick" | "reword" | "squash" | "fixup" | "drop", commit, message? }` entries covering every commit in `upstream...HEAD` (exclusive with `autosquash` and `rebaseMerges`); a `squash` without `message` joins the folded messages
- Pins the pre-rebase tip before starting; returns `result`, `head`, `previousHead`, `rewritten`, `step`, `conflicts`, `signed`, `recovery`, and `nextToolSuggestions`

---

### `git_cherry_pick` <sub>tool</sub>

- `mode`: `"start"` (default; requires `commits`, optional `mainline`, `noCommit`, `strategy`, `strategyOption`, `signoff`), `"continue"`, `"skip"`, or `"abort"`
- Returns `result`, `created`, `head`, `previousHead`, `conflicts`, `signed`, `recovery`, and `nextToolSuggestions`; merge commits without `mainline` fail with `mainline_required`

---

### `git_revert` <sub>tool</sub>

- `mode`: `"start"` (default; requires `commits`, optional `mainline`, `noCommit`, `strategy`, `strategyOption`), `"continue"`, `"skip"`, or `"abort"`
- Records inverse commits (`--no-edit`) and returns conflicts or empty reverts structurally with `nextToolSuggestions`

---

### `git_remote` <sub>tool</sub>

- Required `mode` (`"add"` | `"remove"` | `"rename"` | `"set-url"`) and `name`; per-mode fields `url`, `newName`, and `push`
- Local remote URLs obey `GIT_BASE_DIR` containment; embedded credentials are redacted from all outputs

---

### `git_fetch` <sub>tool</sub>

- Optional `remote` (default: the upstream's, else the only configured remote, else `origin`), `all`, `branch`, `prune`, `tags`, `depth`, and `unshallow`; accepts only configured remote names (add new URLs via `git_remote` first)
- Returns `remotes`, `updated` ref changes, and `branch`; classifies network/auth failures as `auth_failed`, `remote_unreachable`, or `repository_not_found`

---

### `git_pull` <sub>tool</sub>

- Optional `remote`, `branch`, and `strategy` (`"ff-only"` default, `"rebase"`, or `"merge"`)
- Refuses diverged histories under `"ff-only"` (`diverged`); captures at-risk files and pre-rebase tips, returning conflicts with `nextToolSuggestions` pointing to `git_merge` or `git_rebase`

---

### `git_push` <sub>tool</sub>

- Optional `remote`, `branch`, `remoteBranch`, `tag` (push or delete a single named tag, including from detached `HEAD`; exclusive with `branch`, `remoteBranch`, `setUpstream: true`, `tags`, and non-delete `force: "with-lease"`), `setUpstream`, `force` (`"none"` | `"with-lease"` | `"always"`), `delete` (exclusive with `tags`), `tags` (`"none"` | `"follow"` | `"all"`), `dryRun`, and `confirmed`
- Force-pushing or deleting a remote branch matching `GIT_PROTECTED_BRANCHES`, force-pushing with `tags`, force-pushing a single `tag` (`force: "always"`), or deleting a remote `tag` requires confirmation unless `dryRun: true`; classifies rejections as `non_fast_forward`, `lease_rejected`, `remote_tag_exists`, or `remote_rejected`

---

### `git_clone` <sub>tool</sub>

- Required `url` (validated schemes only — rejects `ext::` and option-like hosts/paths) and `path` (absolute, or relative to `GIT_BASE_DIR`); optional `branch`, `depth`, `singleBranch`, `bare`, `mirror`, `recurseSubmodules` (default `false`; not with `bare` or `mirror`), and `setWorkingDir` (default `true`)
- Returns `root`, `branch`, `head`, redacted `remote`, `workingDirSet`, up to 3 `recentCommits`, and `submodules` with `recurseSubmodules` (a failed one carries its `error`, and the clone is kept); otherwise a notice names the submodules left empty; pass `depth` for large repositories

---

### `git_init` <sub>tool</sub>

- Required `path` (absolute, or relative to `GIT_BASE_DIR`; parent must exist); optional `initialBranch` (default `main`), `bare`, and `setWorkingDir` (default `true`)
- Safe and idempotent on existing repositories (`reinitialized: true`); returns `root`, `branch`, `bare`, `reinitialized`, and `workingDirSet`

---

### `git_worktree` <sub>tool</sub>

- Required `mode`: `"add"` (`worktreePath`, optional `branch`, `commitish`, `detach`, `lock`), `"remove"` (`worktreePath`, optional `force`), `"move"` (`worktreePath`, `newPath`), or `"prune"` (`dryRun`)
- On `remove` with `force: true`, tracked edits and untracked files in that worktree are captured first while ignored files (build output, `node_modules`, local `.env`) are deleted uncaptured; a worktree holding a nested repository that is not ignored is refused (`nested_repository`); all paths obey `GIT_BASE_DIR`

---

### `git_wrapup_instructions` <sub>tool</sub>

- Optional `createTag` (default `true`); returns the custom file at `GIT_WRAPUP_INSTRUCTIONS_PATH` or the built-in wrap-up acceptance-criteria protocol in `guidance`, merged with live repository `diagnostics` and `nextToolSuggestions`
- Succeeds even when no repository resolves (omits `diagnostics` with a notice); disabled when `GIT_READ_ONLY=true`

---

### `git_changelog_analyze` <sub>tool</sub>

- Required `reviewTypes` (`security`, `features`, `storyline`, `gaps`, `breaking_changes`, `quality`); optional `sinceTag`, `branch`, `maxCommits` 1–1,000 (default `50`), and `maxTags` 1–1,000 (default `25`)
- Returns `guidance`, recent `commits` (with `body`, and `breaking: true` for a `!` subject or `BREAKING CHANGE` footer), `tags`, `branch`, and `nextToolSuggestions`, disclosing truncation when capped

---

### `git://working-directory` <sub>resource</sub>

- Returns `{ root, source }` as `application/json`, or `{ root: null, note }` when no session repository is active
- Private cache scope; updates on every `git_set_working_dir` call

---

### `git_wrapup` <sub>prompt</sub>

- Optional arguments: `changelogPath` (default `CHANGELOG.md`) and `createTag` (`"true"` | `"false"`, completable, default `"true"`; other yes/no spellings are read, and an unclear value fails)
- Returns a step-by-step wrap-up message driving `git_wrapup_instructions`, `git_diff`, `git_add`, `git_commit`, `git_status`, and optionally `git_tag`; omitted when `GIT_READ_ONLY=true`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Git-specific:

- **Three-layer argument safety** — schema validation rejects leading `-` (and leading `+` on branch, tag, and remote names) and unsafe URL schemes; per-subcommand flag allow-lists block dangerous flags (`--upload-pack`, `--config`, `--exec`, `--output`); `--end-of-options` and `--` isolate positional values
- **`GIT_BASE_DIR` containment** — resolves symlinks and Windows junctions with `realpath` before handing any repository, worktree, clone destination, local remote URL, or file path to `git`, throwing `outside_base_dir` on escapes; opt in to `GIT_BASE_DIR_FROM_ROOTS` to take the directories from the client's MCP roots
- **Pinned recovery captures** — destructive operations capture tracked edits, conflict resolutions, at-risk untracked/ignored files, displaced branch tips, tag objects, and dropped stashes under non-expiring `refs/git-mcp-server/recovery/` refs before mutating; if capture fails (`capture_failed`), nothing runs, and an operation that would delete or overwrite files in a nested repository, which no capture can hold, is refused (`nested_repository`)
- **Irreversible-action confirmation** — `git_clean` (`preview: false`), force-pushing or deleting a branch matching `GIT_PROTECTED_BRANCHES`, force-pushing tags (bulk or single-tag `force: "always"`), and deleting remote tags require `confirmed: true` by default, or interactive human approval via MCP elicitation when `GIT_ELICIT_CONFIRMATION=true` (bound to single-use `ctx.state` records)
- **Read-only mode & parallel worktree safety** — `GIT_READ_ONLY=true` exposes only the 9 read tools and disables write tools and `git_wrapup`; writes serialize per working tree with lock-contention retries while reads stay lock-free (`GIT_OPTIONAL_LOCKS=0`), and parallel agents isolate in linked worktrees (`git_worktree add`)
- **Config-driven signing with read-back** — unset `GIT_SIGN_COMMITS` follows git config, `true` signs with unsigned fallback and `signingWarning`, `false` disables signing; `signed` is read back from the created git object rather than assumed from flags

Agent-friendly output:

- **Provenance and redaction** — every tool echoes `resolvedRepo` (`{ root, source }`), diff/log tools echo effective comparisons and filters, and embedded URL credentials are redacted to `REDACTED` across outputs, logs, and errors
- **Structured conflicts and next steps** — merge, rebase, cherry-pick, revert, pull, and stash conflicts return `conflicts[]` (`{ path, kind }`) and pre-filled `nextToolSuggestions` rather than opaque failures
- **Discriminated outputs and disclosed bounds** — typed `result`, `kind`, `type`, and `recovery` fields let callers branch on data; diffs budget on file boundaries (`truncatedFiles`), lists paginate via opaque `cursor` / `nextCursor`, and blame/changelog caps report truncation explicitly
- **Untrusted content fencing** — commit messages, tag bodies, diffs, file contents, and remote hook messages are rendered in code fences, blockquotes, or code spans (a control character in a name or path is C-quoted, as git quotes paths) so repository text stays data

## Getting started

Add it to Claude Code:

```sh
claude mcp add git-mcp-server -- npx -y @cyanheads/git-mcp-server
```

For other clients, add this to your MCP client configuration file:

```json
{
  "mcpServers": {
    "git-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/git-mcp-server"]
    }
  }
}
```

Set `GIT_BASE_DIR` in `env` (or `-e GIT_BASE_DIR=/path/to/repos`) to confine git operations to a single directory tree, `GIT_BASE_DIR=.` with `GIT_BASE_DIR_FROM_ROOTS=true` to confine them to the folders open in a client that sends MCP roots, or `GIT_READ_ONLY=true` for inspection-only sessions. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `GIT_BASE_DIR` | Confine all git operations and paths inside this directory tree (symlinks resolved via `realpath`; relative paths resolve against the launch directory at startup). | unset |
| `GIT_BASE_DIR_FROM_ROOTS` | Opt-in, stdio only. Set `true` to resolve a relative `GIT_BASE_DIR` (such as `.`) against the MCP roots the client sends on each call instead of the launch directory. A client that sends no `file://` root naming a folder has every path refused. | `false` |
| `GIT_SIGN_COMMITS` | Commit and tag signing policy: unset follows git config (`commit.gpgSign`, `tag.gpgSign`, `tag.forceSignAnnotated`, failure throws `signing_failed`); `true` forces signing with unsigned fallback (`signingWarning`); `false` disables signing. | unset |
| `GIT_AUTHOR_NAME` | Override git author name. Aliases: `GIT_USERNAME`, `GIT_USER`. Falls back to git config. | git config |
| `GIT_AUTHOR_EMAIL` | Override git author email. Aliases: `GIT_EMAIL`, `GIT_USER_EMAIL`. Falls back to git config. | git config |
| `GIT_COMMITTER_NAME` | Override git committer name. Falls back to `GIT_USERNAME` / `GIT_USER`, then git config (`GIT_AUTHOR_NAME` does not fill committer). | git config |
| `GIT_COMMITTER_EMAIL` | Override git committer email. Falls back to `GIT_EMAIL` / `GIT_USER_EMAIL`, then git config (`GIT_AUTHOR_EMAIL` does not fill committer). | git config |
| `GIT_WRAPUP_INSTRUCTIONS_PATH` | Path to a custom markdown file returned by `git_wrapup_instructions`. Read once at startup; an unreadable path fails startup. | built-in |
| `GIT_MAX_COMMAND_TIMEOUT_MS` | Per-invocation timeout for git commands, in ms (minimum `1000`). | `60000` |
| `GIT_MAX_BUFFER_SIZE_MB` | Maximum captured stdout buffer per git command, in MiB (`1`–`256`). | `10` |
| `GIT_READ_ONLY` | Set `true` to expose only the 9 read tools and disable `git_wrapup_instructions`, all 20 write tools, and `git_wrapup`. | `false` |
| `GIT_PROTECTED_BRANCHES` | Comma-separated branch glob patterns requiring confirmation for force-push or remote branch deletion. | `main,master,production,prod,develop,dev` |
| `GIT_ELICIT_CONFIRMATION` | Opt-in. Set `true` to confirm `git_clean` (`preview: false`), force-push or delete on a protected branch, force-push with `tags`, single-tag force-push (`force: "always"`), and remote tag deletion through MCP elicitation instead of `confirmed: true`. Requires stateful HTTP sessions when enabled. | `false` |
| `GIT_CLAMP_LIMITS` | A `limit`, `maxBytes`, `maxCommits`, `maxTags`, or `contextLines` above its maximum is reduced to that maximum, and the result says so. Set `false` to reject the call instead. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto` (resolves to `stateful`). Forced to `stateful` when `GIT_ELICIT_CONFIRMATION=true`. | `auto` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `notice`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root. | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Node.js >= 24.0.0](https://nodejs.org/) or [Bun >= 1.4.4](https://bun.sh/), plus `git >= 2.24` on `PATH` (optional features: `git >= 2.36` enables NUL-delimited `worktree list -z`; `git >= 2.38` enables `git_merge` conflict preview via `merge-tree --write-tree`).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/git-mcp-server.git
  cd git-mcp-server && bun install
  cp .env.example .env
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security, packaging
  bun run test       # Vitest real-git test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 127.0.0.1:3010:3010 -v /path/to/repos:/repos -e GIT_BASE_DIR=/repos ghcr.io/cyanheads/git-mcp-server:latest
```

The image ships system `git` on `oven/bun:1.4.4-slim`, defaults to HTTP transport, stateless session mode (`MCP_SESSION_MODE=stateless`), and logs to `/var/log/git-mcp-server`. To run over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-v", "/path/to/repos:/repos", "-e", "MCP_TRANSPORT_TYPE=stdio", "-e", "GIT_BASE_DIR=/repos", "ghcr.io/cyanheads/git-mcp-server:latest"]`. To build locally, `docker build -t git-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

> **Security note:** When running the HTTP container, always set `MCP_AUTH_MODE` (`jwt` or `oauth`) before exposing it beyond loopback and set `GIT_BASE_DIR` to confine operations to the mounted repository volume. Pass `-e MCP_SESSION_MODE=stateful` if you need session-scoped `git_set_working_dir` or are enabling `GIT_ELICIT_CONFIRMATION=true`.

## Upgrading from 2.x

3.0.0 is a ground-up rebuild on `@cyanheads/mcp-ts-core` with breaking changes to tool names, inputs, outputs, and defaults:

- `git_checkout` splits into `git_switch` (branches) and `git_restore` (paths); `git_clear_working_dir` moves to `git_set_working_dir { path: null }`
- All listing operations (`branches`, `tags`, `remotes`, `stashes`, `worktrees`, `recovery`) move into read-only `git_list_refs`
- `GIT_SIGN_COMMITS` now defaults to unset (git config decides), `MCP_HTTP_PORT` defaults to `3010` (was `3015`), `MCP_LOG_LEVEL` defaults to `info` (was `debug`), and `MCP_RESPONSE_FORMAT` / `MCP_RESPONSE_VERBOSITY` / `GIT_PROVIDER` are removed

See [`CHANGELOG.md`](./CHANGELOG.md) and [`docs/design.md`](./docs/design.md#migration-from-2x) for the complete 2.x → 3.0.0 migration table.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers tools, resource, prompt, skill, and services. |
| `src/config` | `GIT_*` env var schema (`server-config.ts`) and dynamic server instructions (`instructions.ts`). |
| `src/services/git` | `GitRunner`, working-directory containment, signing, pinned recovery captures, confirmation gates, operations (`operations/`), and machine-format parsers (`parsers/`). |
| `src/mcp-server/tools` | 30 tool definitions (`definitions/*.tool.ts`), `GIT_READ_ONLY` gating barrel, shared input/output/enrichment schemas (`schemas/`), and `content[]` renderers (`format/`). |
| `src/mcp-server/resources` | `git://working-directory` resource definition. |
| `src/mcp-server/prompts` | `git_wrapup` prompt definition. |
| `skills/git-guide` | Published `git-guide` agent skill served over MCP and shipped in npm, `.mcpb`, and Docker. |
| `tests/` | Real-git unit and integration tests with isolated `GIT_CONFIG_GLOBAL`, mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) / [`AGENTS.md`](./AGENTS.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging and `ctx.state` for session/approval storage
- Preserve three-layer argument safety (schema validation, flag allow-list, `--end-of-options` / `--`) and pinned recovery captures on every mutating path
- Test against real temporary git repositories with isolated `GIT_CONFIG_GLOBAL` — never mock the `git` CLI

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
