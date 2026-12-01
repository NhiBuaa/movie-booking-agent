import { describe, expect, it } from 'vitest';
import {
  AccountLifecycleEventSchema,
  CatalogPublicationEventSchema,
  DiagnosticEventSchema,
  DiscoveryPageSchema,
  DiscoveryQuerySchema,
  DiscoverySignalRequestSchema,
  PersonalizationResetRequestSchema,
  PersonalizationStateSchema,
  PersonalizationStateUpdateRequestSchema,
  SelectionRequestSchema,
  SelectionResultSchema,
  exportDiscoveryJsonSchemas,
} from '../src/discovery/index.ts';

describe('@platform/contracts — D-01 Discovery Contracts (T004/T006)', () => {
  it('requires localDate whenever timeFrom or timeTo is supplied and pins issue to localDate', () => {
    const missingForFrom = DiscoveryQuerySchema.safeParse({
      timeFrom: '18:00',
    });
    expect(missingForFrom.success).toBe(false);
    if (!missingForFrom.success) {
      expect(missingForFrom.error.issues.some((i) => i.path.join('.') === 'localDate')).toBe(true);
    }

    const missingForTo = DiscoveryQuerySchema.safeParse({
      timeTo: '22:00',
    });
    expect(missingForTo.success).toBe(false);
    if (!missingForTo.success) {
      expect(missingForTo.error.issues.some((i) => i.path.join('.') === 'localDate')).toBe(true);
    }

    const invalidWindow = DiscoveryQuerySchema.safeParse({
      localDate: '2026-12-05',
      timeFrom: '21:00',
      timeTo: '19:00',
    });
    expect(invalidWindow.success).toBe(false);

    const valid = DiscoveryQuerySchema.safeParse({
      query: '  chuyến tàu đêm ',
      localDate: '2026-12-05',
      timeFrom: '18:00',
      timeTo: '23:00',
      limit: 12,
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.query).toBe('chuyến tàu đêm');
    }
  });

  it('validates DiscoveryPage completeness, executionMode, degraded issues and scopeMarker/stateRevision', () => {
    const parsed = DiscoveryPageSchema.parse({
      items: [
        {
          movieId: 'mov_last_summer_train',
          slug: 'chuyen-tau-cuoi-he',
          title: 'Chuyến tàu cuối hè',
          genres: ['Tâm lý', 'Âm nhạc'],
          durationMinutes: 118,
          ageRating: 'T13',
          releaseStatus: 'NOW_SHOWING',
          formats: ['2D', 'IMAX'],
          matchingShowtimesCount: 3,
          ratingSummary: {
            averageScore: 4.5,
            totalReviews: 2,
            sourceStatus: 'AVAILABLE',
          },
          nextShowtime: {
            showtimeId: 'st_01',
            cinemaId: 'cgv-vincom-dong-khoi',
            cinemaName: 'CGV Vincom Đồng Khởi',
            startTime: '2026-12-05T12:30:00.000Z',
            localDate: '2026-12-05',
            localTime: '19:30',
            format: 'IMAX',
            basePriceVnd: 185000,
            priceConfirmed: true,
            availableSeatsCount: 24,
            availabilityState: 'AVAILABLE',
            salesState: 'OPEN',
          },
          matchReason: 'EXACT_TITLE',
          personalizedScoreApplied: false,
        },
      ],
      executionMode: 'HYBRID',
      completeness: 'PARTIAL',
      issues: ['COMMUNITY_DEGRADED'],
      nextCursor: 'v1.opaqueCursorToken',
      scopeMarker: 'public:default',
      stateRevision: 1,
      personalizationApplied: false,
    });

    expect(parsed.completeness).toBe('PARTIAL');
    expect(parsed.issues).toEqual(['COMMUNITY_DEGRADED']);
    expect(parsed.items[0]?.nextShowtime?.priceConfirmed).toBe(true);
  });

  it('enforces D-01 to B-01 selection verification boundary before seat hold', () => {
    const req = SelectionRequestSchema.parse({
      movieId: 'mov_last_summer_train',
      cinemaId: 'cgv-vincom-dong-khoi',
      showtimeId: 'st_01',
    });
    expect(req.showtimeId).toBe('st_01');

    const res = SelectionResultSchema.parse({
      eligibleForBooking: false,
      status: 'SHOWTIME_STOPPED',
      handoffBoundary: 'BEFORE_SEAT_HOLD',
      issues: ['SHOWTIME_STOPPED'],
      nextStep: {
        b01SeatMapAvailable: false,
        seatRoute: '/showtimes/st_01/seats',
        missingDependencies: ['B-01 seat-map endpoint'],
        message: 'Suất chiếu đã ngừng nhận đặt trước khi giữ ghế.',
      },
    });
    expect(res.eligibleForBooking).toBe(false);
    expect(res.handoffBoundary).toBe('BEFORE_SEAT_HOLD');

    expect(() =>
      SelectionResultSchema.parse({
        eligibleForBooking: true,
        status: 'VERIFIED_READY',
        handoffBoundary: 'SEAT_HELD',
      }),
    ).toThrow();
  });

  it('validates personalization state, controls, signals, and outbox/account events', () => {
    const state = PersonalizationStateSchema.parse({
      scopeType: 'GUEST',
      scopeMarker: 'guest:lease_01',
      stateRevision: 4,
      mode: 'ON',
      status: 'ACTIVE',
      guestLease: {
        active: true,
        firstEnabledAt: '2026-12-01T10:00:00.000Z',
        idleExpiresAt: '2026-12-01T10:30:00.000Z',
        absoluteExpiresAt: '2026-12-02T10:00:00.000Z',
      },
      learnedSummary: {
        preferredGenres: ['Tâm lý'],
        preferredCinemas: ['cgv-vincom-dong-khoi'],
        preferredFormats: ['IMAX'],
        signalCount: 2,
      },
      issues: [],
    });
    expect(state.stateRevision).toBe(4);

    expect(PersonalizationStateUpdateRequestSchema.parse({ mode: 'OFF' }).mode).toBe('OFF');
    expect(PersonalizationResetRequestSchema.parse({ expectedRevision: 4 }).expectedRevision).toBe(4);

    const rejectedSignal = DiscoverySignalRequestSchema.safeParse({
      signalType: 'MOVIE_VIEW',
      movieId: 'mov_1',
      rawQuery: 'email@example.com',
    });
    expect(rejectedSignal.success).toBe(false);

    const outbox = CatalogPublicationEventSchema.parse({
      eventId: 'evt_01',
      eventType: 'MOVIE_PUBLICATION_UPSERT',
      movieId: 'mov_1',
      catalogVersion: 7,
      contentHash: 'sha256:abc123',
      targetGeneration: 2,
      modelName: '@cf/qwen/qwen3-embedding-0.6b',
      preprocessVersion: 'v1',
      vectorSpace: 'qwen3-1024-cosine',
      isTombstone: false,
      occurredAt: '2026-12-01T10:00:00.000Z',
    });
    expect(outbox.catalogVersion).toBe(7);

    const acct = AccountLifecycleEventSchema.parse({
      eventId: 'evt_acct_01',
      eventType: 'ACCOUNT_DELETION_REQUESTED',
      accountId: 'usr_123',
      fenceEpoch: 2,
      occurredAt: '2026-12-01T10:00:00.000Z',
      evidenceDigest: 'digest_abc',
    });
    expect(acct.fenceEpoch).toBe(2);
  });

  it('rejects PII, raw queries, URLs, and arbitrary extra fields in DiagnosticEventSchema', () => {
    const valid = DiagnosticEventSchema.safeParse({
      eventId: 'diag_001',
      service: 'cinema-core',
      occurredAt: '2026-12-01T10:00:00.000Z',
      retentionExpiresAt: '2026-12-08T10:00:00.000Z',
      scopeType: 'PUBLIC',
      executionMode: 'LEXICAL',
      completeness: 'COMPLETE',
      outcome: 'SUCCESS',
      issueCode: 'NONE',
      httpStatus: 200,
      durationMs: 18,
      resultCount: 4,
      pageIndex: 0,
      cursorReset: false,
    });
    expect(valid.success).toBe(true);

    for (const forbidden of [
      { rawQuery: 'chuyen tau dem' },
      { query: 'nguyen van a' },
      { email: 'user@example.com' },
      { userId: 'usr_123' },
      { guestCookie: 'secret' },
      { url: 'https://example.com/search?q=1' },
      { headers: { cookie: 'x' } },
      { ip: '127.0.0.1' },
    ]) {
      const res = DiagnosticEventSchema.safeParse({
        eventId: 'diag_002',
        service: 'customer-web',
        occurredAt: '2026-12-01T10:00:00.000Z',
        retentionExpiresAt: '2026-12-08T10:00:00.000Z',
        scopeType: 'PUBLIC',
        executionMode: 'BROWSE',
        completeness: 'COMPLETE',
        outcome: 'SUCCESS',
        issueCode: 'NONE',
        httpStatus: 200,
        durationMs: 5,
        resultCount: 1,
        ...forbidden,
      });
      expect(res.success).toBe(false);
    }
  });

  it('exports JSON schemas for every D-01 discovery contract', () => {
    const jsonSchemas = exportDiscoveryJsonSchemas();
    expect(Object.keys(jsonSchemas)).toEqual(
      expect.arrayContaining([
        'DiscoveryQuery',
        'DiscoveryPage',
        'SelectionRequest',
        'SelectionResult',
        'PersonalizationState',
        'PersonalizationStateUpdateRequest',
        'PersonalizationResetRequest',
        'DiscoverySignalRequest',
        'CatalogPublicationEvent',
        'AccountLifecycleEvent',
        'DiagnosticEvent',
      ]),
    );
    expect(jsonSchemas.DiagnosticEvent.additionalProperties).toBe(false);
  });
});
