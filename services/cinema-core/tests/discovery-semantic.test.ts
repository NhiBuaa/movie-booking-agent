import { describe, expect, it } from 'vitest';
import {
  sanitizeQueryForSemanticEmbedding,
  SemanticSearchAdapter,
  validateEmbeddingVector,
} from '../src/discovery/semantic-search.ts';

describe('T017 Semantic Search Adapter — Sanitization, Vector Guard & Provider Gate (T025)', () => {
  it('filters emails, phone numbers, URLs, and long numeric IDs before calling any embedding provider', () => {
    expect(sanitizeQueryForSemanticEmbedding('phim chuyến tàu')).toEqual({
      eligible: true,
      sanitizedQuery: 'phim chuyến tàu',
    });

    for (const piiQuery of [
      'nguyenvana@gmail.com',
      '0901234567 đặt vé',
      'CCCD 079201001234',
      'https://evil.example/reset?token=abc',
    ]) {
      const result = sanitizeQueryForSemanticEmbedding(piiQuery);
      expect(result.eligible).toBe(false);
    }
  });

  it('refuses real Cloudflare Workers AI calls when T025 provider gate is closed (SEMANTIC_GATE_PENDING)', async () => {
    let externalFetchCount = 0;
    const adapter = new SemanticSearchAdapter({
      mode: 'cloudflare',
      realProviderApproved: false,
      cloudflareAccountId: 'dummy',
      cloudflareApiToken: 'dummy',
      fetchImpl: async () => {
        externalFetchCount++;
        return new Response('{}');
      },
    });

    const out = await adapter.embedQuery('phim buồn về gia đình');
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.issueCode).toBe('SEMANTIC_GATE_PENDING');
    }
    expect(externalFetchCount).toBe(0);
  });

  it('skips embedding call completely when index or semantic branch is disabled', async () => {
    let externalCalls = 0;
    const adapter = new SemanticSearchAdapter({
      mode: 'disabled',
      fetchImpl: async () => {
        externalCalls++;
        return new Response('{}');
      },
    });
    const out = await adapter.embedQuery('phim tâm lý âm nhạc');
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.issueCode).toBe('SEMANTIC_UNAVAILABLE');
    }
    expect(externalCalls).toBe(0);
  });

  it('produces normalized finite synthetic query vectors distinct from document instruction path and validates metadata', async () => {
    const adapter = new SemanticSearchAdapter({
      mode: 'stub',
      modelName: '@cf/qwen/qwen3-embedding-0.6b',
      preprocessVersion: 'v1',
      vectorSpace: 'qwen3-1024-cosine',
      dimensions: 64,
    });

    const qVec = await adapter.embedQuery('phim chuyến tàu đêm ven biển');
    const dVec = await adapter.embedDocument('Chuyến tàu cuối hè — nhạc công tìm ký ức');
    expect(qVec.ok).toBe(true);
    expect(dVec.ok).toBe(true);
    if (qVec.ok && dVec.ok) {
      expect(qVec.embedding.length).toBe(64);
      expect(qVec.role).toBe('query');
      expect(dVec.role).toBe('document');
      expect(validateEmbeddingVector(qVec.embedding, 64)).toBe(true);
    }

    expect(validateEmbeddingVector([NaN, 0.5], 2)).toBe(false);
    expect(validateEmbeddingVector([0.5], 2)).toBe(false);
  });
});
