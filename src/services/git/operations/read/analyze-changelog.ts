/**
 * @fileoverview `analyzeChangelog` backing `git_changelog_analyze`: gathers
 * recent commits, tags, and the current branch alongside the requested
 * changelog review frameworks for LLM-driven changelog auditing.
 * @module services/git/operations/read/analyze-changelog
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner } from '../../git-runner.js';
import { declaresBreakingChange } from '../../parsers/conventional-commit.js';
import { buildLogFormat, parseLogOutput } from '../../parsers/log.js';
import type { ResolvedRepo } from '../../types.js';
import type { NextToolSuggestion } from '../next-tool-suggestions.js';
import { readCurrentBranch, requireRefSha } from '../ref-resolution.js';
import { listTags } from '../tag-listing.js';

/** Supported review frameworks for `git_changelog_analyze`. */
export type ChangelogReviewType =
  'security' | 'features' | 'storyline' | 'gaps' | 'breaking_changes' | 'quality';

const CHANGELOG_REVIEW_FRAMEWORKS: Record<ChangelogReviewType, string> = {
  security: `## Security Review
Examine the changelog entries and cross-reference with the provided git commits. Identify:
- Security-related commits (touching auth, crypto, input validation, dependency updates) that lack changelog documentation
- Changelog entries that understate the security implications of changes
- Patterns suggesting security debt (repeated quick-fixes to security-adjacent areas)
- Missing CVE references or security advisory links for dependency updates
- Changes to access control, session management, or data handling that should be called out explicitly`,

  features: `## Feature Trajectory Review
Analyze the progression of features documented in the changelog alongside recent commit activity to identify:
- Logical next features based on the development direction and momentum
- Features that appear partially implemented (started in one version, not completed in subsequent ones)
- Feature areas receiving heavy investment vs areas being neglected
- Opportunities for feature consolidation or decomposition
- Gaps between what commits show being built and what the changelog advertises`,

  storyline: `## Project Storyline Review
Narrate the project's evolution using the changelog as the primary source and tags as milestones:
- Describe the arc of the project from earliest to latest entry
- Identify major pivots, theme shifts, or focus changes between releases
- Highlight the most significant releases and what made them important
- Characterize the project's current phase (early development, rapid growth, stabilization, mature maintenance)
- Note the rhythm of releases — accelerating, steady, or slowing`,

  gaps: `## Gap Analysis
Cross-reference the changelog with the provided git commit history to find discrepancies:
- Commits that introduce meaningful changes but have no corresponding changelog entry
- Version bumps in tags that lack changelog documentation
- Categories of changes systematically under-documented (e.g., always documents features but never documents fixes or internal refactors)
- Time periods with high commit activity but sparse changelog updates
- Changelog entries that don't correspond to identifiable commits (phantom entries)`,

  breaking_changes: `## Breaking Changes Review
Analyze the changelog for breaking change documentation quality:
- Does every commit marked breaking (a "!" subject or a BREAKING CHANGE footer) have a changelog entry?
- Are breaking changes clearly marked and easy to find (dedicated section, visual callout)?
- Do major version bumps (in tags) correlate with documented breaking changes?
- Are migration paths or upgrade instructions provided for each breaking change?
- What is the frequency and pattern of breaking changes over time — increasing or stabilizing?
- Are breaking changes concentrated in certain areas of the project?
- Are deprecation notices given before removals?`,

  quality: `## Quality Trends Review
Examine commit history and changelog entries for code quality and process health indicators:
- Ratio of bug fixes to features over time — is the project stabilizing or accumulating debt?
- Commit message quality and consistency (conventional commits adherence, descriptive subjects)
- Frequency of "hotfix" or "emergency" patterns suggesting insufficient testing
- Documentation update frequency relative to code changes
- Release cadence regularity — predictable schedule or sporadic?
- Revert frequency and what it suggests about review/testing practices`,
};

/** Options for `analyzeChangelog`. */
export interface AnalyzeChangelogOptions {
  branch?: string;
  maxCommits?: number;
  maxTags?: number;
  pathArg?: string;
  reviewTypes: readonly ChangelogReviewType[];
  sinceTag?: string;
}

/** Compact commit summary returned by `analyzeChangelog`. */
export interface ChangelogCommitSummary {
  author: string;
  body?: string;
  /** Set when the message declares a breaking change in its subject or a footer. */
  breaking?: true;
  date: string;
  hash: string;
  refs?: string[];
  shortHash: string;
  subject: string;
}

/** Compact tag summary returned by `analyzeChangelog`. */
export interface ChangelogTagSummary {
  date?: string;
  name: string;
  subject?: string;
  target: string;
}

/** Result of `analyzeChangelog`. */
export interface AnalyzeChangelogResult {
  branch: string | null;
  commits: ChangelogCommitSummary[];
  commitsTruncated: boolean;
  guidance: string;
  nextToolSuggestions: NextToolSuggestion[];
  tags: ChangelogTagSummary[];
  tagsTruncated: boolean;
}

/**
 * Gathers recent commit history, tags, current branch, and the requested
 * changelog review frameworks for LLM-driven changelog auditing.
 */
export async function analyzeChangelog(
  repo: ResolvedRepo,
  options: AnalyzeChangelogOptions,
  ctx: Context,
): Promise<AnalyzeChangelogResult> {
  const runner = getGitRunner();
  const maxCommits = options.maxCommits ?? 50;
  const maxTags = options.maxTags ?? 25;

  if (options.sinceTag !== undefined) {
    await requireRefSha(
      repo.root,
      options.sinceTag,
      ctx,
      `Reference "${options.sinceTag}" not found.`,
      { reason: 'ref_not_found', ref: options.sinceTag },
    );
  }

  if (options.branch !== undefined) {
    await requireRefSha(
      repo.root,
      options.branch,
      ctx,
      `Branch or ref "${options.branch}" not found.`,
      { reason: 'ref_not_found', ref: options.branch },
    );
  }

  const targetTip = options.branch ?? 'HEAD';
  const revRange = options.sinceTag !== undefined ? `${options.sinceTag}..${targetTip}` : targetTip;
  const allowUnborn = options.sinceTag === undefined && options.branch === undefined;

  const [logRes, listedTags, branch] = await Promise.all([
    runner.exec(
      [
        'log',
        '--decorate=short',
        `--format=${buildLogFormat()}`,
        `--max-count=${maxCommits + 1}`,
        '--end-of-options',
        revRange,
      ],
      { cwd: repo.root, ...(allowUnborn ? { allowNonZeroExit: [128] } : {}) },
      ctx,
    ),
    listTags(repo.root, ctx, { count: maxTags + 1 }),
    readCurrentBranch(repo.root, ctx),
  ]);

  const parsedCommits = logRes.exitCode === 0 ? parseLogOutput(logRes.stdout) : [];
  const commitsTruncated = parsedCommits.length > maxCommits;
  const commits: ChangelogCommitSummary[] = (
    commitsTruncated ? parsedCommits.slice(0, maxCommits) : parsedCommits
  ).map((c) => ({
    hash: c.hash,
    shortHash: c.shortHash,
    subject: c.subject,
    author: c.author.name,
    date: c.author.date,
    ...(c.refs !== undefined && c.refs.length > 0 ? { refs: c.refs } : {}),
    ...(declaresBreakingChange(c.subject, c.body) ? { breaking: true } : {}),
    ...(c.body !== undefined ? { body: c.body } : {}),
  }));

  const tagsTruncated = listedTags.length > maxTags;
  const tags: ChangelogTagSummary[] = (
    tagsTruncated ? listedTags.slice(0, maxTags) : listedTags
  ).map((t) => ({
    name: t.name,
    target: t.target,
    ...(t.date !== undefined ? { date: t.date } : {}),
    ...(t.subject !== undefined ? { subject: t.subject } : {}),
  }));

  const uniqueTypes = [...new Set(options.reviewTypes)];
  const preamble =
    'Read the project changelog file (for example `CHANGELOG.md` or `changelog/`) directly with your file tools, then cross-reference it against the git commits and tags provided below. For each review type, produce structured findings citing specific changelog entries and commit hashes.';
  const guidance = `${preamble}\n\n${uniqueTypes.map((t) => CHANGELOG_REVIEW_FRAMEWORKS[t]).join('\n\n')}`;

  const nextToolSuggestions: NextToolSuggestion[] = [];
  if (
    options.sinceTag !== undefined &&
    (uniqueTypes.includes('gaps') || uniqueTypes.includes('breaking_changes'))
  ) {
    nextToolSuggestions.push({
      toolName: 'git_log',
      reason: `Inspect per-file diff statistics for commits in ${options.sinceTag}..${targetTip} to catch undocumented changes or breaking API edits.`,
      args: {
        ...(options.pathArg !== undefined ? { path: options.pathArg } : {}),
        revision: `${options.sinceTag}..${targetTip}`,
        detail: 'stat',
      },
    });
  }

  return {
    guidance,
    commits,
    tags,
    branch,
    nextToolSuggestions,
    commitsTruncated,
    tagsTruncated,
  };
}
