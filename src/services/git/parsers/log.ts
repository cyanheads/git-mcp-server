/**
 * @fileoverview Pure parser for NUL-delimited `git log` / `git show` commit
 * metadata, signature verification codes, optional per-commit numstat/patch
 * attachments, and opaque base64url pagination cursors.
 * @module services/git/parsers/log
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { DiffFileStat, LogCommit, SignatureInfo, SignatureStatus } from '../types.js';
import { parseNumstatZ } from './diff.js';

/** Default record delimiter prefix for structured `git log` output. */
export const LOG_RECORD_MARKER = '---GIT-MCP-COMMIT-RECORD---';
/** Default header-end delimiter separating commit fields from optional stat/patch. */
export const LOG_HEADER_END_MARKER = '---GIT-MCP-COMMIT-END---';

/** Builds a NUL-separated `--format` string for `git log` / `git show`. */
export function buildLogFormat(
  options: { includeSignature?: boolean; recordMarker?: string; headerEndMarker?: string } = {},
): string {
  const start = options.recordMarker ?? LOG_RECORD_MARKER;
  const end = options.headerEndMarker ?? LOG_HEADER_END_MARKER;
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
    '%D', // 11: ref names (comma-separated)
  ];

  if (options.includeSignature) {
    baseFields.push(
      '%G?', // 12: signature status code
      '%GS', // 13: signer name
      '%GK', // 14: key fingerprint / id
      '%GG', // 15: raw verification detail
    );
  }

  return `${start}%x00${baseFields.join('%x00')}%x00${end}`;
}

/**
 * Maps git `%G?` signature code plus optional raw verification detail into a
 * normalized `SignatureInfo` object.
 */
export function parseGitSignatureInfo(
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
  const lowerDetail = detail?.toLowerCase() ?? '';
  if (
    lowerDetail.includes('allowedsignersfile') ||
    lowerDetail.includes('gpg.ssh.allowedsignersfile')
  ) {
    status = 'no-trust-config';
  }

  let format: string | undefined;
  if (lowerDetail.includes('ssh') || lowerDetail.includes('openssh')) {
    format = 'ssh';
  } else if (lowerDetail.includes('gpg') || lowerDetail.includes('pgp')) {
    format = 'openpgp';
  } else if (lowerDetail.includes('x509') || lowerDetail.includes('smime')) {
    format = 'x509';
  }

  return {
    status,
    ...(format !== undefined ? { format } : {}),
    ...(cleanSigner ? { signer: cleanSigner } : {}),
    ...(cleanKey ? { key: cleanKey } : {}),
    ...(detail
      ? { detail }
      : status === 'no-trust-config'
        ? {
            detail:
              'SSH signature could not be verified because gpg.ssh.allowedSignersFile is not configured.',
          }
        : {}),
  };
}

/** Parses standard (non-`-z`) `--numstat` lines attached to a commit record. */
function parsePlainNumstatLines(tail: string): DiffFileStat[] {
  const stats: DiffFileStat[] = [];
  for (const line of tail.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const firstTab = line.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = line.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;

    const insRaw = line.slice(0, firstTab).trim();
    const delRaw = line.slice(firstTab + 1, secondTab).trim();
    const filePath = line.slice(secondTab + 1).trim();
    if (filePath.length === 0) continue;

    const binary = insRaw === '-' || delRaw === '-';
    stats.push({
      path: filePath,
      change: 'modified',
      insertions: binary ? 0 : Number.parseInt(insRaw, 10) || 0,
      deletions: binary ? 0 : Number.parseInt(delRaw, 10) || 0,
      binary,
    });
  }
  return stats;
}

/**
 * Parses `git log` output generated with `buildLogFormat()`. Supports
 * `summary`, `stat` (`--numstat` or `--numstat -z`), and `patch` (`-p`) modes.
 */
export function parseLogOutput(
  stdout: string,
  options: {
    detail?: 'summary' | 'stat' | 'patch';
    includeSignature?: boolean;
    nullTerminatedNumstat?: boolean;
    recordMarker?: string;
    headerEndMarker?: string;
  } = {},
): LogCommit[] {
  const startMarker = options.recordMarker ?? LOG_RECORD_MARKER;
  const endMarker = options.headerEndMarker ?? LOG_HEADER_END_MARKER;
  const detail = options.detail ?? 'summary';

  if (stdout.length === 0) return [];

  const prefix = `${startMarker}\0`;
  const parts = stdout.split(prefix);
  const commits: LogCommit[] = [];

  for (let i = 1; i < parts.length; i += 1) {
    const chunk = parts[i];
    if (chunk === undefined || chunk.length === 0) continue;

    const endToken = `\0${endMarker}`;
    const endIdx = chunk.indexOf(endToken);
    if (endIdx === -1) continue;

    const headerPart = chunk.slice(0, endIdx);
    const tailPart = chunk.slice(endIdx + endToken.length);
    const fields = headerPart.split('\0');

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
    const refs =
      refsRaw.length > 0
        ? refsRaw
            .split(',')
            .map((r) => r.trim())
            .filter(Boolean)
        : undefined;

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
      const cleanedTail = tailPart.replace(/^\r?\n+/, '').replace(/\0+$/, '');
      if (cleanedTail.length > 0) {
        if (options.nullTerminatedNumstat) {
          stat = parseNumstatZ(cleanedTail).map((s) => ({
            path: s.path,
            ...(s.from !== undefined ? { from: s.from } : {}),
            change: s.from !== undefined ? 'renamed' : 'modified',
            insertions: s.insertions,
            deletions: s.deletions,
            binary: s.binary,
          }));
        } else {
          stat = parsePlainNumstatLines(cleanedTail);
        }
      } else {
        stat = [];
      }
    } else if (detail === 'patch') {
      const cleanedTail = tailPart.replace(/^\r?\n+/, '').trimEnd();
      if (cleanedTail.length > 0) {
        patch = cleanedTail;
      }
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
      ...(refs !== undefined && refs.length > 0 ? { refs } : {}),
      ...(stat !== undefined ? { stat } : {}),
      ...(patch !== undefined ? { patch } : {}),
      ...(signature !== undefined ? { signature } : {}),
    });
  }

  return commits;
}

const HEX_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Decoded `git_log` pagination cursor payload. */
export interface LogCursor {
  offset: number;
  tip: string;
}

/** Encodes a `{ tip, offset }` log cursor as opaque base64url JSON. */
export function encodeLogCursor(tip: string, offset: number): string {
  return Buffer.from(JSON.stringify({ tip, offset }), 'utf8').toString('base64url');
}

/**
 * Strictly decodes and validates a `git_log` base64url cursor.
 *
 * @throws {McpError} `ValidationError` (`reason: 'invalid_cursor'`) on malformed payload.
 */
export function decodeLogCursor(cursor: string): LogCursor {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Cursor payload is not an object');
    }
    const record = parsed as Record<string, unknown>;
    const tip = record.tip;
    const offset = record.offset;
    if (
      typeof tip !== 'string' ||
      !HEX_SHA_RE.test(tip) ||
      typeof offset !== 'number' ||
      !Number.isInteger(offset) ||
      offset < 0
    ) {
      throw new Error('Cursor fields failed validation');
    }
    return { tip, offset };
  } catch (error) {
    throw validationError(
      'Invalid pagination cursor.',
      { reason: 'invalid_cursor' },
      { cause: error },
    );
  }
}

/** Encodes a simple numeric pagination offset as an opaque base64url cursor. */
export function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

/**
 * Strictly decodes an opaque base64url offset cursor.
 *
 * @throws {McpError} `ValidationError` (`reason: 'invalid_cursor'`) on malformed payload.
 */
export function decodeOffsetCursor(cursor: string): number {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Cursor payload is not an object');
    }
    const offset = (parsed as Record<string, unknown>).offset;
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
      throw new Error('Cursor offset must be a non-negative integer');
    }
    return offset;
  } catch (error) {
    throw validationError(
      'Invalid pagination cursor.',
      { reason: 'invalid_cursor' },
      { cause: error },
    );
  }
}
