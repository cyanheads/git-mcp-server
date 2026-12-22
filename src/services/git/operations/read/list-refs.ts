/**
 * @fileoverview `listRefs` backing `git_list_refs`: unified listing of
 * branches, tags, remotes, stashes, recovery captures, and worktrees with
 * per-kind field validation, filtering, and offset-cursor pagination.
 * @module services/git/operations/read/list-refs
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { matchGlobPattern } from '@/config/server-config.js';
import { getGitRunner } from '../../git-runner.js';
import { decodeListRefsCursor, encodeListRefsCursor } from '../../parsers/log.js';
import {
  BRANCH_FOR_EACH_REF_FORMAT,
  type ListedBranch,
  type ListedTag,
  parseBranchesForEachRef,
  parseRecoveryRefs,
  RECOVERY_FOR_EACH_REF_FORMAT,
} from '../../parsers/refs.js';
import type {
  BranchRef,
  RecoveryRef,
  RemoteRef,
  ResolvedRepo,
  StashRef,
  TagRef,
  WorktreeRef,
} from '../../types.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { requireRefSha } from '../ref-resolution.js';
import { listConfiguredRemotes, readRemoteConfig } from '../remote-config.js';
import { listStashes } from '../stash-listing.js';
import { listTags } from '../tag-listing.js';
import { listWorktrees } from '../worktree-listing.js';

/** Supported ref listing kinds for `git_list_refs`. */
export type RefKind = 'branches' | 'tags' | 'remotes' | 'stashes' | 'recovery' | 'worktrees';

/** Order of a branch listing: by ref name, or most recent tip commit first. */
export type BranchSort = 'name' | 'date';

/** Options for `listRefs`. */
export interface ListRefsOptions {
  contains?: string;
  cursor?: string;
  kind?: RefKind;
  limit?: number;
  merged?: string;
  notMerged?: string;
  pattern?: string;
  pointsAt?: string;
  scope?: 'local' | 'remote' | 'all';
  sort?: BranchSort;
  tool?: string;
}

/** Pagination metadata for one page of a `listRefs` listing. */
interface RefPage {
  cap: number;
  nextCursor?: string;
  /** Empty-listing guidance, or notes on the listed names and order. */
  notice?: string;
  /** The order of a branch listing, for the page notice. */
  order?: string;
  shown: number;
  totalCount: number;
  truncated: boolean;
}

/** Result of `listRefs`: page metadata plus the one entry array its `kind` selects. */
export type ListRefsResult = RefPage &
  (
    | { kind: 'branches'; branches: BranchRef[] }
    | { kind: 'tags'; tags: TagRef[] }
    | { kind: 'remotes'; remotes: RemoteRef[] }
    | { kind: 'stashes'; stashes: StashRef[] }
    | { kind: 'recovery'; recovery: RecoveryRef[] }
    | { kind: 'worktrees'; worktrees: WorktreeRef[] }
  );

const SHARED_LIST_REF_FIELDS = ['path', 'kind', 'limit', 'cursor'] as const;

const LIST_REFS_ALLOWED_FIELDS: Record<RefKind, readonly string[]> = {
  branches: [
    ...SHARED_LIST_REF_FIELDS,
    'scope',
    'sort',
    'merged',
    'notMerged',
    'contains',
    'pattern',
  ],
  tags: [...SHARED_LIST_REF_FIELDS, 'pattern', 'contains', 'pointsAt'],
  remotes: [...SHARED_LIST_REF_FIELDS],
  stashes: [...SHARED_LIST_REF_FIELDS],
  recovery: [...SHARED_LIST_REF_FIELDS, 'tool'],
  worktrees: [...SHARED_LIST_REF_FIELDS],
};

const BRANCH_NAMESPACES = {
  local: ['refs/heads'],
  remote: ['refs/remotes'],
  all: ['refs/heads', 'refs/remotes'],
} as const;

const BRANCH_ORDER_LABELS: Record<BranchSort, string> = {
  name: 'by name',
  date: 'most recent first',
};

/**
 * Names the listed branches or tags whose name another ref also uses, each with
 * the form that reads it as a revision, or `undefined` when there are none.
 */
function sharedNameNote(
  noun: 'branch' | 'tag',
  items: ReadonlyArray<ListedBranch | ListedTag>,
): string | undefined {
  const shared = items.filter((item) => item.revision !== undefined);
  if (shared.length === 0) return undefined;
  const pairs = shared.map((item) => `${item.name} (${item.revision})`).join(', ');
  return `Names another ref also uses: ${pairs}. Inputs that take a ${noun} name accept the listed name; in a revision input, pass the form in parentheses to read the ${noun}.`;
}

/** Drops the parsed revision form, which reaches the caller through `sharedNameNote`. */
function withoutRevision<T extends ListedBranch | ListedTag>({
  revision: _revision,
  ...ref
}: T): Omit<T, 'revision'> {
  return ref;
}

/**
 * Slices one page out of a full listing. `nextCursor` is set while entries
 * remain and carries `sort` when that is not the default name order;
 * `emptyNotice` applies only when the whole listing is empty.
 */
function paginate<T>(
  all: readonly T[],
  offset: number,
  limit: number,
  emptyNotice?: string,
  sort: BranchSort = 'name',
): RefPage & { items: T[] } {
  const items = all.slice(offset, offset + limit);
  const truncated = offset + items.length < all.length;
  return {
    items,
    totalCount: all.length,
    shown: items.length,
    cap: limit,
    truncated,
    ...(truncated
      ? {
          nextCursor: encodeListRefsCursor({
            offset: offset + limit,
            ...(sort === 'date' ? { sort } : {}),
          }),
        }
      : {}),
    ...(all.length === 0 && emptyNotice !== undefined ? { notice: emptyNotice } : {}),
  };
}

/**
 * Lists branches, tags, remotes, stashes, recovery captures, or worktrees with
 * per-kind field validation, filtering, and offset-cursor pagination.
 */
export async function listRefs(
  repo: ResolvedRepo,
  options: ListRefsOptions,
  ctx: Context,
): Promise<ListRefsResult> {
  const runner = getGitRunner();
  const kind: RefKind = options.kind ?? 'branches';
  const limit = options.limit ?? 25;
  const cursor = options.cursor !== undefined ? decodeListRefsCursor(options.cursor) : undefined;
  const offset = cursor?.offset ?? 0;
  const { pattern } = options;

  assertMultiModeFields(
    kind,
    options as Record<string, unknown>,
    [],
    LIST_REFS_ALLOWED_FIELDS[kind],
  );

  // The field check above leaves only the filter refs that apply to `kind`.
  const filterRefs = [options.merged, options.notMerged, options.contains, options.pointsAt];
  for (const refFilter of filterRefs) {
    if (refFilter !== undefined) {
      await requireRefSha(repo.root, refFilter, ctx, `Filter reference "${refFilter}" not found.`, {
        reason: 'ref_not_found',
        ref: refFilter,
      });
    }
  }
  const filtered = pattern !== undefined || filterRefs.some((ref) => ref !== undefined);

  switch (kind) {
    case 'branches': {
      const scope = options.scope ?? 'local';
      // A cursor holds the order its first page listed in, so a later page can't switch it.
      const sort = cursor !== undefined ? (cursor.sort ?? 'name') : (options.sort ?? 'name');
      const args = ['for-each-ref', `--format=${BRANCH_FOR_EACH_REF_FORMAT}`];
      // git reads the last --sort as the primary key.
      if (sort === 'date') args.push('--sort=refname', '--sort=-committerdate');
      if (options.merged !== undefined) args.push(`--merged=${options.merged}`);
      if (options.notMerged !== undefined) args.push(`--no-merged=${options.notMerged}`);
      if (options.contains !== undefined) args.push(`--contains=${options.contains}`);
      args.push('--end-of-options', ...BRANCH_NAMESPACES[scope]);

      const [res, remoteConfig] = await Promise.all([
        runner.exec(args, { cwd: repo.root }, ctx),
        scope === 'local' ? undefined : readRemoteConfig(repo.root, ctx),
      ]);
      const branches = parseBranchesForEachRef(res.stdout, remoteConfig?.raw).filter(
        (b) => pattern === undefined || matchGlobPattern(pattern, b.name),
      );
      let emptyNotice: string | undefined;
      if (filtered) {
        emptyNotice = 'No branches matched the filter; drop it to list all.';
      } else if (scope === 'local') {
        emptyNotice = "Remote branches are listed with scope: 'remote' or 'all'.";
      }
      const { items, ...page } = paginate(branches, offset, limit, emptyNotice, sort);
      const order = BRANCH_ORDER_LABELS[sort];
      const notice = [
        page.notice,
        options.sort !== undefined && options.sort !== sort
          ? `Order stays ${order}, as the cursor began; omit cursor to change sort.`
          : undefined,
        sharedNameNote('branch', items),
      ]
        .filter((note) => note !== undefined)
        .join(' ');
      return {
        kind,
        branches: items.map(withoutRevision),
        ...page,
        order,
        ...(notice.length > 0 ? { notice } : {}),
      };
    }

    case 'tags': {
      const { contains, pointsAt } = options;
      const tags = (await listTags(repo.root, ctx, { contains, pointsAt })).filter(
        (t) => pattern === undefined || matchGlobPattern(pattern, t.name),
      );
      const { items, ...page } = paginate(
        tags,
        offset,
        limit,
        filtered ? 'No tags matched the filter; drop it to list all.' : undefined,
      );
      const notice = page.notice ?? sharedNameNote('tag', items);
      return {
        kind,
        tags: items.map(withoutRevision),
        ...page,
        ...(notice !== undefined ? { notice } : {}),
      };
    }

    case 'remotes': {
      const { items, ...page } = paginate(
        await listConfiguredRemotes(repo.root, ctx),
        offset,
        limit,
        'No remotes are configured in this repository.',
      );
      return { kind, remotes: items, ...page };
    }

    case 'stashes': {
      const { items, ...page } = paginate(
        await listStashes(repo.root, ctx),
        offset,
        limit,
        'No stash entries exist in this repository.',
      );
      return { kind, stashes: items, ...page };
    }

    case 'recovery': {
      const res = await runner.exec(
        [
          'for-each-ref',
          `--format=${RECOVERY_FOR_EACH_REF_FORMAT}`,
          '--end-of-options',
          'refs/git-mcp-server/recovery',
        ],
        { cwd: repo.root },
        ctx,
      );
      const { items, ...page } = paginate(
        parseRecoveryRefs(res.stdout, options.tool),
        offset,
        limit,
        options.tool !== undefined
          ? `No recovery captures matched tool "${options.tool}"; drop the tool filter to list all.`
          : 'No server recovery captures exist in this repository.',
      );
      return { kind, recovery: items, ...page };
    }

    case 'worktrees': {
      const { items, ...page } = paginate(await listWorktrees(repo.root, ctx), offset, limit);
      return { kind, worktrees: items, ...page };
    }
  }
}
