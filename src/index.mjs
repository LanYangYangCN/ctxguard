/**
 * ctxguard 公共 API。
 */

export { McpProxy, SEARCH_TOOL, STATS_TOOL } from './proxy.mjs';
export { ContextStore } from './store.mjs';
export { compress, summarizeJson, summarizeLog, summarizeCode, summarizeDiff, summarizeText, buildFooter } from './compress/index.mjs';
export { classify } from './classify.mjs';
export { chunkText, chunkParts } from './chunk.mjs';
export { estimateTokens, truncateToBudget, savingRate, COEFF } from './tokenizer.mjs';
export { countTokens, truncateToTokens, tokenizerMode, trimIncompleteUtf8 } from './tokens.mjs';
export { TiktokenCl100k, getTokenizer, tokenizerAvailable } from './tiktoken.mjs';
export { StdioTransport, JsonRpcError, isRequest, isNotification, isResponse } from './transport.mjs';

// v0.3.0 回源闭环：覆盖映射 / 回源归因 / 净收益 / 自适应预算
export {
  COVERAGE_MODES,
  MIN_FINGERPRINT_CHARS,
  FINGERPRINT_CHARS,
  coverageMode,
  lineFingerprint,
  buildCoverage,
  toRanges,
  expandRanges,
  coveredInRange,
} from './coverage.mjs';
export {
  REFETCH_LOG_VERSION,
  REFETCH_VERDICTS,
  REFETCH_OUTCOMES,
  attributeHit,
  buildDocIndex,
  analyzeRefetch,
  renderRefetchReport,
} from './refetch.mjs';
export {
  POLICY_ACTIONS,
  POLICY_DEFAULTS,
  deriveBudgetPolicy,
  policyFingerprint,
  verifyPolicy,
  renderPolicy,
} from './policy.mjs';
export { LOG_VERSION, createRefetchLog, readRefetchLog } from './refetch-log.mjs';
