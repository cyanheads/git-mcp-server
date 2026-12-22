/**
 * @fileoverview Pure parser for NUL-delimited `git log` / `git show` commit
 * metadata, signature verification codes, optional per-commit numstat/patch
 * attachments, per-commit change kinds and SSH signature headers read by
 * `git show`, and opaque base64url pagination cursors.
 * @module services/git/parsers/log
 */

import { randomBytes } from 'node:crypto';
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { DiffFileStat, LogCommit, SignatureInfo, SignatureStatus } from '../types.js';
import {
  mergeDiffStats,
  type NameStatusEntry,
  parseNameStatusZ,
  parseNumstatZ,
  stripLeadingNewlines,
} from './diff.js';

/**
 * Record delimiters for structured `git log` output. Commit text and file paths
 * are repository content that can hold any byte but NUL, so a fixed marker
 * could appear inside a record; a per-process random nonce cannot be guessed.
 */
const LOG_MARKER_NONCE = randomBytes(8).toString('hex');
const LOG_RECORD_MARKER = `---GIT-MCP-COMMIT-${LOG_MARKER_NONCE}---`;
const LOG_HEADER_END_MARKER = `---GIT-MCP-END-${LOG_MARKER_NONCE}---`;

/** Builds a NUL-separated `--format` string for `git log` / `git show`. */
export function buildLogFormat(options: { includeSignature?: boolean } = {}): string {
  const baseFields = [
    '%H', // 0: full hash
    '%h', // 1: short hash
    '%s', // 2: subject
    '%b', // 3: body
    '%an', // 4: author name
    '%ae', // 5: author email
    '%aI', // 6: author ISO 8601 date
    '%cn', // 7: committer name
    '%ce', // 8: committer email
    '%cI', // 9: committer ISO 8601 date
    '%P', // 10: parent hashes (space-separated)
    '%D', // 11: ref names, joined by a comma and a space
  ];

  if (options.includeSignature) {
    baseFields.push(
      '%G?', // 12: signature status code
      '%GS', // 13: signer name
      '%GK', // 14: key fingerprint / id
      '%GG', // 15: raw verification detail
    );
  }

  return `${LOG_RECORD_MARKER}%x00${baseFields.join('%x00')}%x00${LOG_HEADER_END_MARKER}`;
}

/** Builds a `--format` string for a `git show` read that needs only each commit's hash ahead of its diff. */
export function buildCommitHashFormat(): string {
  return `${LOG_RECORD_MARKER}%x00%H%x00${LOG_HEADER_END_MARKER}`;
}

/**
 * Splits output written with `buildLogFormat()` or `buildCommitHashFormat()`
 * into each commit's header fields and the diff text git printed after them.
 */
function splitCommitRecords(stdout: string): Array<{ fields: string[]; tail: string }> {
  const endToken = `\0${LOG_HEADER_END_MARKER}`;
  const records: Array<{ fields: string[]; tail: string }> = [];
  for (const chunk of stdout.split(`${LOG_RECORD_MARKER}\0`).slice(1)) {
    const endIdx = chunk.indexOf(endToken);
    if (endIdx === -1) continue;
    records.push({
      fields: chunk.slice(0, endIdx).split('\0'),
      tail: chunk.slice(endIdx + endToken.length),
    });
  }
  return records;
}

/** Drops the NUL and newline git prints between a record's header and its `-z` diff output. */
function stripZTailFraming(tail: string): string {
  return tail.replace(/^[\0\n]+/, '');
}

/**
 * Names the signature format from the verifier's output: gpgsm and gpg prefix
 * their messages with `gpgsm:` / `gpg:`, while ssh-keygen's message names only
 * the key type, so an SSH signature is known by its `SHA256:` key fingerprint.
 */
function signatureFormat(key: string | undefined, detail: string): string | undefined {
  if (detail.startsWith('gpgsm:')) return 'x509';
  if (detail.startsWith('gpg:')) return 'openpgp';
  if (key?.startsWith('SHA256:')) return 'ssh';
  return undefined;
}

/**
 * Maps git `%G?` signature code plus optional raw verification detail into a
 * normalized `SignatureInfo` object.
 */
function parseGitSignatureInfo(
  code: string,
  signer?: string,
  key?: string,
  rawDetail?: string,
): SignatureInfo {
  const trimmedCode = code.trim();
  const detail = rawDetail?.trim();
  const cleanSigner = signer?.trim();
  const cleanKey = key?.trim();

  let status: SignatureStatus;
  switch (trimmedCode) {
    case 'G':
      status = 'good';
      break;
    case 'B':
      status = 'bad';
      break;
    case 'U':
      status = 'untrusted';
      break;
    case 'X':
    case 'Y':
      status = 'expired';
      break;
    case 'R':
      status = 'revoked';
      break;
    case 'N':
    case '':
      status = 'unsigned';
      break;
    default:
      // Covers 'E' (cannot be checked) and any unrecognized git signature code.
      status = 'unknown';
      break;
  }

  // Detect SSH signature verification with missing `gpg.ssh.allowedSignersFile`.
  if (detail?.toLowerCase().includes('allowedsignersfile')) {
    status = 'no-trust-config';
  }

  const format = signatureFormat(cleanKey, detail ?? '');

  return {
    status,
    ...(format !== undefined ? { format } : {}),
    ...(cleanSigner ? { signer: cleanSigner } : {}),
    ...(cleanKey ? { key: cleanKey } : {}),
    ...(detail ? { detail } : {}),
  };
}

/**
 * Returns `no-trust-config` for a signature that reads `unsigned` when `stderr`
 * carries git's missing-`gpg.ssh.allowedSignersFile` error. git checks an SSH
 * signature only when that file is set; without it `%G?` reads `N`, as for an
 * unsigned commit, and the cause appears only on stderr.
 */
export function applySshTrustConfigError(signature: SignatureInfo, stderr: string): SignatureInfo {
  if (signature.status !== 'unsigned') return signature;
  const error = stderr
    .split('\n')
    .find((line) => line.toLowerCase().includes('allowedsignersfile'));
  return error === undefined
    ? signature
    : { status: 'no-trust-config', format: 'ssh', detail: error.trim() };
}

const SSH_SIGNATURE_HEADER_RE = /^gpgsig(?:-sha256)? -----BEGIN SSH SIGNATURE-----$/m;

/** Reads the hashes of commits carrying an SSH signature header from `git show -s --format=raw` output. */
export function parseSshSignedCommits(stdout: string): Set<string> {
  const signed = new Set<string>();
  // Message lines are indented, so `commit <sha>` at a line start opens each record.
  for (const record of stdout.split(/^commit (?=[0-9a-f]{40})/m)) {
    const headerEnd = record.indexOf('\n\n');
    if (SSH_SIGNATURE_HEADER_RE.test(headerEnd === -1 ? record : record.slice(0, headerEnd))) {
      signed.add(record.slice(0, record.indexOf('\n')));
    }
  }
  return signed;
}

/** Parses `git show --name-status -z --format=<buildCommitHashFormat()>` output into each commit's change kinds by hash. */
export function parseNameStatusByCommit(stdout: string): Map<string, NameStatusEntry[]> {
  return new Map(
    splitCommitRecords(stdout).map(({ fields, tail }) => [
      fields[0] ?? '',
      parseNameStatusZ(stripZTailFraming(tail)),
    ]),
  );
}

/**
 * Parses `git log` output generated with `buildLogFormat()`. Supports
 * `summary`, `stat` (`--numstat -z`), and `patch` (`-p`) modes. Numstat names
 * no change kind, so stat entries read `modified` unless renamed;
 * `parseNameStatusByCommit` supplies the kinds.
 */
export function parseLogOutput(
  stdout: string,
  options: {
    detail?: 'summary' | 'stat' | 'patch';
    includeSignature?: boolean;
  } = {},
): LogCommit[] {
  const detail = options.detail ?? 'summary';
  const commits: LogCommit[] = [];

  for (const { fields, tail: tailPart } of splitCommitRecords(stdout)) {
    const hash = fields[0] ?? '';
    if (hash.length === 0) continue;

    const shortHash = fields[1] ?? hash.slice(0, 7);
    const subject = fields[2] ?? '';
    const body = (fields[3] ?? '').trim();
    const authorName = fields[4] ?? '';
    const authorEmail = fields[5] ?? '';
    const authorDate = fields[6] ?? '';
    const committerName = fields[7] ?? '';
    const committerEmail = fields[8] ?? '';
    const committerDate = fields[9] ?? '';
    const parentsRaw = (fields[10] ?? '').trim();
    const refsRaw = (fields[11] ?? '').trim();

    const parents = parentsRaw.length > 0 ? parentsRaw.split(' ').filter(Boolean) : [];
    // A ref name can hold a comma but never a space.
    const refs = refsRaw.length > 0 ? refsRaw.split(', ') : undefined;

    const samePerson =
      committerName === authorName &&
      committerEmail === authorEmail &&
      committerDate === authorDate;

    const signature = options.includeSignature
      ? parseGitSignatureInfo(fields[12] ?? '', fields[13], fields[14], fields[15])
      : undefined;

    let stat: DiffFileStat[] | undefined;
    let patch: string | undefined;

    if (detail === 'stat') {
      stat = mergeDiffStats(parseNumstatZ(stripZTailFraming(tailPart)), []).files;
    } else if (detail === 'patch') {
      // git frames a patch with leading newlines only; its trailing bytes are patch content.
      const cleanedTail = stripLeadingNewlines(tailPart);
      if (cleanedTail.length > 0) patch = cleanedTail;
    }

    commits.push({
      hash,
      shortHash,
      subject,
      ...(body.length > 0 ? { body } : {}),
      author: { name: authorName, email: authorEmail, date: authorDate },
      ...(!samePerson
        ? { committer: { name: committerName, email: committerEmail, date: committerDate } }
        : {}),
      parents,
      ...(refs !== undefined ? { refs } : {}),
      ...(stat !== undefined ? { stat } : {}),
      ...(patch !== undefined ? { patch } : {}),
      ...(signature !== undefined ? { signature } : {}),
    });
  }

  return commits;
}

const OffsetCursorSchema = z.object({ offset: z.number().int().min(0) });
const ShaSchema = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
const LogCursorSchema = OffsetCursorSchema.extend({
  tip: ShaSchema,
  /** A range's resolved left side and operator, so later pages hold both ends still. */
  base: z.object({ sha: ShaSchema, op: z.enum(['..', '...']) }).optional(),
});

/** Decoded `git_log` pagination cursor payload. */
export type LogCursor = z.infer<typeof LogCursorSchema>;

/**
 * Decodes an opaque base64url JSON cursor against `schema`.
 *
 * @throws {McpError} `ValidationError` (`reason: 'invalid_cursor'`) on a malformed payload.
 */
function decodeCursor<T>(cursor: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch (error) {
    throw validationError(
      'Invalid pagination cursor.',
      { reason: 'invalid_cursor' },
      { cause: error },
    );
  }
}

/** Encodes a log cursor as opaque base64url JSON. */
export function encodeLogCursor(cursor: LogCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/**
 * Strictly decodes and validates a `git_log` base64url cursor.
 *
 * @throws {McpError} `ValidationError` (`reason: 'invalid_cursor'`) on a malformed payload.
 */
export function decodeLogCursor(cursor: string): LogCursor {
  return decodeCursor(cursor, LogCursorSchema);
}

/** Encodes a simple numeric pagination offset as an opaque base64url cursor. */
export function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

/**
 * Strictly decodes an opaque base64url offset cursor.
 *
 * @throws {McpError} `ValidationError` (`reason: 'invalid_cursor'`) on a malformed payload.
 */
export function decodeOffsetCursor(cursor: string): number {
  return decodeCursor(cursor, OffsetCursorSchema).offset;
}

const ListRefsCursorSchema = OffsetCursorSchema.extend({
  /** Order of a branch listing, so a later page can't switch it; absent means by name. */
  sort: z.literal('date').optional(),
});

/** Decoded `git_list_refs` pagination cursor payload. */
export type ListRefsCursor = z.infer<typeof ListRefsCursorSchema>;

/** Encodes a `git_list_refs` cursor as opaque base64url JSON. */
export function encodeListRefsCursor(cursor: ListRefsCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/**
 * Strictly decodes and validates a `git_list_refs` base64url cursor.
 *
 * @throws {McpError} `ValidationError` (`reason: 'invalid_cursor'`) on a malformed payload.
 */
export function decodeListRefsCursor(cursor: string): ListRefsCursor {
  return decodeCursor(cursor, ListRefsCursorSchema);
}
