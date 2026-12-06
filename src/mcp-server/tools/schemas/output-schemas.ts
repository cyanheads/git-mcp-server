/**
 * @fileoverview Shared Zod output building blocks for `git-mcp-server` tool
 * definitions: recovery captures, conflicts, in-progress sequencer state,
 * compact status counts, commit identities and summaries, signature
 * verification, and per-file diff statistics.
 * @module mcp-server/tools/schemas/output-schemas
 */

import { z } from '@cyanheads/mcp-ts-core';

/** Output schema for a single pinned recovery entry under `refs/git-mcp-server/recovery/`. */
export const RecoveryEntrySchema = z
  .object({
    ref: z.string().describe('Server-owned recovery ref name pinning the captured object.'),
    hash: z.string().describe('Full object SHA of the pinned capture.'),
    kind: z
      .enum(['files', 'tip', 'stash', 'tag'])
      .describe('Kind of state captured (`files`, `tip`, `stash`, or `tag`).'),
    paths: z
      .array(z.string().describe('Captured at-risk untracked or ignored path.'))
      .optional()
      .describe('At-risk untracked or ignored paths included in a files capture.'),
  })
  .describe('Pinned recovery entry created before a destructive operation.');

/** Output schema for a single conflicted file entry. */
export const ConflictEntrySchema = z
  .object({
    path: z.string().describe('Repository-relative path of the conflicted file.'),
    kind: z
      .enum([
        'both-modified',
        'both-added',
        'deleted-by-us',
        'deleted-by-them',
        'added-by-us',
        'added-by-them',
        'both-deleted',
      ])
      .describe('Conflict kind (for example both-modified, both-added, deleted-by-us).'),
  })
  .describe('Conflicted file requiring resolution.');

/** Output schema for an active multi-step sequencer operation. */
export const InProgressOperationSchema = z
  .object({
    kind: z
      .enum(['merge', 'rebase', 'cherry-pick', 'revert'])
      .describe('Sequencer operation currently in progress.'),
    step: z.number().int().min(1).optional().describe('Current step number when known.'),
    total: z.number().int().min(1).optional().describe('Total step count when known.'),
    onto: z.string().optional().describe('Target commit SHA being rebased onto, if applicable.'),
  })
  .describe('Active merge, rebase, cherry-pick, or revert state.');

/** Output schema for compact post-operation working-tree status counts. */
export const StatusCountsSchema = z
  .object({
    branch: z.string().nullable().describe('Current branch name, or null when detached.'),
    isClean: z
      .boolean()
      .describe('True when there are no staged, unstaged, conflicted, or untracked files.'),
    stagedCount: z.number().int().min(0).describe('Number of staged entries.'),
    unstagedCount: z.number().int().min(0).describe('Number of unstaged tracked modifications.'),
    untrackedCount: z.number().int().min(0).describe('Number of untracked files.'),
  })
  .describe('Summary counts of repository state after the operation.');

/** Output schema for commit author or committer metadata. */
export const CommitPersonSchema = z
  .object({
    name: z.string().describe('Person name.'),
    email: z.string().describe('Person email address.'),
    date: z.string().describe('ISO 8601 timestamp.'),
  })
  .describe('Commit author or committer identity.');

/** Output schema for commit or tag cryptographic signature verification details. */
export const SignatureSchema = z
  .object({
    status: z
      .enum([
        'good',
        'bad',
        'unsigned',
        'untrusted',
        'expired',
        'revoked',
        'no-trust-config',
        'unknown',
      ])
      .describe('Normalized signature verification status.'),
    format: z.string().optional().describe('Signature format (for example openpgp, ssh, or x509).'),
    signer: z.string().optional().describe('Signer identity reported by git.'),
    key: z.string().optional().describe('Signing key ID or fingerprint.'),
    detail: z
      .string()
      .optional()
      .describe('Additional verification detail or missing config note.'),
  })
  .describe('Signature verification result.');

/** Output schema for a concise commit summary. */
export const CommitSummarySchema = z
  .object({
    hash: z.string().describe('Full commit SHA.'),
    shortHash: z.string().describe('Abbreviated commit SHA.'),
    subject: z.string().describe('First line of the commit message.'),
    author: CommitPersonSchema.describe('Commit author identity and timestamp.'),
    parents: z.array(z.string().describe('Parent commit SHA.')).describe('Parent commit SHAs.'),
  })
  .describe('Summary metadata for a single commit.');

/** Output schema for per-file diff statistics. */
export const DiffFileStatSchema = z
  .object({
    path: z.string().describe('Repository-relative file path.'),
    from: z.string().optional().describe('Original path when the file was renamed or copied.'),
    change: z
      .enum(['added', 'modified', 'deleted', 'renamed', 'copied', 'type-changed'])
      .describe('Change type.'),
    insertions: z.number().int().min(0).describe('Lines inserted.'),
    deletions: z.number().int().min(0).describe('Lines deleted.'),
    binary: z.boolean().describe('True when git treats the file as binary.'),
    excluded: z
      .boolean()
      .optional()
      .describe('True when omitted from the patch as a generated lock file.'),
    truncated: z
      .boolean()
      .optional()
      .describe('True when omitted from the patch due to maxBytes budget.'),
    unmerged: z
      .boolean()
      .optional()
      .describe(
        "True when the path has an unresolved conflict. Its line counts compare the working tree with HEAD's side of the conflict, and are 0 where git reports no such comparison (a staged diff, a binary file).",
      ),
  })
  .describe('Per-file diff statistics.');
