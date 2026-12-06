/**
 * @fileoverview `showObject` backing `git_show`: inspects a commit, annotated
 * tag, tree, or blob (or a file at a revision) with patch/content budgeting and
 * optional signature verification.
 * @module services/git/operations/read/show-object
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { internalError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner } from '../../git-runner.js';
import { formatUnixTimestampWithTz } from '../../parsers/blame.js';
import { splitAndBudgetPatch, stripLeadingNewlines } from '../../parsers/diff.js';
import { applySshTrustConfigError, buildLogFormat, parseLogOutput } from '../../parsers/log.js';
import type {
  DiffFileStat,
  LogCommit,
  ResolvedRepo,
  SignatureInfo,
  SignatureStatus,
} from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { readDiffFileStats } from '../diff-file-stats.js';
import { requireRefSha } from '../ref-resolution.js';

/** Slices a UTF-8 string cleanly at `maxBytes` without splitting a multi-byte character. */
function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }

  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) if we landed mid-codepoint.
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }

  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

/** Checks whether text content looks binary using git's NUL-byte heuristic on the first 8 KB. */
function looksBinary(text: string): boolean {
  return text.slice(0, 8000).includes('\0');
}

/** Annotated tag payload returned by `showObject`. */
export interface ShowTagObject {
  body?: string;
  date?: string;
  name: string;
  subject: string;
  tagger?: string;
  target: string;
  targetType: string;
}

/** Single entry of a git tree object returned by `showObject`. */
export interface ShowTreeEntry {
  hash: string;
  mode: string;
  name: string;
  type: string;
}

/** Result of `showObject`. A commit's signature is reported once, as `signature`. */
export interface ShowObjectResult {
  binary?: boolean;
  commit?: Omit<LogCommit, 'signature'>;
  content?: string;
  entries?: ShowTreeEntry[];
  files?: DiffFileStat[];
  hash: string;
  patch?: string;
  signature?: SignatureInfo;
  size?: number;
  tag?: ShowTagObject;
  truncatedCap?: number;
  truncatedShown?: number;
  type: 'commit' | 'tag' | 'tree' | 'blob';
}

/** Options for `showObject`. */
export interface ShowObjectOptions {
  detail?: 'stat' | 'patch';
  filePath?: string;
  maxBytes?: number;
  ref?: string;
  verifySignature?: boolean;
}

/** Strips an inline PGP/SSH/X.509 signature armor block from a raw annotated tag message. */
function stripTagSignatureBlock(message: string): { cleanMessage: string; hasSignature: boolean } {
  const sigMarkerRe = /^-----BEGIN (?:PGP|SSH|SIGNED|CMS|PKCS7)[^\n]*-----/m;
  const match = sigMarkerRe.exec(message);
  if (!match) {
    return { cleanMessage: message, hasSignature: false };
  }
  return {
    cleanMessage: message.slice(0, match.index),
    hasSignature: true,
  };
}

/** Parses `git cat-file -p <tag>` output into structured tag metadata. */
function parseRawTagObject(raw: string): { hasSignature: boolean; tag: ShowTagObject } {
  const sepIdx = raw.indexOf('\n\n');
  const headerBlock = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
  const rawBody = sepIdx === -1 ? '' : raw.slice(sepIdx + 2);

  let target = '';
  let targetType = 'commit';
  let name = '';
  let tagger: string | undefined;
  let date: string | undefined;

  for (const line of headerBlock.split('\n')) {
    if (line.startsWith('object ')) {
      target = line.slice('object '.length).trim();
    } else if (line.startsWith('type ')) {
      targetType = line.slice('type '.length).trim();
    } else if (line.startsWith('tag ')) {
      name = line.slice('tag '.length).trim();
    } else if (line.startsWith('tagger ')) {
      const rest = line.slice('tagger '.length).trim();
      const taggerMatch = /^(.*)\s+(\d+)\s+([+-]\d{4})$/.exec(rest);
      if (taggerMatch?.[1] && taggerMatch[2] && taggerMatch[3]) {
        tagger = taggerMatch[1].trim();
        date = formatUnixTimestampWithTz(Number.parseInt(taggerMatch[2], 10), taggerMatch[3]);
      } else if (rest.length > 0) {
        tagger = rest;
      }
    }
  }

  const { cleanMessage, hasSignature } = stripTagSignatureBlock(rawBody);
  const normalizedMsg = cleanMessage.replaceAll('\r\n', '\n').trim();
  const firstNl = normalizedMsg.indexOf('\n');
  const subject = firstNl === -1 ? normalizedMsg : normalizedMsg.slice(0, firstNl).trim();
  const body = firstNl === -1 ? '' : normalizedMsg.slice(firstNl + 1).trim();

  return {
    hasSignature,
    tag: {
      name,
      target,
      targetType,
      ...(tagger !== undefined ? { tagger } : {}),
      ...(date !== undefined ? { date } : {}),
      subject,
      ...(body.length > 0 ? { body } : {}),
    },
  };
}

/** Parses `git verify-tag --raw` stderr into a normalized `SignatureInfo`. */
function parseVerifyTagOutput(
  exitCode: number,
  stderr: string,
  hasSignatureBlock: boolean,
): SignatureInfo {
  const detail = stderr.trim();
  const lower = detail.toLowerCase();

  if (lower.includes('allowedsignersfile') || lower.includes('gpg.ssh.allowedsignersfile')) {
    return {
      status: 'no-trust-config',
      format: 'ssh',
      detail:
        detail ||
        'SSH signature could not be verified because gpg.ssh.allowedSignersFile is not configured.',
    };
  }

  if (lower.includes('no signature found') || (!hasSignatureBlock && exitCode !== 0)) {
    return {
      status: 'unsigned',
      ...(detail.length > 0 ? { detail } : {}),
    };
  }

  let format: string | undefined;
  if (lower.includes('ssh') || lower.includes('openssh')) {
    format = 'ssh';
  } else if (lower.includes('[gnupg:]') || lower.includes('gpg') || lower.includes('pgp')) {
    format = 'openpgp';
  } else if (lower.includes('x509') || lower.includes('smime')) {
    format = 'x509';
  }

  let status: SignatureStatus = exitCode === 0 ? 'good' : 'unknown';
  let signer: string | undefined;
  let key: string | undefined;

  for (const line of detail.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[GNUPG:] ')) {
      const tokens = trimmed.slice('[GNUPG:] '.length).split(' ');
      const tag = tokens[0];
      if (tag === 'GOODSIG') {
        status = 'good';
        key = tokens[1];
        signer = tokens.slice(2).join(' ').trim() || undefined;
      } else if (tag === 'BADSIG') {
        status = 'bad';
        key = tokens[1];
        signer = tokens.slice(2).join(' ').trim() || undefined;
      } else if (tag === 'EXPSIG' || tag === 'EXPKEYSIG') {
        status = 'expired';
        key = tokens[1];
        signer = tokens.slice(2).join(' ').trim() || undefined;
      } else if (tag === 'REVKEYSIG') {
        status = 'revoked';
        key = tokens[1];
        signer = tokens.slice(2).join(' ').trim() || undefined;
      } else if (tag === 'TRUST_UNDEFINED' || tag === 'TRUST_NEVER') {
        if (status === 'good') status = 'untrusted';
      } else if (tag === 'VALIDSIG' && !key) {
        key = tokens[1];
      }
    } else if (trimmed.startsWith('Good "git" signature for ')) {
      status = 'good';
      format = 'ssh';
      const sshMatch = /^Good "git" signature for (.+?) with .* key (\S+)/.exec(trimmed);
      if (sshMatch?.[1]) signer = sshMatch[1];
      if (sshMatch?.[2]) key = sshMatch[2];
    } else if (trimmed.startsWith('Good "git" signature with ')) {
      status = 'untrusted';
      format = 'ssh';
    } else if (lower.includes('bad signature') || lower.includes('incorrect signature')) {
      status = 'bad';
    }
  }

  return {
    status,
    ...(format !== undefined ? { format } : {}),
    ...(signer !== undefined ? { signer } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(detail.length > 0 ? { detail } : {}),
  };
}

/** Parses `git ls-tree -z` output into structured tree entries. */
function parseLsTreeZ(stdout: string): ShowTreeEntry[] {
  const entries: ShowTreeEntry[] = [];
  for (const record of stdout.split('\0')) {
    if (record.length === 0) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(' ');
    const name = record.slice(tabIdx + 1);
    const mode = meta[0] ?? '';
    const type = meta[1] ?? '';
    const hash = meta[2] ?? '';
    if (hash.length === 0 || name.length === 0) continue;
    entries.push({ mode, type, hash, name });
  }
  return entries;
}

/**
 * Inspects a single git object (`commit`, `tag`, `tree`, or `blob`), either
 * `ref` itself or the entry at `filePath` within it, with optional
 * patch/content budgeting and signature verification.
 *
 * @throws {McpError} `NotFound` `ref_not_found` when `ref` does not resolve or
 * a `rev:path` spec names a submodule commit this repository does not hold;
 * `file_not_in_ref` when `filePath` is absent at `ref`.
 */
export async function showObject(
  repo: ResolvedRepo,
  options: ShowObjectOptions,
  ctx: Context,
): Promise<ShowObjectResult> {
  const runner = getGitRunner();
  const ref = options.ref ?? 'HEAD';
  const detail = options.detail ?? 'patch';
  const verifySignature = options.verifySignature ?? false;
  const maxBytes = options.maxBytes ?? 100_000;
  const { filePath } = options;

  if (filePath !== undefined) {
    await assertRepoFilePathsInsideBaseDir(repo.root, [filePath], ctx);
  }
  const refHash = await requireRefSha(repo.root, ref, ctx, `Reference "${ref}" not found.`, {
    reason: 'ref_not_found',
    ref,
  });
  const spec = filePath === undefined ? ref : `${ref}:${filePath}`;
  const hash =
    filePath === undefined
      ? refHash
      : await requireRefSha(repo.root, spec, ctx, `File "${filePath}" not found at "${ref}".`, {
          reason: 'file_not_in_ref',
          ref,
          filePath,
        });

  // A `rev:path` spec resolves without an object check, so a submodule's gitlink surfaces here.
  const typeRes = await runner.exec(
    ['cat-file', '-t', '--end-of-options', hash],
    { cwd: repo.root, allowNonZeroExit: [128] },
    ctx,
  );
  if (typeRes.exitCode !== 0) {
    throw notFound(
      `"${spec}" resolves to object ${hash}, which is not in this repository: it may be a submodule commit or a commit not fetched yet.`,
      { reason: 'ref_not_found', ref: spec },
    );
  }
  const rawType = typeRes.stdout.trim();

  if (rawType === 'commit') {
    const format = buildLogFormat({ includeSignature: verifySignature });
    const [metaRes, stats, patchRes] = await Promise.all([
      runner.exec(
        ['show', '--no-patch', `--format=${format}`, '--end-of-options', hash],
        { cwd: repo.root },
        ctx,
      ),
      readDiffFileStats(repo.root, { kind: 'commit', ref: hash }, ctx),
      // A merge's or stash's patch against its first parent, matching the file stats.
      detail === 'patch'
        ? runner.exec(
            ['show', '-M', '-m', '--first-parent', '-p', '--format=', '--end-of-options', hash],
            { cwd: repo.root },
            ctx,
          )
        : Promise.resolve(undefined),
    ]);

    const [parsed] = parseLogOutput(metaRes.stdout, { includeSignature: verifySignature });
    if (parsed === undefined) {
      throw internalError(`git show printed no commit record for ${hash}.`);
    }
    const { signature: readSignature, ...commit } = parsed;
    // Only this commit was verified, so an allowedSignersFile error on stderr is its own.
    const signature = readSignature && applySshTrustConfigError(readSignature, metaRes.stderr);
    const files = stats.files;

    let patch: string | undefined;
    let truncatedShown: number | undefined;
    let truncatedCap: number | undefined;

    if (detail === 'patch') {
      const rawPatch = stripLeadingNewlines(patchRes?.stdout ?? '');
      const budgeted = splitAndBudgetPatch(rawPatch, { excludeGenerated: false, maxBytes });
      patch = budgeted.patch;
      if (budgeted.truncatedFiles.length > 0) {
        const truncatedSet = new Set(budgeted.truncatedFiles);
        for (const f of files) {
          if (truncatedSet.has(f.path)) f.truncated = true;
        }
        truncatedShown = Buffer.byteLength(budgeted.patch, 'utf8');
        truncatedCap = maxBytes;
      }
    }

    return {
      type: 'commit',
      hash,
      commit,
      files,
      ...(detail === 'patch' ? { patch: patch ?? '' } : {}),
      ...(signature !== undefined ? { signature } : {}),
      ...(truncatedShown !== undefined && truncatedCap !== undefined
        ? { truncatedShown, truncatedCap }
        : {}),
    };
  }

  if (rawType === 'tag') {
    const rawTagRes = await runner.exec(
      ['cat-file', '-p', '--end-of-options', hash],
      { cwd: repo.root },
      ctx,
    );
    const { tag, hasSignature } = parseRawTagObject(rawTagRes.stdout);

    let signature: SignatureInfo | undefined;
    if (verifySignature) {
      const verifyRes = await runner.exec(
        ['verify-tag', '--raw', '--end-of-options', hash],
        { cwd: repo.root, allowNonZeroExit: [1] },
        ctx,
      );
      signature = parseVerifyTagOutput(verifyRes.exitCode, verifyRes.stderr, hasSignature);
    }

    return {
      type: 'tag',
      hash,
      tag,
      ...(signature !== undefined ? { signature } : {}),
    };
  }

  if (rawType === 'tree') {
    const treeRes = await runner.exec(
      ['ls-tree', '-z', '--end-of-options', hash],
      { cwd: repo.root },
      ctx,
    );
    return {
      type: 'tree',
      hash,
      entries: parseLsTreeZ(treeRes.stdout),
    };
  }

  /**
   * Blob: the read stops past maxBytes, so a blob larger than the output buffer still shows
   * its start. Three spare bytes keep a character the cut splits whole, and 8000 bytes keep
   * git's binary sniff whole.
   */
  const [sizeRes, contentRes] = await Promise.all([
    runner.exec(['cat-file', '-s', '--end-of-options', hash], { cwd: repo.root }, ctx),
    runner.exec(
      ['cat-file', '-p', '--end-of-options', hash],
      { cwd: repo.root, stdoutLimitBytes: Math.max(maxBytes + 3, 8000) },
      ctx,
    ),
  ]);
  const size = Number(sizeRes.stdout.trim());
  if (looksBinary(contentRes.stdout)) {
    return { type: 'blob', hash, binary: true, size };
  }

  const budgeted = truncateUtf8Bytes(contentRes.stdout, maxBytes);
  return {
    type: 'blob',
    hash,
    binary: false,
    size,
    content: budgeted.text,
    ...(budgeted.truncated || contentRes.stdoutTruncated
      ? {
          truncatedShown: Buffer.byteLength(budgeted.text, 'utf8'),
          truncatedCap: maxBytes,
        }
      : {}),
  };
}
