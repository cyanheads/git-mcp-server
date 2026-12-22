/**
 * @fileoverview Tag listing shared by `git_list_refs` (`kind: 'tags'`), the
 * orientation snapshot, and `git_changelog_analyze`: `git for-each-ref
 * refs/tags`, newest first, parsed into tag records.
 * @module services/git/operations/tag-listing
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner } from '../git-runner.js';
import { type ListedTag, parseTagsForEachRef, TAG_FOR_EACH_REF_FORMAT } from '../parsers/refs.js';

/**
 * Lists tags newest first by creator date. Tags created in the same second, as
 * a scripted release makes them, list by version from highest to lowest, with a
 * prerelease (`v1.0.0-rc.1`) after its release. `count` stops at that many tags.
 */
export async function listTags(
  root: string,
  ctx: Context,
  options: { contains?: string | undefined; count?: number; pointsAt?: string | undefined } = {},
): Promise<ListedTag[]> {
  // git reads the last --sort as the primary key.
  const args = [
    'for-each-ref',
    '--sort=-version:refname',
    '--sort=-creatordate',
    `--format=${TAG_FOR_EACH_REF_FORMAT}`,
  ];
  if (options.count !== undefined) args.push(`--count=${options.count}`);
  if (options.contains !== undefined) args.push(`--contains=${options.contains}`);
  if (options.pointsAt !== undefined) args.push(`--points-at=${options.pointsAt}`);
  args.push('--end-of-options', 'refs/tags');

  const res = await getGitRunner().exec(
    args,
    // Without a suffix, git ranks `v1.0.0-rc.1` above `v1.0.0`.
    { cwd: root, configOverrides: { 'versionsort.suffix': '-' } },
    ctx,
  );
  return parseTagsForEachRef(res.stdout);
}
