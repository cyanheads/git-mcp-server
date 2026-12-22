/**
 * @fileoverview Shared TypeScript domain interfaces for `git-mcp-server`
 * services, parsers, and tools.
 * @module services/git/types
 */

/** Version metadata probed from `git --version` at startup. */
export interface GitVersionInfo {
  hasMergeTreeWriteTree: boolean;
  hasWorktreeNullSep: boolean;
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

/** Source that resolved the repository for a tool or resource call. */
export type RepoResolutionSource = 'argument' | 'session' | 'client-root' | 'launch-directory';

/** Normalized repository target resolved for a git operation. */
export interface ResolvedRepo {
  bare: boolean;
  gitDir: string;
  root: string;
  source: RepoResolutionSource;
}

/** Normalized change type reported by status and diff commands. */
export type FileChangeKind =
  'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type-changed';

/** A single staged or unstaged entry from `git status --porcelain=v2`. */
export interface StatusEntry {
  change: FileChangeKind;
  from?: string;
  path: string;
}

/** Conflict classification derived from porcelain v2 unmerged XY codes. */
export type ConflictKind =
  | 'both-modified'
  | 'both-added'
  | 'deleted-by-us'
  | 'deleted-by-them'
  | 'added-by-us'
  | 'added-by-them'
  | 'both-deleted';

/** A single conflicted path reported by status or sequencer operations. */
export interface ConflictEntry {
  kind: ConflictKind;
  path: string;
}

/** Kind of multi-step sequencer operation currently active in the repository. */
export type InProgressOperationKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

/** Active sequencer state detected from git-dir marker files. */
export interface InProgressOperation {
  kind: InProgressOperationKind;
  onto?: string;
  step?: number;
  total?: number;
}

/** Parsed repository status from `git status --porcelain=v2 --branch -z`. */
export interface GitStatusResult {
  ahead?: number;
  behind?: number;
  branch: string | null;
  conflicts: ConflictEntry[];
  head: string | null;
  isClean: boolean;
  operation?: InProgressOperation;
  staged: StatusEntry[];
  stashCount: number;
  /** Names the directories git could not read, whose changes this status may leave out. */
  unreadNotice?: string;
  unstaged: StatusEntry[];
  untracked: string[];
  upstream?: string;
  upstreamGone?: boolean;
}

/** Per-file diff statistics merged from `--numstat` and `--name-status`. */
export interface DiffFileStat {
  binary: boolean;
  change: FileChangeKind;
  deletions: number;
  excluded?: boolean;
  from?: string;
  insertions: number;
  path: string;
  truncated?: boolean;
  unmerged?: boolean;
}

/** Aggregate file and line totals across a diff. */
export interface DiffTotals {
  deletions: number;
  files: number;
  insertions: number;
}

/** Parsed diff output with file stats, optional budgeted patch, and truncation metadata. */
export interface DiffResult {
  files: DiffFileStat[];
  patch?: string;
  totals: DiffTotals;
  truncatedFiles?: string[];
}

/** Verification status for a GPG or SSH commit/tag signature. */
export type SignatureStatus =
  'good' | 'bad' | 'unsigned' | 'untrusted' | 'expired' | 'revoked' | 'no-trust-config' | 'unknown';

/** Parsed commit or tag signature verification details. */
export interface SignatureInfo {
  detail?: string;
  format?: string;
  key?: string;
  signer?: string;
  status: SignatureStatus;
}

/** Author or committer identity with ISO 8601 timestamp. */
export interface CommitPerson {
  date: string;
  email: string;
  name: string;
}

/** Parsed commit entry from `git log` or `git show`. */
export interface LogCommit {
  author: CommitPerson;
  body?: string;
  committer?: CommitPerson;
  hash: string;
  parents: string[];
  patch?: string;
  refs?: string[];
  shortHash: string;
  signature?: SignatureInfo;
  stat?: DiffFileStat[];
  subject: string;
}

/** Deduplicated commit metadata emitted by `git blame --porcelain`. */
export interface BlameCommit {
  author: string;
  authorEmail: string;
  date: string;
  hash: string;
  shortHash: string;
  summary: string;
}

/** A single attributed source line from `git blame --porcelain`. */
export interface BlameLine {
  content: string;
  hash: string;
  line: number;
}

/** Complete parsed output from `git blame --porcelain`. */
export interface BlameResult {
  commits: BlameCommit[];
  lines: BlameLine[];
  range: {
    end: number;
    start: number;
  };
}

/** A single parsed entry from `git reflog`. */
export interface ReflogEntry {
  action: string;
  date: string;
  hash: string;
  message: string;
  selector: string;
  shortHash: string;
}

/** Branch reference returned by `git_list_refs { kind: 'branches' }`. */
export interface BranchRef {
  ahead?: number;
  behind?: number;
  current: boolean;
  date: string;
  head: string;
  name: string;
  remote?: string;
  subject: string;
  upstream?: string;
  upstreamGone?: boolean;
}

/** Tag reference returned by `git_list_refs { kind: 'tags' }`. */
export interface TagRef {
  annotated: boolean;
  body?: string;
  date?: string;
  name: string;
  subject?: string;
  tagger?: string;
  target: string;
  targetType: string;
}

/** Configured git remote with redacted URLs. */
export interface RemoteRef {
  fetchUrl: string;
  name: string;
  pushUrl: string;
}

/** Stash entry returned by `git_list_refs { kind: 'stashes' }`. */
export interface StashRef {
  branch: string;
  date: string;
  hash: string;
  message: string;
  selector: string;
}

/** Worktree entry parsed from `git worktree list --porcelain`. */
export interface WorktreeRef {
  bare: boolean;
  branch?: string;
  current: boolean;
  detached: boolean;
  head: string;
  locked: boolean;
  lockReason?: string;
  path: string;
  prunable: boolean;
}

/** Category of pinned recovery object under `refs/git-mcp-server/recovery/`. */
export type RecoveryKind = 'files' | 'tip' | 'stash' | 'tag';

/** Listed recovery capture reference from `git_list_refs { kind: 'recovery' }`. */
export interface RecoveryRef {
  date: string;
  hash: string;
  kind: RecoveryKind;
  ref: string;
  subject: string;
  tool: string;
}

/** Recovery pin returned on destructive tool results. */
export interface RecoveryEntry {
  hash: string;
  kind: RecoveryKind;
  paths?: string[];
  ref: string;
}

/** Outcome for a single ref pushed via `git push --porcelain`. */
export type PushUpdateResult =
  'new' | 'fast-forward' | 'forced' | 'deleted' | 'up-to-date' | 'rejected';

/** Per-ref push outcome parsed from `git push --porcelain`. */
export interface PushUpdate {
  from?: string;
  localRef?: string;
  reason?: string;
  remoteRef: string;
  result: PushUpdateResult;
  to?: string;
}

/** Result of a non-mutating `git merge-tree --write-tree --name-only -z` preview. */
export interface MergeTreePreview {
  conflicts: string[];
  treeHash?: string;
  wouldConflict: boolean;
}

/** Result of `git clean` preview or removal. */
export interface CleanResult {
  directories: string[];
  files: string[];
  preview: boolean;
}

/**
 * Orientation snapshot returned by `git_set_working_dir` and behind
 * `git_wrapup_instructions` diagnostics. The status-derived fields (branch,
 * head, tracking, counts, operation) are all absent when the status read failed.
 */
export interface RepoSnapshot {
  ahead?: number;
  behind?: number;
  branch?: string | null;
  conflictCount?: number;
  head?: string | null;
  isClean?: boolean;
  operation?: InProgressOperation;
  recentCommits: Array<{
    author: string;
    date: string;
    hash: string;
    shortHash: string;
    subject: string;
  }>;
  recentTags: Array<{
    date?: string;
    name: string;
    subject?: string;
  }>;
  remotes: Array<{
    fetchUrl: string;
    name: string;
  }>;
  stagedCount?: number;
  unstagedCount?: number;
  untrackedCount?: number;
  upstream?: string;
}

/** Hooks whose failure can make a git command the server runs exit non-zero. */
export type GitHookName =
  | 'applypatch-msg'
  | 'commit-msg'
  | 'post-checkout'
  | 'pre-applypatch'
  | 'pre-commit'
  | 'pre-push'
  | 'pre-rebase'
  | 'prepare-commit-msg'
  | 'reference-transaction';

/** A hook that exited non-zero. */
export interface FailedHook {
  /** The argv of the git process that ran the hook: the command itself, or one it started. */
  command: readonly string[];
  /** Above 128 when a signal ended the hook, -1 when it could not be started. */
  exitCode: number;
  name: GitHookName;
  /** Whether a git process the command started ran the hook, such as the push of a submodule. */
  nested: boolean;
}

/** What git's own trace says about the hooks of a failed command. */
export interface HookTrace {
  /** The last hook failure of each git process that had one. */
  failed: FailedHook[];
  /** Whether the same command, run again by git per remote, also failed somewhere without a hook. */
  otherFailures: boolean;
}

/** Execution options for `GitRunner.exec`. */
export interface GitRunOptions {
  allowNonZeroExit?: readonly number[];
  /**
   * Hooks that can fail this command. When one does, the call resolves with
   * `hookTrace` set, whatever the exit code, and is not retried for a lock its
   * output mentions: the command may have finished before the hook ran.
   */
  blockingHooks?: readonly GitHookName[];
  /**
   * Config set for this invocation only, passed as `git -c key=value` ahead of
   * the subcommand (and inherited by any git process it starts). Server-supplied
   * keys and values only: no tool input may reach either, except a ref name as
   * the `refs/heads/<name>` value of a `branch.<probe>.merge` lookup, which git
   * only matches against fetch refspecs.
   */
  configOverrides?: Readonly<Record<string, string>>;
  cwd?: string;
  env?: Record<string, string | undefined>;
  isWrite?: boolean;
  /**
   * Stream stdout chunks directly to a consumer instead of buffering into
   * `result.stdout` (bypassing `GIT_MAX_BUFFER_SIZE_MB`). Returning `true`
   * stops the child early and resolves with exit code 0 and `stdoutTruncated: true`.
   */
  onStdoutChunk?: (chunk: Buffer) => boolean | undefined;
  stdin?: Buffer | string;
  /**
   * Read at most this many stdout bytes. Longer output stops the child and
   * resolves with that prefix (cut back to a whole UTF-8 character), exit code
   * 0, and `stdoutTruncated: true`. The `GIT_MAX_BUFFER_SIZE_MB` cap still
   * throws first when it is the smaller of the two.
   */
  stdoutLimitBytes?: number;
  timeoutMs?: number;
}

/** Captured process output from a `git` invocation. */
export interface GitRunResult {
  exitCode: number;
  /** Present when the command failed and one of `blockingHooks` did too. */
  hookTrace?: HookTrace;
  stderr: string;
  stdout: string;
  /** Present when `stdoutLimitBytes` or `onStdoutChunk` cut the output short. */
  stdoutTruncated?: true;
}
