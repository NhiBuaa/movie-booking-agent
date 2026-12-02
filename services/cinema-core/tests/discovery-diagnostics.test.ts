import { describe, expect, it } from 'vitest';
import {
  DiscoveryDiagnosticsStore,
  assertStrictDiagnosticEvent,
  sanitizeToDiagnosticEvent,
} from '../src/discovery/diagnostics.ts';

describe('Cinema Core Discovery Diagnostics (T008 / NFR-PRIV-01 §9.6.2)', () => {
  it('strips raw queries, URLs, cookies, emails, userIds, headers, and review text before storing', () => {
    const store = new DiscoveryDiagnosticsStore({
      expectedExportToken: 'owner_secret_token',
    });

    const recorded = store.record({
      service: 'cinema-core',
      scopeType: 'ACCOUNT',
      executionMode: 'HYBRID',
      completeness: 'PARTIAL',
      outcome: 'PARTIAL',
      issueCode: 'COMMUNITY_DEGRADED',
      httpStatus: 200,
      durationMs: 42.7,
      resultCount: 6,
      pageIndex: 0,
      cursorReset: false,
      rawQuery: 'phim của Nguyễn Văn A',
      query: 'user@example.com',
      userId: 'usr_999',
      email: 'user@example.com',
      guestCookie: 'd01_guest_lease=secret',
      url: 'https://cinora.vn/search?q=bi-mat',
      headers: { authorization: 'Bearer secret' },
      ip: '203.0.113.10',
      reviewText: 'Spoiler text',
    });

    const json = JSON.stringify(recorded);
    expect(json).not.toContain('Nguyễn Văn A');
    expect(json).not.toContain('usr_999');
    expect(json).not.toContain('user@example.com');
    expect(json).not.toContain('d01_guest_lease');
    expect(json).not.toContain('https://');
    expect(json).not.toContain('203.0.113.10');
    expect(json).not.toContain('Spoiler text');
    expect(recorded.durationMs).toBe(43);

    expect(() =>
      assertStrictDiagnosticEvent({
        ...recorded,
        rawQuery: 'should fail strict schema',
      }),
    ).toThrow();
  });

  it('caps retention at 7 days and purges expired diagnostic records', () => {
    const start = new Date('2026-12-01T00:00:00.000Z');
    const clamped = sanitizeToDiagnosticEvent(
      {
        service: 'customer-web',
        occurredAt: start,
        retentionDays: 30,
        scopeType: 'PUBLIC',
        executionMode: 'BROWSE',
        completeness: 'COMPLETE',
        outcome: 'SUCCESS',
        issueCode: 'NONE',
        httpStatus: 200,
        durationMs: 12,
        resultCount: 10,
      },
      start,
    );
    expect(clamped.retentionExpiresAt).toBe('2026-12-08T00:00:00.000Z');

    const store = new DiscoveryDiagnosticsStore();
    store.record({
      eventId: 'diag_ttl_1',
      service: 'cinema-core',
      occurredAt: start,
      scopeType: 'PUBLIC',
      executionMode: 'LEXICAL',
      completeness: 'COMPLETE',
      outcome: 'SUCCESS',
      issueCode: 'NONE',
      httpStatus: 200,
      durationMs: 15,
      resultCount: 2,
    });

    expect(
      store.queryEvents({ role: 'PROJECT_OWNER' }, new Date('2026-12-07T23:59:59.000Z')),
    ).toHaveLength(1);

    const purged = store.purgeExpired(new Date('2026-12-08T00:00:01.000Z'));
    expect(purged).toBe(1);
    expect(
      store.queryEvents({ role: 'PROJECT_OWNER' }, new Date('2026-12-08T00:00:01.000Z')),
    ).toHaveLength(0);
  });

  it('restricts diagnostic read and export exclusively to authorized PROJECT_OWNER role', () => {
    const store = new DiscoveryDiagnosticsStore({
      expectedExportToken: 'owner_diag_tok',
    });
    store.record({
      service: 'cinema-core',
      scopeType: 'PUBLIC',
      executionMode: 'BROWSE',
      completeness: 'COMPLETE',
      outcome: 'SUCCESS',
      issueCode: 'NONE',
      httpStatus: 200,
      durationMs: 9,
      resultCount: 4,
    });

    expect(() => store.queryEvents(null)).toThrowError('AUTHENTICATION_REQUIRED');
    expect(() => store.queryEvents({ role: 'GUEST' })).toThrowError('AUTHENTICATION_REQUIRED');
    expect(() => store.queryEvents({ role: 'CUSTOMER' })).toThrowError('FORBIDDEN_DIAGNOSTIC_ACCESS');
    expect(() => store.queryEvents({ role: 'CINEMA_STAFF' })).toThrowError(
      'FORBIDDEN_DIAGNOSTIC_ACCESS',
    );
    expect(() => store.queryEvents({ role: 'ORGANIZER_ADMIN' })).toThrowError(
      'FORBIDDEN_DIAGNOSTIC_ACCESS',
    );
    expect(() =>
      store.queryEvents({ role: 'PROJECT_OWNER', token: 'wrong_token' }),
    ).toThrowError('INVALID_DIAGNOSTIC_TOKEN');

    const exported = store.exportEventsNdjson({
      role: 'PROJECT_OWNER',
      token: 'owner_diag_tok',
    });
    expect(exported.split('\n')).toHaveLength(1);
  });
});
