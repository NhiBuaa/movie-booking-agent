import type {
  DiscoveryExecutionMode,
  DiscoveryIssueCode,
} from '@platform/contracts';

export function resolveSearchExecutionMode(params: {
  hasQuery: boolean;
  typesenseOk: boolean;
  semanticOk: boolean;
  semanticIssue?: DiscoveryIssueCode | 'QUERY_FILTERED';
  issues: DiscoveryIssueCode[];
}): DiscoveryExecutionMode {
  if (!params.hasQuery) {
    return 'BROWSE';
  }
  if (!params.typesenseOk) {
    if (!params.issues.includes('SEARCH_INDEX_DEGRADED')) {
      params.issues.push('SEARCH_INDEX_DEGRADED');
    }
    return 'SOURCE_FALLBACK';
  }
  if (params.semanticOk) {
    return 'HYBRID';
  }
  if (
    params.semanticIssue === 'SEMANTIC_GATE_PENDING' ||
    params.semanticIssue === 'SEMANTIC_UNAVAILABLE'
  ) {
    if (!params.issues.includes(params.semanticIssue)) {
      params.issues.push(params.semanticIssue);
    }
  }
  return 'LEXICAL';
}
