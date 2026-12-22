/**
 * @fileoverview Commits what a stopped merge, cherry-pick, revert, or rebase
 * left staged. git's own `--continue` assumes a person reviewed the message in
 * an editor and drops every line starting with the comment character; these
 * commits drop only the block git appended (the conflict list, or the check of
 * a merged tag's signature) and store the rest as written.
 *
 * Message files are handled as `latin1` strings, one character per byte. The
 * runner commits in UTF-8, so a file git wrote in another `i18n.commitEncoding`,
 * for a stop begun outside the server, is converted first.
 * @module services/git/operations/sequencer/pending-commit
 */

import { isUtf8 } from 'node:buffer';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { GitRunner } from '../../git-runner.js';
import { readGitDirMarker } from '../../parsers/status.js';
import type { GitHookName, GitRunResult, ResolvedRepo } from '../../types.js';
import { withPrivateTempMessageFile } from '../commit-message.js';
import { resolveRefSha } from '../ref-resolution.js';
import { COMMIT_HOOKS } from './stopped-by-hook.js';

/** git writes this after the comment character to mark where `commit.cleanup=scissors` cuts. */
const CUT_LINE = '------------------------ >8 ------------------------';

/** First line of the hint `git merge` shows a person editing its message. */
const MERGE_EDITOR_HINT = 'Please enter a commit message to explain why this merge is necessary,';

const TAG_SIGNATURE_RE =
  /^-----BEGIN (?:PGP SIGNATURE|PGP MESSAGE|SSH SIGNATURE|SIGNED MESSAGE)-----$/m;

/** git reads `core.commentString` from 2.45 on and ignores it before. */
const COMMENT_STRING_MINOR = 45;

/** Reads a file as `latin1`, or `undefined` when it does not exist. */
async function readBytesIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'latin1');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Runs a read-only git command and returns its stdout as `latin1`, byte for byte. */
export async function readOutputBytes(
  root: string,
  args: readonly string[],
  runner: GitRunner,
  ctx: Context,
  configOverrides: Readonly<Record<string, string>> = {},
): Promise<string> {
  const chunks: Buffer[] = [];
  await runner.exec(
    args,
    {
      cwd: root,
      configOverrides,
      onStdoutChunk: (chunk) => {
        chunks.push(chunk);
        return false;
      },
    },
    ctx,
  );
  return Buffer.concat(chunks).toString('latin1');
}

/** How git writes a pending message in this repository. */
interface PendingMessageFormat {
  /** What comment lines start with, as `latin1`. */
  comment: string;
  /** The user's `i18n.commitEncoding`, when set. */
  encoding: string | undefined;
}

async function readPendingMessageFormat(
  root: string,
  runner: GitRunner,
  ctx: Context,
): Promise<PendingMessageFormat> {
  const res = await runner.exec(
    ['config', '-z', '--get-regexp', '^(core\\.comment(char|string)|i18n\\.commitencoding)$'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  const { major, minor } = runner.getVersion();
  const readsCommentString = major > 2 || minor >= COMMENT_STRING_MINOR;
  const comments: string[] = [];
  const encodings: string[] = [];
  for (const entry of res.stdout.split('\0')) {
    const [key = '', value = ''] = entry.split('\n', 2);
    if (key === 'i18n.commitencoding') encodings.push(value);
    // The two comment keys set one value, so the last entry of either wins.
    else if (key === 'core.commentchar' || (key === 'core.commentstring' && readsCommentString)) {
      comments.push(value);
    }
  }
  const comment = comments.at(-1);
  return {
    // `auto` picks a character only inside `git commit`; what the sequencer and merge append uses `#`.
    comment:
      comment === undefined || comment.toLowerCase() === 'auto'
        ? '#'
        : Buffer.from(comment, 'utf8').toString('latin1'),
    // The last entry is the runner's own UTF-8 pin.
    encoding: encodings.at(-2),
  };
}

/**
 * Converts a pending message to UTF-8 from the user's commit encoding. A stop
 * the server began holds UTF-8 already. An encoding this runtime does not know
 * is left as it is.
 */
function toUtf8Message(pending: string, encoding: string | undefined): string {
  const bytes = Buffer.from(pending, 'latin1');
  if (encoding === undefined || isUtf8(bytes)) return pending;
  try {
    return Buffer.from(new TextDecoder(encoding).decode(bytes), 'utf8').toString('latin1');
  } catch (error) {
    if (error instanceof RangeError) return pending;
    throw error;
  }
}

/** Files a stopped rebase keeps messages and author names in, for its own `--continue` to commit from. */
const REBASE_PENDING_FILES = [
  'MERGE_MSG',
  'rebase-merge/author-script',
  'rebase-merge/message',
  'rebase-merge/message-fixup',
  'rebase-merge/message-squash',
  'rebase-apply/author-script',
  'rebase-apply/final-commit',
];

/**
 * Config for a `git rebase --continue` or `--skip` whose pending files are not
 * UTF-8: the user's commit encoding, which git wrote them in, in place of the
 * runner's pin. Empty for a stop the server began.
 */
export async function readPendingRebaseEncoding(
  repo: ResolvedRepo,
  runner: GitRunner,
  ctx: Context,
): Promise<Record<string, string>> {
  const pending = await Promise.all(
    REBASE_PENDING_FILES.map((file) => readBytesIfExists(path.join(repo.gitDir, file))),
  );
  if (pending.every((bytes = '') => isUtf8(Buffer.from(bytes, 'latin1')))) return {};
  const { encoding } = await readPendingMessageFormat(repo.root, runner, ctx);
  return encoding === undefined ? {} : { 'i18n.commitEncoding': encoding };
}

/**
 * Removes the comment block git appended to a pending message: the conflict
 * list, or the hint for a person editing a merge message, each with the cut
 * line above it under `commit.cleanup=scissors`. The block is the last thing in
 * the file, so any other comment line stays, trailing ones included.
 */
export function stripAppendedComments(message: string, comment: string): string {
  const lines = message.split('\n');
  let end = lines.length;
  while (end > 0 && lines[end - 1]?.trim() === '') end -= 1;

  let headerIdx: number | undefined;
  for (let i = end - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? '';
    if (!line.startsWith(comment)) break;
    if (headerIdx === undefined) {
      const isConflictList =
        line === `${comment} Conflicts:` && lines[i + 1]?.startsWith(`${comment}\t`);
      if (isConflictList || line === `${comment} ${MERGE_EDITOR_HINT}`) headerIdx = i;
    } else if (line === `${comment} ${CUT_LINE}`) {
      headerIdx = i;
      break;
    }
  }
  return headerIdx === undefined ? message : `${lines.slice(0, headerIdx).join('\n')}\n`;
}

/**
 * Removes the commented signature check git adds under the message of a signed
 * tag it merges. `tagObject` is the raw tag, whose own message precedes the
 * block, so comment lines in that message stay.
 */
export function stripTagSignatureCheck(
  message: string,
  comment: string,
  tagObject: string,
): string {
  const tagMessageStart = tagObject.indexOf('\n\n') + 2;
  const signatureStart = tagObject.search(TAG_SIGNATURE_RE);
  if (signatureStart < tagMessageStart) return message;

  const tagMessage = tagObject.slice(tagMessageStart, signatureStart);
  const at = message.indexOf(`\n\n${tagMessage}\n${comment}`);
  if (at === -1) return message;
  const checkStart = at + 2 + tagMessage.length + 1;
  const rest = message.slice(checkStart).split('\n');
  const checkEnd = rest.findIndex((line) => !line.startsWith(comment));
  return message.slice(0, checkStart) + (checkEnd === -1 ? '' : rest.slice(checkEnd).join('\n'));
}

/**
 * Strips `pending`, looking only past `source` when it starts with that commit's
 * message: git appends after it, and the message itself can end in a conflict
 * list left by an earlier commit.
 */
function stripPendingMessage(pending: string, comment: string, source: string): string {
  const kept = source.trim();
  return pending.startsWith(kept)
    ? kept + stripAppendedComments(pending.slice(kept.length), comment)
    : stripAppendedComments(pending, comment);
}

/** Reads the message of `rev` as git writes it to a pending message file. */
function readCommitMessage(
  root: string,
  rev: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string> {
  return readOutputBytes(root, ['show', '-s', '--format=%B', '--end-of-options', rev], runner, ctx);
}

/** Reads the annotated tag an in-progress merge is merging, or `undefined` when it merges a commit. */
async function readMergedTag(
  repo: ResolvedRepo,
  runner: GitRunner,
  ctx: Context,
): Promise<string | undefined> {
  const mergeHead = await readGitDirMarker(repo.gitDir, 'MERGE_HEAD');
  // An octopus merge lists several heads, one per line, and its message no single tag's.
  if (mergeHead === null || mergeHead.includes('\n')) return undefined;
  const typeRes = await runner.exec(
    ['cat-file', '-t', '--end-of-options', mergeHead],
    { cwd: repo.root },
    ctx,
  );
  if (typeRes.stdout.trim() !== 'tag') return undefined;
  return await readOutputBytes(
    repo.root,
    ['cat-file', 'tag', '--end-of-options', mergeHead],
    runner,
    ctx,
  );
}

/**
 * Commits a stopped merge, cherry-pick, or revert from `MERGE_MSG`, running the
 * hooks its `--continue` runs. git reads the stripped message from `MERGE_MSG`
 * itself, so `prepare-commit-msg` still sees the `merge` source. A failed
 * commit gets the file back as git wrote it, and the operation stays in
 * progress. With no `MERGE_MSG`, git refuses the empty message.
 */
export async function commitFromMergeMessage(
  repo: ResolvedRepo,
  commit: {
    allowNonZeroExit: readonly number[];
    /** See `GitRunOptions.blockingHooks`. */
    blockingHooks: readonly GitHookName[];
    configOverrides?: Readonly<Record<string, string>>;
    flags?: readonly string[];
    /** The commit being replayed, whose message starts the pending one. */
    source?: 'CHERRY_PICK_HEAD';
  },
  runner: GitRunner,
  ctx: Context,
): Promise<GitRunResult> {
  const { allowNonZeroExit, blockingHooks, configOverrides, flags = [] } = commit;
  const runCommit = () =>
    runner.exec(
      ['commit', '--no-edit', '--cleanup=whitespace', ...flags],
      {
        cwd: repo.root,
        isWrite: true,
        allowNonZeroExit,
        blockingHooks,
        ...(configOverrides !== undefined ? { configOverrides } : {}),
      },
      ctx,
    );
  const messagePath = path.join(repo.gitDir, 'MERGE_MSG');
  const pending = await readBytesIfExists(messagePath);
  if (pending === undefined) return await runCommit();

  const { comment, encoding } = await readPendingMessageFormat(repo.root, runner, ctx);
  const source =
    commit.source !== undefined
      ? await readCommitMessage(repo.root, commit.source, runner, ctx)
      : '';
  let message = stripPendingMessage(toUtf8Message(pending, encoding), comment, source);
  // Only a merge of a tag has this title; MERGE_HEAD names the tag itself when it is annotated.
  if (commit.source === undefined && message.startsWith("Merge tag '")) {
    const tagObject = await readMergedTag(repo, runner, ctx);
    if (tagObject !== undefined) message = stripTagSignatureCheck(message, comment, tagObject);
  }

  let committed = false;
  await fs.writeFile(messagePath, message, 'latin1');
  try {
    const res = await runCommit();
    committed = res.exitCode === 0;
    return res;
  } finally {
    if (!committed) await restoreMergeMessage(messagePath, pending);
  }
}

/** Puts `pending` back, unless a commit that finished late already removed the file. */
async function restoreMergeMessage(messagePath: string, pending: string): Promise<void> {
  try {
    // `r+` never creates the file, and never shortens it: a message converted to UTF-8 can be the longer one.
    await using file = await fs.open(messagePath, 'r+');
    await file.truncate();
    await file.writeFile(pending, 'latin1');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Whether `rebase-merge/<name>` exists; git marks some options with an empty file. */
async function hasRebaseMarker(gitDir: string, name: string): Promise<boolean> {
  return (await readBytesIfExists(path.join(gitDir, 'rebase-merge', name))) !== undefined;
}

/**
 * Names, inside `rebase-merge/`, the pick `commitStoppedPick` is committing and
 * the HEAD it builds on, so a continue interrupted after that commit can be
 * told from one that found nothing to commit.
 */
const COMMITTING_MARKER = 'rebase-merge/git-mcp-server-committing';

/** Whether an interrupted `commitStoppedPick` already committed the pick the rebase is stopped on. */
export async function isStoppedPickCommitted(repo: ResolvedRepo, ctx: Context): Promise<boolean> {
  const [marker, stoppedSha] = await Promise.all([
    readGitDirMarker(repo.gitDir, COMMITTING_MARKER),
    readGitDirMarker(repo.gitDir, 'rebase-merge/stopped-sha'),
  ]);
  if (marker === null) return false;
  return marker === `${stoppedSha} ${await resolveRefSha(repo.root, 'HEAD^', ctx)}`;
}

/**
 * Commits the pick a rebase stopped on, on top of `head`, the way
 * `git rebase --continue` does: original author and author date, `--no-verify`,
 * and the signing choice the rebase started with. Returns `undefined`, with
 * nothing run, for a stop only git's own `--continue` can finish: a fold or an
 * `edit` (it amends), an `exec` or `break` (it refuses the staged changes), a
 * rebase given its own date options, or the `apply` backend, which keeps
 * comment lines anyway.
 */
export async function commitStoppedPick(
  repo: ResolvedRepo,
  head: string,
  runner: GitRunner,
  ctx: Context,
): Promise<GitRunResult | undefined> {
  const { gitDir, root } = repo;
  const [pending, stoppedSha, signOption, ...gitOnly] = await Promise.all([
    readBytesIfExists(path.join(gitDir, 'rebase-merge', 'message')),
    readGitDirMarker(gitDir, 'rebase-merge/stopped-sha'),
    readGitDirMarker(gitDir, 'rebase-merge/gpg_sign_opt'),
    hasRebaseMarker(gitDir, 'amend'),
    hasRebaseMarker(gitDir, 'ignore_date'),
    hasRebaseMarker(gitDir, 'cdate_is_adate'),
  ]);
  if (pending === undefined || stoppedSha === null || gitOnly.includes(true)) return undefined;

  const [{ comment, encoding }, source, authorRes] = await Promise.all([
    readPendingMessageFormat(root, runner, ctx),
    readCommitMessage(root, 'REBASE_HEAD', runner, ctx),
    runner.exec(
      ['show', '-s', '--date=raw', '--format=%an%x00%ae%x00%ad', '--end-of-options', 'REBASE_HEAD'],
      { cwd: root },
      ctx,
    ),
  ]);
  const [authorName = '', authorEmail = '', authorDate = ''] = authorRes.stdout
    .trimEnd()
    .split('\0');
  const message = stripPendingMessage(toUtf8Message(pending, encoding), comment, source);
  // `-S` or `-S<key id>`, written only for a rebase that signs.
  const signingFlag = signOption?.startsWith('-S')
    ? signOption.length > 2
      ? `--gpg-sign=${signOption.slice(2)}`
      : '--gpg-sign'
    : '--no-gpg-sign';

  const markerPath = path.join(gitDir, COMMITTING_MARKER);
  await fs.writeFile(markerPath, `${stoppedSha} ${head}`);
  const res = await withPrivateTempMessageFile(Buffer.from(message, 'latin1'), (messagePath) =>
    runner.exec(
      ['commit', '--no-verify', '--cleanup=whitespace', signingFlag, '-F', messagePath],
      {
        cwd: root,
        isWrite: true,
        allowNonZeroExit: [1, 128],
        blockingHooks: COMMIT_HOOKS,
        env: {
          GIT_AUTHOR_NAME: authorName,
          GIT_AUTHOR_EMAIL: authorEmail,
          GIT_AUTHOR_DATE: `@${authorDate}`,
          GIT_REFLOG_ACTION: 'rebase (continue)',
        },
      },
      ctx,
    ),
  );
  if (res.exitCode !== 0) await fs.rm(markerPath, { force: true });
  return res;
}
