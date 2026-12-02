import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export interface OpaqueSearchCursorPayload {
  offset: number;
  pageIndex: number;
  indexGeneration: number;
  snapshotDigest: string;
  queryDigest?: string;
  filtersDigest?: string;
  executionMode?: string;
  scopeMarker?: string;
  stateRevision?: number;
}

const DEFAULT_CURSOR_SECRET = 'dev_only_discovery_cursor_hmac_secret_32_chars';

function getCursorSecret(explicit?: string): string {
  const s = (
    explicit ??
    process.env.DISCOVERY_CURSOR_SECRET ??
    process.env.INTERNAL_SERVICE_KEY ??
    ''
  ).trim();
  if (s.length >= 16) return s;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('DISCOVERY_CURSOR_SECRET or INTERNAL_SERVICE_KEY is required in production.');
  }
  return DEFAULT_CURSOR_SECRET;
}

export function computeCanonicalDigest(parts: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

export function computeResultSnapshotDigest(orderedMovieIds: readonly string[]): string {
  return createHash('sha256')
    .update(orderedMovieIds.join('|'))
    .digest('hex')
    .slice(0, 16);
}

export function encodeOpaqueSearchCursor(
  payload: OpaqueSearchCursorPayload,
  secret?: string,
): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', getCursorSecret(secret))
    .update(body)
    .digest('base64url')
    .slice(0, 22);
  return `v1.${body}.${sig}`;
}

export function decodeOpaqueSearchCursor(
  token: string,
  expected: {
    indexGeneration: number;
    snapshotDigest: string;
    queryDigest?: string;
    filtersDigest?: string;
    executionMode?: string;
    scopeMarker?: string;
    stateRevision?: number;
  },
  secret?: string,
):
  | { valid: true; payload: OpaqueSearchCursorPayload }
  | { valid: false; reason: 'CURSOR_EXPIRED' | 'RESULT_SET_CHANGED' } {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    return { valid: false, reason: 'CURSOR_EXPIRED' };
  }
  const [, body, sig] = parts;
  if (!body || !sig) {
    return { valid: false, reason: 'CURSOR_EXPIRED' };
  }

  try {
    const expectedSig = createHmac('sha256', getCursorSecret(secret))
      .update(body)
      .digest('base64url')
      .slice(0, 22);
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { valid: false, reason: 'CURSOR_EXPIRED' };
    }

    const parsed = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as OpaqueSearchCursorPayload;
    if (
      typeof parsed.offset !== 'number' ||
      parsed.offset < 0 ||
      typeof parsed.pageIndex !== 'number' ||
      typeof parsed.snapshotDigest !== 'string'
    ) {
      return { valid: false, reason: 'CURSOR_EXPIRED' };
    }

    if (
      parsed.indexGeneration !== expected.indexGeneration ||
      parsed.snapshotDigest !== expected.snapshotDigest ||
      (expected.queryDigest !== undefined && parsed.queryDigest !== expected.queryDigest) ||
      (expected.filtersDigest !== undefined && parsed.filtersDigest !== expected.filtersDigest) ||
      (expected.executionMode !== undefined && parsed.executionMode !== expected.executionMode) ||
      (expected.scopeMarker !== undefined && parsed.scopeMarker !== expected.scopeMarker) ||
      (expected.stateRevision !== undefined && parsed.stateRevision !== expected.stateRevision)
    ) {
      return { valid: false, reason: 'RESULT_SET_CHANGED' };
    }

    return { valid: true, payload: parsed };
  } catch {
    return { valid: false, reason: 'CURSOR_EXPIRED' };
  }
}
