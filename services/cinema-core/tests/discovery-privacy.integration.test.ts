import { describe, expect, it } from 'vitest';
import { DiscoveryDiagnosticsStore } from '../src/discovery/diagnostics.ts';
import { encodeOpaqueSearchCursor } from '../src/discovery/search-page-context.ts';
import { SemanticSearchAdapter } from '../src/discovery/semantic-search.ts';

describe('T040 Privacy & Diagnostic Allowlist Compliance (NFR-PRIV-01 §9.6.2 / SC-007)', () => {
  it('ensures opaque search cursors contain zero raw queries, userIds, emails, or cookies', () => {
    const cursor = encodeOpaqueSearchCursor({
      offset: 12,
      pageIndex: 1,
      indexGeneration: 2,
      snapshotDigest: 'abc123def4567890',
    });

    const parts = cursor.split('.');
    const decoded = Buffer.from(parts[1]!, 'base64url').toString('utf8');
    expect(decoded).not.toContain('chuyến tàu');
    expect(decoded).not.toContain('userId');
    expect(decoded).not.toContain('account');
    expect(decoded).not.toContain('email');
    expect(JSON.parse(decoded)).toEqual({
      offset: 12,
      pageIndex: 1,
      indexGeneration: 2,
      snapshotDigest: 'abc123def4567890',
    });
  });

  it('prevents PII queries from reaching semantic providers even when mode=cloudflare approved', async () => {
    let calls = 0;
    const adapter = new SemanticSearchAdapter({
      mode: 'cloudflare',
      realProviderApproved: true,
      cloudflareAccountId: 'acc',
      cloudflareApiToken: 'tok',
      fetchImpl: async () => {
        calls++;
        return new Response('{}');
      },
    });

    const pii = await adapter.embedQuery('phim của tran.van.a@example.com');
    expect(pii.ok).toBe(false);
    expect(calls).toBe(0);
  });

  it('keeps diagnostics free of PII/raw queries and accessible only to PROJECT_OWNER within 7d retention', () => {
    const store = new DiscoveryDiagnosticsStore({ expectedExportToken: 'po_only_tok' });
    const now = new Date('2026-12-01T10:00:00.000Z');
    const saved = store.record(
      {
        service: 'cinema-core',
        scopeType: 'GUEST',
        executionMode: 'LEXICAL',
        completeness: 'COMPLETE',
        outcome: 'SUCCESS',
        issueCode: 'NONE',
        httpStatus: 200,
        durationMs: 21,
        resultCount: 3,
        rawQuery: 'chuyen tau bi mat',
        cookie: 'd01_guest_lease=secret_lease',
      },
      now,
    );

    expect(JSON.stringify(saved)).not.toContain('chuyen tau bi mat');
    expect(JSON.stringify(saved)).not.toContain('secret_lease');
    expect(() => store.queryEvents({ role: 'CUSTOMER' }, now)).toThrowError(
      'FORBIDDEN_DIAGNOSTIC_ACCESS',
    );
    expect(
      store.queryEvents({ role: 'PROJECT_OWNER', token: 'po_only_tok' }, now),
    ).toHaveLength(1);
    expect(
      store.queryEvents(
        { role: 'PROJECT_OWNER', token: 'po_only_tok' },
        new Date('2026-12-08T10:00:01.000Z'),
      ),
    ).toHaveLength(0);
  });
});
