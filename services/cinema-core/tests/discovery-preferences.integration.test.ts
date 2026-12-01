import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { runCinemaCoreMigrations } from '../src/db/migrate.ts';
import { AccountPreferencesStore } from '../src/discovery/account-preferences.ts';
import { GuestLeaseStore, InMemoryLeaseKv } from '../src/discovery/guest-lease.ts';
import { DiscoverySignalsService } from '../src/discovery/discovery-signals.ts';
import { ResetProfileService } from '../src/discovery/reset-profile.ts';
import { PurgeExpiredService } from '../src/discovery/purge-expired.ts';
import { LearnProfileService } from '../src/discovery/learn-profile.ts';
import { rankWithPersonalizationTieBreak } from '../src/discovery/rank-discovery.ts';

describe('T031 Personalization Lifecycle — Account Prefs, Guest Lease Ceiling, Reset Epoch, A-07 External Fence & Query-First Ranking', () => {
  let pgContainer: StartedPostgreSqlContainer | null = null;
  let corePool: Pool;
  let fencePool: Pool;

  beforeAll(async () => {
    const externalUrl = process.env.CINEMA_CORE_DATABASE_URL;
    let conn = externalUrl;
    if (!conn) {
      pgContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
      conn = pgContainer.getConnectionUri();
    }
    corePool = new Pool({ connectionString: conn });
    await runCinemaCoreMigrations(corePool);

    // Simulate external recovery-fence authority DB separated from Core PG backup volume.
    fencePool = new Pool({ connectionString: conn });
    await fencePool.query(`
      CREATE SCHEMA IF NOT EXISTS external_fence_store;
      CREATE TABLE IF NOT EXISTS external_fence_store.account_deletion_fences (
        account_id TEXT PRIMARY KEY,
        deletion_requested_at TIMESTAMPTZ NOT NULL,
        effective_after TIMESTAMPTZ NOT NULL,
        fence_epoch BIGINT NOT NULL DEFAULT 1,
        state TEXT NOT NULL CHECK (state IN ('PENDING_CLOSURE', 'DELETED', 'CANCELLED')),
        evidence_digest TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  });

  afterAll(async () => {
    await fencePool?.end();
    await corePool?.end();
    await pgContainer?.stop();
  });

  it('enforces guest lease min(idle + 30m, firstEnabled + 24h) immutable ceiling across off/on toggle and clears expired re-opt-in', async () => {
    const kv = new InMemoryLeaseKv();
    const guestStore = new GuestLeaseStore(kv);
    const t0 = new Date('2026-12-01T00:00:00.000Z');

    const lease1 = await guestStore.setMode({ mode: 'ON' }, t0);
    expect(lease1.mode).toBe('ON');
    expect(lease1.guestLease?.firstEnabledAt).toBe('2026-12-01T00:00:00.000Z');
    expect(lease1.guestLease?.idleExpiresAt).toBe('2026-12-01T00:30:00.000Z');
    expect(lease1.guestLease?.absoluteExpiresAt).toBe('2026-12-02T00:00:00.000Z');

    // Keep session continuously active (<30m idle intervals) up to +23h45m -> idleExpiresAt clamps at 24h ceiling!
    for (let minutes = 25; minutes <= 23 * 60 + 45; minutes += 25) {
      const tick = new Date(t0.getTime() + minutes * 60 * 1000);
      const tickRes = await guestStore.recordSignal(
        lease1.leaseId!,
        { signalType: 'GENRE', genre: 'Tâm lý' },
        tick,
      );
      expect(tickRes.accepted).toBe(true);
    }

    const activeNearEnd = await guestStore.getState(
      lease1.leaseId!,
      new Date('2026-12-01T23:45:00.000Z'),
    );
    expect(activeNearEnd.guestLease?.idleExpiresAt).toBe('2026-12-02T00:00:00.000Z');
    expect(activeNearEnd.guestLease?.absoluteExpiresAt).toBe('2026-12-02T00:00:00.000Z');

    const toggledOff = await guestStore.setMode(
      { leaseId: lease1.leaseId!, mode: 'OFF' },
      new Date('2026-12-01T23:50:00.000Z'),
    );
    expect(toggledOff.mode).toBe('OFF');

    // Turn back ON at 23h55m -> original 24h ceiling STILL stays 2026-12-02T00:00:00Z!
    const toggledBackOn = await guestStore.setMode(
      { leaseId: lease1.leaseId!, mode: 'ON' },
      new Date('2026-12-01T23:55:00.000Z'),
    );
    expect(toggledBackOn.guestLease?.absoluteExpiresAt).toBe('2026-12-02T00:00:00.000Z');

    // After 24h expiry -> EXPIRED, and new re-opt-in starts empty!
    const afterExpiry = await guestStore.getState(
      lease1.leaseId!,
      new Date('2026-12-02T00:01:00.000Z'),
    );
    expect(afterExpiry.status).toBe('EXPIRED');
    expect(afterExpiry.learnedSummary.signalCount).toBe(0);

    const freshOptIn = await guestStore.setMode(
      { leaseId: lease1.leaseId!, mode: 'ON' },
      new Date('2026-12-02T00:02:00.000Z'),
    );
    expect(freshOptIn.learnedSummary.signalCount).toBe(0);
    expect(freshOptIn.guestLease?.absoluteExpiresAt).toBe('2026-12-03T00:02:00.000Z');

    // Separate check: 31m idle without activity also expires the lease before 24h ceiling.
    const idleExpired = await guestStore.getState(
      freshOptIn.leaseId!,
      new Date('2026-12-02T00:33:00.000Z'),
    );
    expect(idleExpired.status).toBe('EXPIRED');
  });

  it('prevents pre-reset late signals from resurrecting profile and stays UNCONFIRMED when backup mismatches external A-07 fence', async () => {
    const accountStore = new AccountPreferencesStore(corePool);
    const signals = new DiscoverySignalsService(corePool);
    const learner = new LearnProfileService(corePool);
    const resetter = new ResetProfileService(corePool);
    const purger = new PurgeExpiredService(corePool, fencePool, {
      fenceSchema: 'external_fence_store',
    });

    const accId = 'usr_pref_01';
    const t0 = new Date('2026-12-01T10:00:00.000Z');
    await accountStore.setMode(accId, 'ON', t0);
    await signals.recordAccountSignal(
      accId,
      { signalType: 'MOVIE_VIEW', movieId: 'mov_1', genre: 'Tâm lý', format: 'IMAX' },
      t0,
      { dedupeWindowKey: 'k1' },
    );
    await learner.aggregatePendingForAccount(accId, t0);
    let state = await accountStore.getState(accId);
    expect(state.learnedSummary.preferredGenres).toContain('Tâm lý');

    // Reset increments reset_epoch and drops taste; late pre-reset signal arrives -> rejected!
    const tReset = new Date('2026-12-01T10:05:00.000Z');
    const resetState = await resetter.resetAccountProfile(accId, tReset);
    expect(resetState.learnedSummary.signalCount).toBe(0);
    expect(resetState.stateRevision).toBeGreaterThan(state.stateRevision);

    // Late signal from pre-reset epoch MUST NOT mutate restored taste!
    const preResetWrite = await signals.recordAccountSignal(
      accId,
      { signalType: 'MOVIE_VIEW', movieId: 'mov_2', genre: 'Kinh dị' },
      new Date('2026-12-01T10:04:00.000Z'),
      { expectedEpoch: resetState.resetEpoch - 1, dedupeWindowKey: 'late1' },
    );
    expect(preResetWrite.accepted).toBe(false);

    // A-07 deletion request writes external fence & wipes Core profile.
    await purger.handleAccountLifecycleEvent({
      eventId: 'evt_del_1',
      eventType: 'ACCOUNT_DELETION_REQUESTED',
      accountId: accId,
      fenceEpoch: 5,
      occurredAt: '2026-12-01T11:00:00.000Z',
      evidenceDigest: 'digest_req_5',
    });
    const afterDel = await accountStore.getState(accId);
    expect(afterDel.status).toBe('PENDING_CLOSURE');
    expect(afterDel.learnedSummary.signalCount).toBe(0);

    // Simulate stale backup restore overwriting Core PG back to ACTIVE epoch 0 while external fence still has epoch 5 PENDING_CLOSURE!
    await corePool.query(
      `UPDATE account_discovery_controls SET status = 'ACTIVE', mode = 'ON', fence_epoch = 0 WHERE account_id = $1`,
      [accId],
    );
    const reconciled = await purger.reconcileAgainstExternalFence(accId);
    expect(reconciled.status).toBe('UNCONFIRMED');
  });

  it('breaks ties only inside equal relevance tier without ever overriding exact query matches', () => {
    const ranked = rankWithPersonalizationTieBreak(
      [
        {
          card: {
            movieId: 'mov_exact',
            slug: 'mov-exact',
            title: 'Chuyến tàu cuối hè',
            genres: ['Hành động'],
            durationMinutes: 100,
            ageRating: 'T13',
            releaseStatus: 'NOW_SHOWING',
            formats: ['2D'],
          },
          relevanceTier: 100,
          baseScore: 1000,
          matchReason: 'EXACT_TITLE',
        },
        {
          card: {
            movieId: 'mov_tier60_a',
            slug: 'mov-a',
            title: 'Phim A',
            genres: ['Hài'],
            durationMinutes: 100,
            ageRating: 'P',
            releaseStatus: 'NOW_SHOWING',
            formats: ['2D'],
          },
          relevanceTier: 60,
          baseScore: 500,
          matchReason: 'LEXICAL',
        },
        {
          card: {
            movieId: 'mov_tier60_preferred',
            slug: 'mov-b',
            title: 'Phim B',
            genres: ['Tâm lý'],
            durationMinutes: 100,
            ageRating: 'P',
            releaseStatus: 'NOW_SHOWING',
            formats: ['IMAX'],
          },
          relevanceTier: 60,
          baseScore: 500,
          matchReason: 'LEXICAL',
        },
      ],
      { preferredGenres: ['Tâm lý'], preferredCinemas: [], preferredFormats: ['IMAX'] },
    );

    expect(ranked[0]?.card.movieId).toBe('mov_exact');
    expect(ranked[1]?.card.movieId).toBe('mov_tier60_preferred');
    expect(ranked[2]?.card.movieId).toBe('mov_tier60_a');
  });
});
