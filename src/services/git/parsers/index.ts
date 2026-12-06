/**
 * @fileoverview Barrel export for pure git output parsers.
 * @module services/git/parsers
 */

export { formatUnixTimestampWithTz, parseBlamePorcelain } from './blame.js';
export { parseCleanOutput, unescapeGitCQuotedPath } from './clean.js';
export {
  GENERATED_LOCK_FILES,
  isGeneratedLockFile,
  mergeDiffStats,
  type NameStatusEntry,
  type NumstatEntry,
  parseNameStatusZ,
  parseNumstatZ,
  splitAndBudgetPatch,
} from './diff.js';
export {
  buildLogFormat,
  decodeLogCursor,
  decodeOffsetCursor,
  encodeLogCursor,
  encodeOffsetCursor,
  LOG_HEADER_END_MARKER,
  LOG_RECORD_MARKER,
  type LogCursor,
  parseGitSignatureInfo,
  parseLogOutput,
} from './log.js';
export { parseMergeTreeOutput } from './merge-tree.js';
export {
  classifyPushRejectionSummary,
  type ParsedPushOutput,
  type PushRejectionReason,
  parsePushPorcelain,
} from './push.js';
export {
  BRANCH_FOR_EACH_REF_FORMAT,
  type ParsedRecoveryRefName,
  parseBranchesForEachRef,
  parseRecoveryRefName,
  parseRecoveryRefs,
  parseReflogOutput,
  parseRemotesConfigZ,
  parseStashList,
  parseTagsForEachRef,
  parseWorktreeListPorcelain,
  RECOVERY_FOR_EACH_REF_FORMAT,
  RECOVERY_REF_PREFIX,
  REFLOG_FORMAT,
  STASH_LIST_FORMAT,
  TAG_FOR_EACH_REF_FORMAT,
} from './refs.js';
export { detectInProgressOperation, parseStatusPorcelainV2 } from './status.js';
