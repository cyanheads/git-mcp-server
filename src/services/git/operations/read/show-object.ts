/**
 * @fileoverview `showObject` backing `git_show`: inspects a commit, annotated
 * tag, tree, or blob (or a file at a revision) with patch/content budgeting and
 * optional signature verification.
 * @module services/git/operations/read/show-object
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { internalError, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner } from '../../git-runner.js';
import { formatUnixTimestampWithTz } from '../../parsers/blame.js';
import {
  measureFilePatches,
  splitAndBudgetPatch,
  stripLeadingNewlines,
} from '../../parsers/diff.js';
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
import { describeOmittedCommitPatches } from './omitted-patches.js';

const BINARY_SNIFF_BYTES = 8000;

/** Slices a UTF-8 buffer cleanly at `maxBytes` without splitting a multi-byte character. */
function truncateUtf8Buffer(
  buf: Buffer,
  maxBytes: number,
): { byteLength: number; text: string; truncated: boolean } {
  if (buf.byteLength <= maxBytes) {
    return { text: buf.toString('utf8'), byteLength: buf.byteLength, truncated: false };
  }

  let end = maxBytes;
  // Walk back past at most 3 UTF-8 continuation bytes (10xxxxxx) if the cut landed mid-codepoint.
  let steps = 0;
  while (end > 0 && steps < 3 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
    steps += 1;
  }

  const sliced = buf.subarray(0, end);
  return {
    text: sliced.toString('utf8'),
    byteLength: sliced.byteLength,
    truncated: true,
  };
}

interface StreamedBlob {
  binary: boolean;
  captured: Buffer;
  lineCount?: number;
}

/**
 * Streams `git cat-file -p <hash>` chunk-by-chunk, sniffing the first 8,000 raw
 * bytes for NUL/binary, discarding lines before `startLine`, and capturing
 * `[startLine..endLine]` up to `maxBytes + 3` bytes before terminating early.
 * Operates on raw `Buffer` bytes (`0x00` and `0x0a` never appear inside
 * multi-byte UTF-8 sequences) so chunk boundaries never corrupt codepoints.
 */
async function streamBlobSlice(
  root: string,
  hash: string,
  options: { endLine?: number; maxBytes: number; startLine: number },
  ctx: Context,
): Promise<StreamedBlob> {
  const runner = getGitRunner();
  const { startLine, endLine, maxBytes } = options;
  // Three spare bytes keep a split multi-byte UTF-8 sequence whole and prove truncation past maxBytes.
  const captureLimitBytes = maxBytes + 3;

  let sniffedBytes = 0;
  let isBinary = false;
  let totalBytesSeen = 0;
  let currentLine = 1;
  let atLineStart = true;
  let pastEndLine = false;
  let hitByteLimit = false;
  let capturedBytes = 0;
  const capturedChunks: Buffer[] = [];

  const catRes = await runner.exec(
    ['cat-file', '-p', '--end-of-options', hash],
    {
      cwd: root,
      onStdoutChunk(chunk: Buffer): boolean | undefined {
        if (chunk.byteLength === 0) return undefined;
        totalBytesSeen += chunk.byteLength;

        if (sniffedBytes < BINARY_SNIFF_BYTES) {
          const sniffLen = Math.min(chunk.byteLength, BINARY_SNIFF_BYTES - sniffedBytes);
          if (chunk.subarray(0, sniffLen).includes(0x00)) {
            isBinary = true;
            return true;
          }
          sniffedBytes += sniffLen;
        }

        if (pastEndLine || hitByteLimit) {
          return sniffedBytes >= BINARY_SNIFF_BYTES ? true : undefined;
        }

        let pos = 0;
        while (pos < chunk.byteLength && !pastEndLine && !hitByteLimit) {
          if (currentLine < startLine) {
            const nlIdx = chunk.indexOf(0x0a, pos);
            if (nlIdx === -1) {
              atLineStart = false;
              pos = chunk.byteLength;
            } else {
              currentLine += 1;
              atLineStart = true;
              pos = nlIdx + 1;
            }
            continue;
          }

          const nlIdx = chunk.indexOf(0x0a, pos);
          const segEnd = nlIdx === -1 ? chunk.byteLength : nlIdx + 1;
          const segLen = segEnd - pos;
          const remainingBudget = captureLimitBytes - capturedBytes;

          if (segLen <= remainingBudget) {
            capturedChunks.push(chunk.subarray(pos, segEnd));
            capturedBytes += segLen;
            pos = segEnd;
            if (nlIdx !== -1) {
              currentLine += 1;
              atLineStart = true;
              if (endLine !== undefined && currentLine > endLine) {
                pastEndLine = true;
              }
            } else {
              atLineStart = false;
            }
            if (!pastEndLine && capturedBytes >= captureLimitBytes) {
              hitByteLimit = true;
            }
          } else {
            capturedChunks.push(chunk.subarray(pos, pos + remainingBudget));
            capturedBytes += remainingBudget;
            atLineStart = false;
            hitByteLimit = true;
            pos += remainingBudget;
          }
        }

        return (pastEndLine || hitByteLimit) && sniffedBytes >= BINARY_SNIFF_BYTES
          ? true
          : undefined;
      },
    },
    ctx,
  );

  if (isBinary) {
    return { binary: true, captured: Buffer.alloc(0) };
  }

  const lineCount =
    catRes.stdoutTruncated || pastEndLine || hitByteLimit
      ? undefined
      : totalBytesSeen === 0
        ? 0
        : atLineStart
          ? currentLine - 1
          : currentLine;

  return {
    binary: false,
    captured: capturedChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(capturedChunks),
    ...(lineCount !== undefined ? { lineCount } : {}),
  };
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
  /** First line after the cut; absent when no requested line follows. */
  nextStartLine?: number;
  /** How to read the files a commit patch left out, present only when `maxBytes` cut it. */
  omittedPatchGuidance?: string;
  patch?: string;
  range?: { end: number; start: number };
  signature?: SignatureInfo;
  size?: number;
  tag?: ShowTagObject;
  truncatedCap?: number;
  truncatedMidFirstLine?: boolean;
  truncatedShown?: number;
  type: 'commit' | 'tag' | 'tree' | 'blob';
}

/** Options for `showObject`. */
export interface ShowObjectOptions {
  detail?: 'stat' | 'patch';
  endLine?: number;
  filePath?: string;
  maxBytes?: number;
  ref?: string;
  startLine?: number;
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
  const { filePath, startLine, endLine } = options;
  const hasLineRange = startLine !== undefined || endLine !== undefined;

  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    throw validationError(
      `Invalid line range: startLine (${startLine}) exceeds endLine (${endLine}).`,
      {
        reason: 'line_range_invalid',
        recovery: {
          hint: 'Pass 1-based bounds with startLine <= endLine, or omit both to read from line 1.',
        },
      },
    );
  }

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

  if (hasLineRange && rawType !== 'blob') {
    const rangeFields = [
      ...(startLine !== undefined ? ['startLine'] : []),
      ...(endLine !== undefined ? ['endLine'] : []),
    ];
    throw validationError(
      `Parameters ${rangeFields.join(' and ')} apply only to blob objects, but "${spec}" is a ${rawType}.`,
      {
        reason: 'invalid_combination',
        fields: rangeFields,
        objectType: rawType,
      },
    );
  }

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
    let omittedPatchGuidance: string | undefined;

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
        omittedPatchGuidance = describeOmittedCommitPatches({
          files,
          hash,
          parents: commit.parents,
          patchBytes: measureFilePatches(rawPatch),
        });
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
      ...(omittedPatchGuidance !== undefined ? { omittedPatchGuidance } : {}),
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
   * Blob: stream `cat-file -p` directly so line-range slices past 1 MiB and past
   * `GIT_MAX_BUFFER_SIZE_MB` hold only O(maxBytes) in memory while still running
   * git's 8,000-byte binary sniff on the start of the blob.
   */
  const effectiveStart = startLine ?? 1;
  const [sizeRes, streamed] = await Promise.all([
    runner.exec(['cat-file', '-s', '--end-of-options', hash], { cwd: repo.root }, ctx),
    streamBlobSlice(
      repo.root,
      hash,
      {
        startLine: effectiveStart,
        ...(endLine !== undefined ? { endLine } : {}),
        maxBytes,
      },
      ctx,
    ),
  ]);
  const size = Number(sizeRes.stdout.trim());
  if (streamed.binary) {
    return { type: 'blob', hash, binary: true, size };
  }

  if (hasLineRange && streamed.captured.byteLength === 0) {
    const lineCount = streamed.lineCount ?? 0;
    throw validationError(
      `Requested startLine (${effectiveStart}) is past the end of "${spec}" (${lineCount} lines).`,
      {
        reason: 'line_range_invalid',
        lineCount,
        recovery: {
          hint:
            lineCount === 0
              ? 'The blob is empty (0 lines); omit startLine and endLine.'
              : `Use a 1-based range within the blob's ${lineCount} lines.`,
        },
      },
    );
  }

  const budgeted = truncateUtf8Buffer(streamed.captured, maxBytes);
  const isTruncated = budgeted.truncated;

  let text = budgeted.text;
  let shownBytes = budgeted.byteLength;
  let newlinesInShown = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0x0a) newlinesInShown += 1;
  }

  /**
   * When truncation falls mid-line after at least one complete line, trim back
   * to the last newline so consecutive `startLine` slices concatenate byte-for-byte
   * without duplicating a partial line's prefix and `range.end` stays truthful.
   * Only a single line longer than `maxBytes` falls back to a UTF-8 byte cut.
   */
  if (isTruncated && newlinesInShown > 0 && !text.endsWith('\n')) {
    const lastNewlineIdx = text.lastIndexOf('\n');
    text = text.slice(0, lastNewlineIdx + 1);
    shownBytes = Buffer.byteLength(text, 'utf8');
  }

  const endsWithNewline = text.endsWith('\n');
  const shownEndLine =
    text.length === 0
      ? effectiveStart
      : endsWithNewline
        ? effectiveStart + newlinesInShown - 1
        : effectiveStart + newlinesInShown;
  const truncatedMidFirstLine = isTruncated && !endsWithNewline && newlinesInShown === 0;
  let nextStartLine: number | undefined;
  if (isTruncated && !truncatedMidFirstLine) {
    nextStartLine = effectiveStart + newlinesInShown;
  } else if (truncatedMidFirstLine && (endLine === undefined || endLine > effectiveStart)) {
    // The cut line may be the last one, so read on until the next line shows a first byte.
    const following = effectiveStart + 1;
    const next = await streamBlobSlice(
      repo.root,
      hash,
      { startLine: following, endLine: following, maxBytes: 1 },
      ctx,
    );
    if (next.captured.byteLength > 0) nextStartLine = following;
  }

  return {
    type: 'blob',
    hash,
    binary: false,
    size,
    content: text,
    ...(hasLineRange ? { range: { start: effectiveStart, end: shownEndLine } } : {}),
    ...(isTruncated
      ? {
          truncatedShown: shownBytes,
          truncatedCap: maxBytes,
          ...(nextStartLine !== undefined ? { nextStartLine } : {}),
          ...(truncatedMidFirstLine ? { truncatedMidFirstLine: true } : {}),
        }
      : {}),
  };
}
