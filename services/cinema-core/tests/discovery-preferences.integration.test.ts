import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { runCinemaCoreMigrations } from '../src/infrastructure/migrate.ts';
import { AccountPreferencesStore } from '../src/discovery/account-preferences.ts';
import { GuestLeaseStore, InMemoryLeaseKv, RedisLeaseKv } from '../src/discovery/guest-lease.ts';
import { DiscoverySignalsService } from '../src/discovery/discovery-signals.ts';
import { ResetProfileService } from '../src/discovery/reset-profile.ts';
import { PurgeExpiredService } from '../src/discovery/purge-expired.ts';
import { LearnProfileService } from '../src/discovery/learn-profile.ts';
import { rankWithPersonalizationTieBreak } from '../src/discovery/rank-discovery.ts';

describe('PR-28-R01 guest lease races over Redis', () => {
  let container: StartedRedisContainer;
  let redis: Redis;
  beforeAll(async () => {
    container = await new RedisContainer('redis:7-alpine').start();
    redis = new Redis(container.getConnectionUrl());
  });
  afterAll(async () => {
    await redis?.quit();
    await container?.stop();
  });

  it.each(['reset', 'OFF', 'OFF then ON', 'expiration'] as const)(
    'does not restore a lease or stale signals after %s',
    async (transition) => {
      const kv = new RedisLeaseKv(redis);
      const store = new GuestLeaseStore(kv, 'race:');
      const other = new GuestLeaseStore(new RedisLeaseKv(redis), 'race:');
      const now = new Date();
      const enabled = await other.setMode({ mode: 'ON' }, now);
      const leaseId = enabled.leaseId!;
      const key = `race:lease:${leaseId}`;
      const observed = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const get = kv.get.bind(kv);
      vi.spyOn(kv, 'get').mockImplementationOnce(async (k) => {
        const raw = await get(k);
        observed.resolve();
        await resume.promise;
        return raw;
      });
      const signal = store.recordSignal(leaseId, { signalType: 'MOVIE_VIEW', genre: 'Kịch tính' }, now);
      await observed.promise;
      try {
        if (transition === 'reset') await other.resetLease(leaseId);
        if (transition === 'OFF' || transition === 'OFF then ON') {
          await other.setMode({ leaseId, mode: 'OFF' }, now);
        }
        if (transition === 'OFF then ON') await other.setMode({ leaseId, mode: 'ON' }, now);
        if (transition === 'expiration') {
          await redis.pexpireat(key, 0);
          expect(await redis.get(key)).toBeNull();
        }
      } finally {
        resume.resolve();
      }
      expect((await signal).accepted).toBe(false);
      const raw = await redis.get(key);
      if (transition === 'OFF' || transition === 'OFF then ON') {
        expect(JSON.parse(raw!)).toMatchObject({
          mode: transition === 'OFF' ? 'OFF' : 'ON', signalCount: 0,
          absoluteExpiresAt: enabled.guestLease?.absoluteExpiresAt,
        });
      } else {
        expect(raw).toBeNull();
      }
    },
  );

  it('retains both concurrent updates and only accepts one state change for a revision', async () => {
    const kv = new RedisLeaseKv(redis);
    const store = new GuestLeaseStore(kv, 'race:');
    const now = new Date();
    const enabled = await store.setMode({ mode: 'ON' }, now);
    const leaseId = enabled.leaseId!;
    const key = `race:lease:${leaseId}`;
    const synchronizeReads = () => {
      const both = Promise.withResolvers<void>();
      const realGet = kv.get.bind(kv);
      let reads = 0;
      const getSnapshot = async (k: string) => {
        const raw = await realGet(k);
        if (++reads === 2) both.resolve();
        await both.promise;
        return raw;
      };
      return vi.spyOn(kv, 'get').mockImplementationOnce(getSnapshot).mockImplementationOnce(getSnapshot);
    };
    const reads = synchronizeReads();
    const signals = await Promise.all([
      store.recordSignal(leaseId, { signalType: 'MOVIE_VIEW', genre: 'Tâm lý' }, now),
      store.recordSignal(leaseId, { signalType: 'MOVIE_VIEW', genre: 'Phiêu lưu' }, now),
    ]);
    reads.mockRestore();
    expect(signals.every((signal) => signal.accepted)).toBe(true);
    expect(JSON.parse((await redis.get(key))!)).toMatchObject({
      signalCount: 2, genres: { 'Tâm lý': 1, 'Phiêu lưu': 1 },
    });

    const stateReads = synchronizeReads();
    const changes = await Promise.allSettled((['ON', 'OFF'] as const).map((mode) =>
      store.setMode({ leaseId, mode, expectedRevision: enabled.stateRevision }, now)
    ));
    stateReads.mockRestore();
    expect(changes.filter((change) => change.status === 'fulfilled')).toHaveLength(1);
    expect(changes).toContainEqual(expect.objectContaining({
      status: 'rejected', reason: expect.objectContaining({ code: 'REVISION_CONFLICT' }),
    }));
    expect(JSON.parse((await redis.get(key))!)).toMatchObject({
      stateRevision: enabled.stateRevision + 1,
      absoluteExpiresAt: enabled.guestLease?.absoluteExpiresAt,
    });
  });
});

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
    const enabled = await accountStore.setMode(accId, 'ON', t0);
    await signals.recordAccountSignal(
      accId,
      { signalType: 'MOVIE_VIEW', movieId: 'mov_1', genre: 'Tâm lý', format: 'IMAX' },
      t0,
      { expectedEpoch: enabled.resetEpoch, expectedRevision: enabled.stateRevision, dedupeWindowKey: 'k1' },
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
      { expectedEpoch: enabled.resetEpoch, expectedRevision: enabled.stateRevision, dedupeWindowKey: 'late1' },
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

  it.each(['reset', 'off-on', 'delete'] as const)(
    'PR-28-R02 rejects delayed signals after %s and preserves raw and derived state',
    async (transition) => {
      const accountId = `usr_delayed_${transition}`;
      const account = new AccountPreferencesStore(corePool);
      const signals = new DiscoverySignalsService(corePool);
      const learner = new LearnProfileService(corePool);
      const resetter = new ResetProfileService(corePool);
      const purger = new PurgeExpiredService(corePool, fencePool, { fenceSchema: 'external_fence_store' });
      const now = new Date('2026-12-01T10:00:00.000Z');
      const original = await account.setMode(accountId, 'ON', now);
      const paused = Promise.withResolvers<void>();
      const submit = Promise.withResolvers<void>();
      const delayed = (async () => {
        paused.resolve();
        await submit.promise;
        return signals.recordAccountSignal(
          accountId, { signalType: 'MOVIE_VIEW', genre: 'Kinh dị' }, now,
          { expectedEpoch: original.resetEpoch, expectedRevision: original.stateRevision },
        );
      })();
      await paused.promise;
      try {
        if (transition === 'reset') await resetter.resetAccountProfile(accountId, now);
        if (transition === 'off-on') {
          await account.setMode(accountId, 'OFF', now);
          await account.setMode(accountId, 'ON', now);
        }
        if (transition === 'delete') {
          await purger.handleAccountLifecycleEvent({
            eventId: 'evt_delayed_delete', eventType: 'ACCOUNT_DELETION_REQUESTED',
            accountId, fenceEpoch: 3, occurredAt: now.toISOString(), evidenceDigest: 'digest_del',
          });
        }
      } finally {
        submit.resolve();
      }
      expect((await delayed).accepted).toBe(false);
      await learner.aggregatePendingForAccount(accountId, now);
      expect((await corePool.query(
        'SELECT signal_id FROM discovery_signals WHERE account_id = $1', [accountId],
      )).rows).toEqual([]);
      expect((await account.getState(accountId)).learnedSummary.signalCount).toBe(0);
    },
  );

  it('PR-28-R02 holds the account control lock from validation through signal insertion', async () => {
    const accountId = 'usr_inflight_reset';
    const now = new Date('2026-12-01T10:00:00.000Z');
    const account = new AccountPreferencesStore(corePool);
    const initial = await account.setMode(accountId, 'ON', now);
    const writer = await corePool.connect();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const query = writer.query.bind(writer);
    const instrumented = {
      query: async (sql: string, values?: unknown[]) => {
        const result = await query(sql, values);
        if (sql.includes('SELECT mode, status, reset_epoch')) {
          paused.resolve();
          await resume.promise;
        }
        return result;
      },
      release: () => writer.release(),
    };
    const signals = new DiscoverySignalsService({
      connect: async () => instrumented,
    } as unknown as Pool);
    const pending = signals.recordAccountSignal(
      accountId, { signalType: 'MOVIE_VIEW', genre: 'Kinh dị' }, now,
      { expectedEpoch: initial.resetEpoch, expectedRevision: initial.stateRevision },
    );
    let resetPending: ReturnType<ResetProfileService['resetAccountProfile']> | undefined;
    await paused.promise;
    try {
      await expect(corePool.query(
        'SELECT 1 FROM account_discovery_controls WHERE account_id = $1 FOR UPDATE NOWAIT', [accountId],
      )).rejects.toMatchObject({ code: '55P03' });
      resetPending = new ResetProfileService(corePool).resetAccountProfile(accountId, now);
    } finally {
      resume.resolve();
      await pending;
    }
    expect((await resetPending)?.resetEpoch).toBe(initial.resetEpoch + 1);
    await new LearnProfileService(corePool).aggregatePendingForAccount(accountId, now);
    expect((await corePool.query(
      'SELECT signal_id FROM discovery_signals WHERE account_id = $1', [accountId],
    )).rows).toEqual([]);
    expect((await account.getState(accountId)).learnedSummary.signalCount).toBe(0);
  });

  it('PR-28-R02 accepts a current revision, purges raw data after seven days and retains the learned profile', async () => {
    const accountId = 'usr_retention';
    const now = new Date('2026-12-01T10:00:00.000Z');
    const atDay = (day: number) => new Date(now.getTime() + day * 86_400_000);
    const account = new AccountPreferencesStore(corePool);
    const initial = await account.setMode(accountId, 'ON', now);
    const signals = new DiscoverySignalsService(corePool);
    expect(await signals.recordAccountSignal(
      accountId, { signalType: 'MOVIE_VIEW', genre: 'Tâm lý' }, now,
      { expectedEpoch: initial.resetEpoch, expectedRevision: initial.stateRevision },
    )).toMatchObject({ accepted: true });
    await new LearnProfileService(corePool).aggregatePendingForAccount(accountId, now);
    const raw = () => corePool.query<{ expires_at: Date }>(
      'SELECT expires_at FROM discovery_signals WHERE account_id = $1', [accountId],
    );
    expect((await raw()).rows).toEqual([{ expires_at: atDay(7) }]);
    const purge = new PurgeExpiredService(corePool, fencePool, { fenceSchema: 'external_fence_store' });
    await purge.purgeExpiredSignals(atDay(7));
    expect((await raw()).rows).toEqual([]);
    await account.setMode(accountId, 'OFF', atDay(8));
    const resumed = await account.setMode(accountId, 'ON', atDay(31));
    expect(resumed.learnedSummary).toMatchObject({ preferredGenres: ['Tâm lý'], signalCount: 1 });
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
