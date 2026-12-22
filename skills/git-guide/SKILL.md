---
name: git-guide
description: Multi-hop workflows, safety gates, and recovery paths for git_* tools — parallel worktree isolation, conflict resolution, recovery capture restoration, declarative rebase plans, protected-branch and tag pushes, clean confirmations, and wrap-up/changelog audits.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.2.1"
---

## Scope

Local git repositories via the system `git` binary (≥ 2.24); no remote hosting API (GitHub PRs, issues, CI) is wrapped. Remote hosts are reached only through git transports (`git_fetch`, `git_pull`, `git_push`, `git_clone`) using the host environment's credentials. Pair with a separate hosting or filesystem tool when editing files or managing pull requests.

## Identifiers

- **Repository root:** Normalized absolute path returned by `git_set_working_dir`, `git_clone`, `git_init`, and every tool's `resolvedRepo` enrichment.
- **Commit / object SHAs:** Full 40- or 64-character hex hashes from `git_log`, `git_reflog`, `git_status`, or `git_list_refs`.
- **Refs, remotes, stashes, worktrees:** Authoritative names and selectors (`stash@{n}`, branch/tag names, remote names, worktree paths) come from `git_list_refs`.
- **Recovery capture hashes:** Pinned under `refs/git-mcp-server/recovery/` and listed newest-first by `git_list_refs` in recovery mode, or returned directly in a destructive tool's `recovery` array.
- **Pagination cursors:** Opaque `nextCursor` strings from `git_log` (pinned to the commits the first page resolved, both ends of a range), `git_reflog`, and `git_list_refs`.

## Gates

- **Parallel worktree isolation:** Subagents sharing one MCP connection share one session repository, and concurrent writers in one working tree share its index and `HEAD`. Before starting parallel branch work, create a dedicated worktree with `git_worktree` and pass its absolute path explicitly on every tool call instead of calling `git_set_working_dir`.
- **Preview before irreversible removal:** Before removing untracked files, run `git_clean` in preview mode to inspect the exact file list, then obtain explicit confirmation before running with preview disabled.
- **Protected-branch and tag push confirmation:** Force-pushing or deleting a remote branch matching `GIT_PROTECTED_BRANCHES`, any bulk force-push that includes tags, or force-pushing or deleting a single named remote tag fails until confirmed (via argument or human elicitation when `GIT_ELICIT_CONFIRMATION=true`, unless dry-run). Inspect divergence with `git_fetch` and `git_log` first; prefer lease-checked force pushes on branches (lease checks are branch-only; overwriting a remote tag requires unconditional force).
- **Validate rebase plan against live range:** A declarative `git_rebase` plan must cover the exact commit set git would place in its interactive todo list (excluding already-upstream cherry-picked commits). Read `git_log` over the upstream-to-HEAD range before assembling the plan.
- **Stop on unresolved conflicts:** Never call `continue` on a sequencer tool until every path in `conflicts` has been edited to remove markers and staged via `git_add`.
- **Respect `GIT_READ_ONLY`:** In read-only deployments only nine read tools are registered (`git_wrapup_instructions` and all write tools are disabled); inspect with `git_set_working_dir`, `git_status`, `git_diff`, `git_log`, `git_show`, `git_blame`, `git_reflog`, `git_list_refs`, and `git_changelog_analyze`.

- **Failing git hooks:** A failed `post-checkout` hook comes back as a success with a notice. After `hook_rejected`, follow the hint before retrying, since files may already have changed.

## Core chain

1. Orient: `git_status` (branch, changes, stash count, active sequencer operation) and `git_list_refs` (branches, tags, remotes, worktrees).
2. Inspect: `git_diff` (if `truncatedFiles` is non-empty, follow the call the notice names) and `git_log` / `git_show` (use `startLine`/`endLine` to slice large blobs past the byte budget) / `git_blame`.
3. Stage & commit: `git_add` (paths or unified-diff hunks) → `git_commit` (returning post-state counts and verified `signed` flag).

## Workflows

### Resolving merge, rebase, cherry-pick, or revert conflicts

1. Any conflicted sequencer call, `git_pull`, or `git_stash` pop/apply returns `conflicts` and pre-filled `nextToolSuggestions` rather than failing.
2. Inspect conflict markers with `git_diff` scoped to the conflicted paths, edit the files with your file tools, then stage them with `git_add`.
3. Follow `nextToolSuggestions`: usually the owner tool (`git_merge`, `git_rebase`, `git_cherry_pick`, or `git_revert`) in `continue` mode, or `abort` mode to restore pre-operation state (captured first). When git records no operation to continue (a conflicted squash merge, or a single `noCommit` cherry-pick or revert), conclude with `git_commit` or back out with `git_reset` in merge mode. For a conflicted `git_stash` pop/apply, back out with `git_reset` in merge mode; the stash entry stays in the stash list.

### Restoring a recovery capture

Destructive operations (`git_reset`, `git_restore`, sequencer `abort` and `skip`, `git_branch` delete/force, `git_tag` delete/force, `git_stash` drop/clear, forced `git_worktree` remove, `git_stash` push, or overwrites of at-risk untracked/ignored files) pin a non-expiring capture under `refs/git-mcp-server/recovery/` before mutating. List captures with `git_list_refs` in recovery mode (optionally filtered by tool), then restore by capture kind:

- **Files capture:** `git_restore` targeting the working tree with the capture hash as source (the capture's second parent holds the index tree).
- **Tip capture:** `git_branch` create from the capture hash, or `git_reset` hard to it.
- **Tag capture:** `git_tag` create pointing at the capture hash.
- **Stash capture:** `git_stash` apply using the capture hash.

Note: ignored files inside a removed worktree are not captured, and an ignored nested repository there is deleted with them. Nested repositories are never captured: any other call that would delete or overwrite files in one fails with `nested_repository`, so move the directories in `data.paths` out of the way (or delete them if unneeded) and retry.

A fresh `git_clone` leaves submodules empty and names them in its notice; pass `recurseSubmodules: true` when their files are needed.

### Declarative interactive rebase

1. Confirm a clean working tree with `git_status` and inspect commits since upstream with `git_log`.
2. Call `git_rebase` with the upstream ref and an ordered `plan` (`pick`, `reword`, `squash`, `fixup`, `drop`) covering every commit in the range.
3. If conflicts pause the rebase, resolve and stage them, then call `git_rebase` in `continue` mode (or `abort` to restore the captured pre-rebase tip). A `result: "empty"` stop means upstream already has that commit's change: call `skip` mode.

### Session wrap-up and changelog audit

1. Call `git_wrapup_instructions` to load the active acceptance-criteria protocol and live repository diagnostics.
2. Review working-tree (with untracked) and staged diffs via `git_diff`; for release history audits, call `git_changelog_analyze` with the relevant review types and read the changelog file with your file tools.
3. Land atomic Conventional Commits with `git_commit`, verify clean with `git_status`, and create the annotated tag with `git_tag` unless tagging is deferred.
