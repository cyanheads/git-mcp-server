/**
 * @fileoverview Shared Zod input/output schemas and Markdown formatting helpers
 * for `git-mcp-server` tool definitions. Enforces leading-dash / leading-plus /
 * `ext::` argument safety without regex lookarounds, form-client blank-string
 * normalization, and safe fencing/escaping of third-party repository content.
 * @module mcp-server/tools/schemas/common
 */

import path from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';

/** Checks whether a string contains ASCII control characters (0x00–0x1F or 0x7F). */
function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Checks whether a string contains any ASCII whitespace character. */
function hasWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps an optional string-backed schema so blank / whitespace-only strings
 * from form-based clients normalize to `undefined`. Attach `.describe()` on
 * the outer returned schema (never inside the wrapped schema).
 */
export function optionalNonBlank<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    schema.optional(),
  );
}

/**
 * Positive integer schema using `.int().min(1)` (never `.positive()`, which
 * emits Draft-7-only numeric `exclusiveMinimum: 0`).
 */
export function positiveIntSchema(max?: number) {
  const base = z.number().int().min(1);
  return max !== undefined ? base.max(max) : base;
}

/** Non-negative integer schema using `.int().min(0)`. */
export function nonNegativeIntSchema(max?: number) {
  const base = z.number().int().min(0);
  return max !== undefined ? base.max(max) : base;
}

/** Required non-empty positional string rejecting leading `-` and NUL bytes. */
export const safePositionalString = z
  .string()
  .trim()
  .min(1, 'Value must not be empty.')
  .refine((v) => !v.startsWith('-'), 'Value must not start with "-".')
  .refine((v) => !v.includes('\0'), 'Value must not contain NUL bytes.');

/** Git ref or revision range rejecting leading `-`, NUL, and ASCII control chars. */
export const safeRefSchema = z
  .string()
  .trim()
  .min(1, 'Reference must not be empty.')
  .refine((v) => !v.startsWith('-'), 'Reference must not start with "-".')
  .refine((v) => !hasAsciiControlChar(v), 'Reference must not contain control characters.');

/** Git branch or tag name rejecting leading `-`, leading `+`, whitespace, and control chars. */
export const safeBranchOrTagNameSchema = z
  .string()
  .trim()
  .min(1, 'Name must not be empty.')
  .refine((v) => !v.startsWith('-'), 'Name must not start with "-".')
  .refine((v) => !v.startsWith('+'), 'Name must not start with "+".')
  .refine((v) => !hasAsciiControlChar(v), 'Name must not contain control characters.')
  .refine((v) => !hasWhitespace(v), 'Name must not contain whitespace.');

/** Git remote name rejecting leading `-`, leading `+`, whitespace, and control chars. */
export const safeRemoteNameSchema = z
  .string()
  .trim()
  .min(1, 'Remote name must not be empty.')
  .refine((v) => !v.startsWith('-'), 'Remote name must not start with "-".')
  .refine((v) => !v.startsWith('+'), 'Remote name must not start with "+".')
  .refine((v) => !hasAsciiControlChar(v), 'Remote name must not contain control characters.')
  .refine((v) => !hasWhitespace(v), 'Remote name must not contain whitespace.');

/** Filesystem path or pathspec rejecting leading `-` and ASCII control characters. */
export const safePathSchema = z
  .string()
  .trim()
  .min(1, 'Path must not be empty.')
  .refine(
    (v) => !v.startsWith('-'),
    'Path must not start with "-" (use "./-name" for literal files).',
  )
  .refine((v) => !hasAsciiControlChar(v), 'Path must not contain control characters.');

const ALLOWED_URL_SCHEMES = new Set(['https:', 'http:', 'ssh:', 'git:', 'file:']);
const SCP_URL_RE = /^([a-zA-Z0-9._-]+@)?([a-zA-Z0-9._-]+):(.+)$/;

/** Validates a git remote/clone URL without lookaround regexes. */
export function isValidGitUrl(raw: string): boolean {
  const value = raw.trim();
  if (value.length === 0 || value.startsWith('-') || hasAsciiControlChar(value)) {
    return false;
  }

  // Reject `ext::` helper transport in any casing.
  if (value.slice(0, 5).toLowerCase() === 'ext::') {
    return false;
  }

  // Scheme URLs: https://, http://, ssh://, git://, file://
  const schemeIdx = value.indexOf('://');
  if (schemeIdx > 0) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return false;
    }
    if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
      return false;
    }
    if (parsed.username.startsWith('-')) {
      return false;
    }
    try {
      if (decodeURIComponent(parsed.username).startsWith('-')) {
        return false;
      }
    } catch {
      // Ignore malformed percent-encoding here; raw userinfo check below still applies.
    }
    // Check raw authority userinfo and host directly (URL parser may normalize `-` or percent-encode).
    const afterScheme = value.slice(schemeIdx + 3);
    let authorityEnd = afterScheme.length;
    for (const delim of ['/', '?', '#']) {
      const idx = afterScheme.indexOf(delim);
      if (idx !== -1 && idx < authorityEnd) {
        authorityEnd = idx;
      }
    }
    const authority = afterScheme.slice(0, authorityEnd);
    const atIdx = authority.lastIndexOf('@');
    if (atIdx !== -1 && authority.slice(0, atIdx).startsWith('-')) {
      return false;
    }
    if (parsed.protocol === 'file:') {
      if (parsed.hostname.startsWith('-')) return false;
      return parsed.pathname.length > 0;
    }
    if (parsed.hostname.length === 0 || parsed.hostname.startsWith('-')) {
      return false;
    }
    const hostPart = atIdx === -1 ? authority : authority.slice(atIdx + 1);
    if (hostPart.startsWith('-')) {
      return false;
    }
    return true;
  }

  // Local absolute paths (POSIX `/...` or Windows `C:\...` / `C:/...`).
  if (path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value)) {
    const firstSegment = value
      .replace(/^[a-zA-Z]:/, '')
      .replace(/^[\\/]+/, '')
      .split(/[\\/]/)[0];
    if (firstSegment?.startsWith('-')) {
      return false;
    }
    return true;
  }

  // SCP-style `[user@]host:path`.
  const scpMatch = SCP_URL_RE.exec(value);
  if (scpMatch?.[2] && scpMatch[3]) {
    const host = scpMatch[2];
    const repoPath = scpMatch[3];
    if (host.startsWith('-') || repoPath.startsWith('-') || repoPath.startsWith(':')) {
      return false;
    }
    return true;
  }

  return false;
}

/** Git URL schema allowing https, http, ssh, git, file, scp-style, or absolute local path. */
export const gitUrlSchema = z
  .string()
  .trim()
  .min(1, 'Git URL must not be empty.')
  .refine(
    isValidGitUrl,
    'URL must be https://, http://, ssh://, git://, file://, scp-style user@host:path, or an absolute local path, with no ext:: transport or leading "-" host/segment.',
  );

// --- Shared output and enrichment Zod building blocks ---

/** Enrichment schema echoing the resolved repository root and resolution source. */
export const ResolvedRepoEnrichmentSchema = z
  .object({
    root: z
      .string()
      .describe('Normalized absolute path of the repository root used for this call.'),
    source: z
      .enum(['argument', 'session', 'client-root', 'launch-directory'])
      .describe('How the repository root was resolved.'),
  })
  .describe('Repository resolved and used for this operation.');

/** Trailer renderer config matching `enrichmentTrailer` for `resolvedRepo`. */
export const resolvedRepoEnrichmentTrailer = {
  render(value: z.infer<typeof ResolvedRepoEnrichmentSchema>): string {
    return `Repository: ${inlineSafe(value.root)} (${value.source})`;
  },
};

/**
 * Trailer renderer config for `notice` enrichment that escapes untrusted text
 * at render time while keeping `structuredContent.notice` raw.
 */
export const safeNoticeEnrichmentTrailer = {
  render(value: string): string {
    return blockquoteLines(value);
  },
};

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
  })
  .describe('Per-file diff statistics.');

// --- Shared Markdown formatting helpers ---

/**
 * Wraps untrusted repository content (diffs, file contents, hook output) in a
 * fenced code block whose backtick fence is strictly longer than any run of
 * consecutive backticks inside `content`.
 */
export function fenceCodeBlock(content: string, lang = ''): string {
  let maxBackticks = 0;
  let currentRun = 0;

  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '`') {
      currentRun += 1;
      if (currentRun > maxBackticks) {
        maxBackticks = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }

  const fence = '`'.repeat(Math.max(3, maxBackticks + 1));
  const body = content.endsWith('\n') ? content.slice(0, -1) : content;
  return `${fence}${lang}\n${body}\n${fence}`;
}

/**
 * Formats untrusted multi-line text (commit messages, tag annotations, remote
 * hook messages) as a Markdown blockquote. Escapes each line via
 * `escapeMarkdownInline` and appends a trailing newline so a subsequent block
 * can never lazily continue the quote.
 */
export function blockquoteLines(text: string): string {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = normalized.split('\n');
  const quoted = lines.map((line) => (line.length === 0 ? '>' : `> ${escapeMarkdownInline(line)}`));
  return `${quoted.join('\n')}\n`;
}

/**
 * Safely formats untrusted text for inline Markdown slots (headings, list
 * items, table cells): collapses CR/LF line breaks to single spaces and escapes
 * Markdown syntax via `escapeMarkdownInline`.
 */
export function inlineSafe(text: string): string {
  const singleLine = text.replace(/\r\n|\r|\n/g, ' ');
  return escapeMarkdownInline(singleLine);
}

/**
 * Wraps untrusted inline text in a CommonMark §6.1 code span whose backtick
 * fence is strictly longer than any consecutive backtick run inside the
 * collapsed value. Collapses CR/LF line breaks to single spaces and adds
 * single-space padding when the collapsed text begins or ends with a backtick
 * or both begins and ends with a space (and is not all spaces).
 */
export function safeCodeSpan(value: string): string {
  const singleLine = value.replace(/\r\n|\r|\n/g, ' ');
  if (singleLine.length === 0) {
    return '';
  }

  let maxBackticks = 0;
  let currentRun = 0;
  for (let i = 0; i < singleLine.length; i += 1) {
    if (singleLine[i] === '`') {
      currentRun += 1;
      if (currentRun > maxBackticks) {
        maxBackticks = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }

  const fence = '`'.repeat(maxBackticks + 1);
  const needsPadding =
    singleLine.startsWith('`') ||
    singleLine.endsWith('`') ||
    (singleLine.startsWith(' ') && singleLine.endsWith(' ') && /[^ ]/.test(singleLine));
  return needsPadding ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}
