import { createHash } from 'node:crypto';
import type { DiscoveryIssueCode } from '@platform/contracts';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const URL_RE = /https?:\/\/\S+/i;
const PHONE_OR_ID_RE = /(?:\+?\d[\d\s-]{7,}\d|\b\d{9,14}\b)/;
const SENSITIVE_PII_HINT_RE =
  /(?:\b(?:cccd|cmnd|passport|otp|password|mat khau|token|secret|stk|so tai khoan|ma don|booking id|email|sdt)\b|(?:tôi|toi|mình|minh|em|anh|chị|chi)\s+(?:là|la|tên|ten)\s+[A-ZÀ-Ỹ][a-zà-ỹ]+)/i;
const SAFE_MOVIE_CHARS_RE = /^[\p{L}\p{N}\s,.:;!?'"()+\-/&–—]+$/u;

export type SemanticProviderMode = 'cloudflare' | 'stub' | 'disabled';

export interface SemanticSearchConfig {
  mode?: SemanticProviderMode;
  realProviderApproved?: boolean;
  cloudflareAccountId?: string;
  cloudflareApiToken?: string;
  modelName?: string;
  preprocessVersion?: string;
  vectorSpace?: string;
  dimensions?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type QuerySanitizationResult =
  | { eligible: true; sanitizedQuery: string }
  | { eligible: false; reason: 'EMPTY' | 'PII_OR_SENSITIVE_PATTERN' };

export type EmbeddingVectorResult =
  | {
      ok: true;
      embedding: number[];
      role: 'query' | 'document';
      modelName: string;
      preprocessVersion: string;
      vectorSpace: string;
    }
  | {
      ok: false;
      issueCode: DiscoveryIssueCode | 'QUERY_FILTERED';
      reason: string;
    };

export function sanitizeQueryForSemanticEmbedding(
  rawQuery: string,
): QuerySanitizationResult {
  const collapsed = rawQuery.replace(/\s+/g, ' ').trim();
  if (collapsed.length < 2) {
    return { eligible: false, reason: 'EMPTY' };
  }
  if (
    EMAIL_RE.test(collapsed) ||
    URL_RE.test(collapsed) ||
    PHONE_OR_ID_RE.test(collapsed) ||
    SENSITIVE_PII_HINT_RE.test(collapsed) ||
    !SAFE_MOVIE_CHARS_RE.test(collapsed)
  ) {
    return { eligible: false, reason: 'PII_OR_SENSITIVE_PATTERN' };
  }
  return {
    eligible: true,
    sanitizedQuery: collapsed.slice(0, 160),
  };
}

export function validateEmbeddingVector(
  vector: unknown,
  expectedDimensions: number,
): vector is number[] {
  if (!Array.isArray(vector) || vector.length !== expectedDimensions) {
    return false;
  }
  for (let i = 0; i < vector.length; i++) {
    const val = vector[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      return false;
    }
  }
  return true;
}

function buildDeterministicStubVector(
  text: string,
  role: 'query' | 'document',
  dims: number,
): number[] {
  const vec = new Array<number>(dims).fill(0);
  const normalized = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  for (const token of tokens) {
    const h = createHash('sha256').update(`${role}:${token}`).digest();
    const bucket = h.readUInt16BE(0) % dims;
    const sign = h[2]! % 2 === 0 ? 1 : -1;
    vec[bucket] = (vec[bucket] ?? 0) + sign;
    for (let i = 0; i <= token.length - 3; i++) {
      const gram = token.slice(i, i + 3);
      const gh = createHash('sha256').update(gram).digest();
      const gb = gh.readUInt16BE(0) % dims;
      vec[gb] = (vec[gb] ?? 0) + 0.5;
    }
  }
  let normSq = 0;
  for (const v of vec) normSq += v * v;
  const norm = Math.sqrt(normSq) || 1;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

/**
 * Orchestrates semantic query/document embeddings for @cf/qwen/qwen3-embedding-0.6b.
 * Real external calls stay strictly gated behind T025 (realProviderApproved === true).
 */
export class SemanticSearchAdapter {
  readonly mode: SemanticProviderMode;
  readonly realProviderApproved: boolean;
  readonly cloudflareAccountId?: string;
  readonly cloudflareApiToken?: string;
  readonly modelName: string;
  readonly preprocessVersion: string;
  readonly vectorSpace: string;
  readonly dimensions: number;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: SemanticSearchConfig = {}) {
    this.mode =
      config.mode ??
      ((process.env.SEMANTIC_PROVIDER_MODE as SemanticProviderMode | undefined) ||
        'stub');
    this.realProviderApproved =
      config.realProviderApproved ??
      process.env.D01_REAL_PROVIDER_APPROVED === 'true';
    this.cloudflareAccountId =
      config.cloudflareAccountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
    this.cloudflareApiToken =
      config.cloudflareApiToken ?? process.env.CLOUDFLARE_API_TOKEN;
    this.modelName = config.modelName ?? '@cf/qwen/qwen3-embedding-0.6b';
    this.preprocessVersion = config.preprocessVersion ?? 'v1';
    this.vectorSpace = config.vectorSpace ?? 'qwen3-1024-cosine';
    this.dimensions = config.dimensions ?? 64;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 2_000;
  }

  async embedQuery(
    rawQuery: string,
    opts: { indexAvailable?: boolean } = {},
  ): Promise<EmbeddingVectorResult> {
    if (opts.indexAvailable === false || this.mode === 'disabled') {
      return {
        ok: false,
        issueCode: 'SEMANTIC_UNAVAILABLE',
        reason: 'Semantic search branch is disabled or index is unavailable.',
      };
    }

    const sanitized = sanitizeQueryForSemanticEmbedding(rawQuery);
    if (!sanitized.eligible) {
      return {
        ok: false,
        issueCode: 'QUERY_FILTERED',
        reason: `Query filtered before external embedding (${sanitized.reason}).`,
      };
    }

    return this.computeVector(
      `Instruct: Tìm phim phù hợp theo tên, mô tả hoặc tâm trạng.\nQuery: ${sanitized.sanitizedQuery}`,
      'query',
    );
  }

  async embedDocument(documentText: string): Promise<EmbeddingVectorResult> {
    if (this.mode === 'disabled') {
      return {
        ok: false,
        issueCode: 'SEMANTIC_UNAVAILABLE',
        reason: 'Semantic indexing branch is disabled.',
      };
    }
    const sanitized = documentText.replace(/\s+/g, ' ').trim().slice(0, 1000);
    if (!sanitized) {
      return {
        ok: false,
        issueCode: 'QUERY_FILTERED',
        reason: 'Empty document text.',
      };
    }
    return this.computeVector(sanitized, 'document');
  }

  private async computeVector(
    formattedInput: string,
    role: 'query' | 'document',
  ): Promise<EmbeddingVectorResult> {
    if (this.mode === 'stub') {
      return {
        ok: true,
        embedding: buildDeterministicStubVector(
          formattedInput,
          role,
          this.dimensions,
        ),
        role,
        modelName: this.modelName,
        preprocessVersion: this.preprocessVersion,
        vectorSpace: this.vectorSpace,
      };
    }

    // Closed T025 Gate — never invoke Cloudflare Workers AI without explicit approval.
    if (!this.realProviderApproved) {
      return {
        ok: false,
        issueCode: 'SEMANTIC_GATE_PENDING',
        reason: 'Real Cloudflare Workers AI calls are locked until T025 PO approval.',
      };
    }
    if (!this.cloudflareAccountId || !this.cloudflareApiToken) {
      return {
        ok: false,
        issueCode: 'SEMANTIC_UNAVAILABLE',
        reason: 'Cloudflare Workers AI credentials are not configured.',
      };
    }

    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
      this.cloudflareAccountId,
    )}/ai/run/${this.modelName}`;
    try {
      const res = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.cloudflareApiToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(
          role === 'query'
            ? { queries: [formattedInput] }
            : { documents: [formattedInput], text: [formattedInput] },
        ),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        return {
          ok: false,
          issueCode: 'SEMANTIC_UNAVAILABLE',
          reason: `Embedding provider returned HTTP ${res.status}`,
        };
      }
      const json = (await res.json()) as {
        result?: { data?: unknown[] };
      };
      const rawVec = json?.result?.data?.[0];
      if (!validateEmbeddingVector(rawVec, this.dimensions)) {
        return {
          ok: false,
          issueCode: 'SEMANTIC_UNAVAILABLE',
          reason: 'Invalid embedding vector shape from provider.',
        };
      }
      return {
        ok: true,
        embedding: rawVec,
        role,
        modelName: this.modelName,
        preprocessVersion: this.preprocessVersion,
        vectorSpace: this.vectorSpace,
      };
    } catch {
      return {
        ok: false,
        issueCode: 'SEMANTIC_UNAVAILABLE',
        reason: 'Embedding provider request failed or timed out.',
      };
    }
  }
}
