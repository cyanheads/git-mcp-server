/**
 * @fileoverview `content[]` renderers for commit history shared across tools:
 * HEAD transitions, signing results, created-commit maps, one-line commit and
 * tag summaries, ref decorations, commit identity lines, and signature
 * verification.
 * @module mcp-server/tools/format/commits
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { CommitPersonSchema, SignatureSchema } from '../schemas/output-schemas.js';
import { inlineSafe, safeCodeSpan } from './markdown-safety.js';
import { renderHeadSha } from './repository-state.js';
import { renderListSection } from './sections.js';

type CommitPerson = z.infer<typeof CommitPersonSchema>;

/** Renders `` `before` -> `after` `` for a HEAD move, showing a null or empty SHA as `(unborn)`. */
export function renderHeadTransition(previousHead: string | null, head: string | null): string {
  return `${renderHeadSha(previousHead)} -> ${renderHeadSha(head)}`;
}

/**
 * Renders the `**Signed:**` and `**Signing warning:**` lines of a
 * commit- or tag-creating operation, each only when present.
 */
export function renderSigningLines(result: {
  signed?: boolean | undefined;
  signingWarning?: string | undefined;
}): string[] {
  const lines: string[] = [];
  if (result.signed !== undefined) lines.push(`**Signed:** ${result.signed}`);
  if (result.signingWarning !== undefined) {
    lines.push(`**Signing warning:** ${inlineSafe(result.signingWarning)}`);
  }
  return lines;
}

/**
 * Renders a `**Created (N):**` list of ``- `source` -> `hash` `` entries. Empty
 * when nothing was created.
 */
export function renderCreatedCommits(
  created: readonly { source: string; hash: string }[],
): string[] {
  return renderListSection(
    'Created',
    created.map((item) => `- ${safeCodeSpan(item.source)} -> ${safeCodeSpan(item.hash)}`),
  );
}

/** Renders a commit's decorating refs as `` (`ref`, `ref`)``, or an empty string when there are none. */
export function renderRefsSuffix(refs: readonly string[] | undefined): string {
  return refs !== undefined && refs.length > 0
    ? ` (${refs.map((r) => safeCodeSpan(r)).join(', ')})`
    : '';
}

/**
 * Renders a one-line commit summary:
 * ``- `short` (`hash`) subject (`ref`) — author <email> (date)``, the refs and
 * email only when present.
 */
export function renderCommitLine(commit: {
  shortHash: string;
  hash: string;
  subject: string;
  author: string;
  authorEmail?: string | undefined;
  date: string;
  refs?: readonly string[] | undefined;
}): string {
  const emailPart = commit.authorEmail !== undefined ? ` <${inlineSafe(commit.authorEmail)}>` : '';
  return `- ${safeCodeSpan(commit.shortHash)} (${safeCodeSpan(commit.hash)}) ${inlineSafe(commit.subject)}${renderRefsSuffix(commit.refs)} — ${inlineSafe(commit.author)}${emailPart} (${inlineSafe(commit.date)})`;
}

/**
 * Renders a one-line tag summary,
 * ``- `name` (target: commit `sha`, annotated: bool, tagger: name, date) — subject``,
 * each field only when present.
 */
export function renderTagLine(tag: {
  name: string;
  targetType?: string | undefined;
  target?: string | undefined;
  annotated?: boolean | undefined;
  tagger?: string | undefined;
  date?: string | undefined;
  subject?: string | undefined;
}): string {
  const attrs: string[] = [];
  if (tag.target !== undefined) {
    const typePart = tag.targetType !== undefined ? `${tag.targetType} ` : '';
    attrs.push(`target: ${typePart}${safeCodeSpan(tag.target)}`);
  }
  if (tag.annotated !== undefined) attrs.push(`annotated: ${tag.annotated}`);
  if (tag.tagger !== undefined) attrs.push(`tagger: ${inlineSafe(tag.tagger)}`);
  if (tag.date !== undefined) attrs.push(inlineSafe(tag.date));
  const attrPart = attrs.length > 0 ? ` (${attrs.join(', ')})` : '';
  const subjectPart = tag.subject !== undefined ? ` — ${inlineSafe(tag.subject)}` : '';
  return `- ${safeCodeSpan(tag.name)}${attrPart}${subjectPart}`;
}

/** Renders `name <email> (date)` for a commit author or committer. */
function renderPerson(person: CommitPerson): string {
  return `${inlineSafe(person.name)} <${inlineSafe(person.email)}> (${inlineSafe(person.date)})`;
}

/**
 * Renders the `**Hash:**`, `**Author:**`, `**Committer:**`, and `**Parents:**`
 * lines of a commit detail, the committer only when present and a root commit's
 * parents as `(root)`.
 */
export function renderCommitIdentityLines(commit: {
  hash: string;
  author: CommitPerson;
  committer?: CommitPerson | undefined;
  parents: readonly string[];
}): string[] {
  const lines = [
    `**Hash:** ${safeCodeSpan(commit.hash)}`,
    `**Author:** ${renderPerson(commit.author)}`,
  ];
  if (commit.committer !== undefined) {
    lines.push(`**Committer:** ${renderPerson(commit.committer)}`);
  }
  const parents =
    commit.parents.length > 0 ? commit.parents.map((p) => safeCodeSpan(p)).join(', ') : '(root)';
  lines.push(`**Parents:** ${parents}`);
  return lines;
}

/**
 * Renders ``**Signature:** `status` (format: `fmt`, signer: name, key: `id`, detail: text)``
 * from the fields present.
 */
export function renderSignature(signature: z.infer<typeof SignatureSchema>): string {
  const attrs: string[] = [];
  if (signature.format !== undefined) attrs.push(`format: ${safeCodeSpan(signature.format)}`);
  if (signature.signer !== undefined) attrs.push(`signer: ${inlineSafe(signature.signer)}`);
  if (signature.key !== undefined) attrs.push(`key: ${safeCodeSpan(signature.key)}`);
  if (signature.detail !== undefined) attrs.push(`detail: ${inlineSafe(signature.detail)}`);
  const attrPart = attrs.length > 0 ? ` (${attrs.join(', ')})` : '';
  return `**Signature:** ${safeCodeSpan(signature.status)}${attrPart}`;
}
