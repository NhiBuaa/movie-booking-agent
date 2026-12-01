import type pg from 'pg';
import {
  evaluateCoreSyncHealthRecovery,
  InternalRevocationBatchResponseSchema,
  InternalRevocationWatermarkResponseSchema,
  RevocationHistoryPrunedErrorSchema,
} from '@platform/contracts';
import {
  resolveIdentityMtlsFetch,
  type TlsCertificateBundle,
} from '@platform/contracts/server/mtls-transport';
import type { CinemaCoreConfig } from '../config/env.ts';
import {
  advanceContiguousAppliedSeq,
  type AckClient,
  type InstanceCacheTracker,
} from './identity-revocation.consumer.ts';
import { acquireUserRevocationAdvisoryLock } from './advisory-lock.ts';

export interface RevocationInternalClient {
  fetchWatermark(): Promise<{ httpStatus: number; body: unknown }>;
  fetchSince(afterSeq: number, limit?: number): Promise<{ httpStatus: number; body: unknown }>;
}

export function createHttpRevocationInternalClient(options: {
  identityInternalBaseUrl: string;
  internalServiceKey: string;
  servicePrincipal?: string;
  tls?: TlsCertificateBundle;
  fetchImpl?: typeof fetch;
}): RevocationInternalClient {
  const baseUrl = options.identityInternalBaseUrl.replace(/\/+$/, '');
  const resolveFetch = () =>
    resolveIdentityMtlsFetch({
      identityBaseUrl: baseUrl,
      fetchImpl: options.fetchImpl,
      tls: options.tls,
      servicePrefix: 'CINEMA_CORE_MTLS',
    });
  const headers = {
    'x-internal-service-key': options.internalServiceKey,
    'x-service-principal': options.servicePrincipal ?? 'cinema-core',
  };

  return {
    async fetchWatermark() {
      const fetchImpl = resolveFetch();
      const res = await fetchImpl(`${baseUrl}/api/v1/internal/revocations/watermark`, {
        method: 'GET',
        headers,
      });
      const body = await res.json().catch(() => null);
      return { httpStatus: res.status, body };
    },
    async fetchSince(afterSeq: number, limit = 100) {
      const fetchImpl = resolveFetch();
      const url = `${baseUrl}/api/v1/internal/revocations/since?afterSeq=${afterSeq}&limit=${limit}`;
      const res = await fetchImpl(url, { method: 'GET', headers });
      const body = await res.json().catch(() => null);
      return { httpStatus: res.status, body };
    },
  };
}

export class RevocationSyncWorker {
  private readonly pool: pg.Pool;
  private readonly config: CinemaCoreConfig;
  private readonly internalClient: RevocationInternalClient;
  private readonly ackClient: AckClient;
  private readonly instanceCache: InstanceCacheTracker;
  private startupSynced = false;
  private pendingReseedAfter410 = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: {
    pool: pg.Pool;
    config: CinemaCoreConfig;
    internalClient: RevocationInternalClient;
    ackClient: AckClient;
    instanceCache: InstanceCacheTracker;
  }) {
    this.pool = options.pool;
    this.config = options.config;
    this.internalClient = options.internalClient;
    this.ackClient = options.ackClient;
    this.instanceCache = options.instanceCache;
  }

  get isStartupSynced(): boolean {
    return this.startupSynced;
  }

  get hasPendingReseedAfter410(): boolean {
    return this.pendingReseedAfter410;
  }

  async resolveTrustedReseed(targetWatermarkSeq: number): Promise<void> {
    await this.pool.query(
      `UPDATE core_revocation_sync_state
       SET last_applied_source_seq = GREATEST(last_applied_source_seq, $1::bigint),
           target_source_watermark = GREATEST(target_source_watermark, $1::bigint)
       WHERE singleton_id = 1`,
      [targetWatermarkSeq]
    );
    this.pendingReseedAfter410 = false;
  }

  async syncCycle(): Promise<{
    syncHealth: 'HEALTHY' | 'DEGRADED_SYNCING';
    unmetConditions: string[];
    lastAppliedSourceSeq: number;
    targetSourceWatermark: number;
  }> {
    // 1. Poll Identity /watermark
    let latestWatermark = 0;
    try {
      const wmResp = await this.internalClient.fetchWatermark();
      const wmParsed = InternalRevocationWatermarkResponseSchema.safeParse(wmResp.body);
      if (wmResp.httpStatus !== 200 || !wmParsed.success) {
        return await this.forceDegradedAndEvaluate();
      }
      latestWatermark = wmParsed.data.latestRevocationSeq;
    } catch {
      return await this.forceDegradedAndEvaluate();
    }

    await this.pool.query(
      `UPDATE core_revocation_sync_state
       SET target_source_watermark = GREATEST(target_source_watermark, $1::bigint)
       WHERE singleton_id = 1`,
      [latestWatermark]
    );

    // 2. Pull catch-up batches via /since if behind watermark
    while (true) {
      const st = await this.pool.query<{ last_applied_source_seq: string }>(
        `SELECT last_applied_source_seq::text FROM core_revocation_sync_state WHERE singleton_id = 1`
      );
      const currentApplied = Number(st.rows[0]?.last_applied_source_seq ?? 0);
      if (currentApplied >= latestWatermark || this.pendingReseedAfter410) {
        break;
      }

      let sinceResp: { httpStatus: number; body: unknown };
      try {
        sinceResp = await this.internalClient.fetchSince(currentApplied, 100);
      } catch {
        return await this.forceDegradedAndEvaluate();
      }

      if (sinceResp.httpStatus === 410) {
        const pruned = RevocationHistoryPrunedErrorSchema.safeParse(sinceResp.body);
        if (pruned.success && pruned.data.reseedRequired) {
          this.pendingReseedAfter410 = true;
        } else {
          this.pendingReseedAfter410 = true;
        }
        return await this.forceDegradedAndEvaluate();
      }

      const batchParsed = InternalRevocationBatchResponseSchema.safeParse(sinceResp.body);
      if (sinceResp.httpStatus !== 200 || !batchParsed.success) {
        return await this.forceDegradedAndEvaluate();
      }

      const events = batchParsed.data.events;
      if (events.length === 0) {
        break;
      }

      let newAppliedSeq = currentApplied;
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        for (const ev of events) {
          await acquireUserRevocationAdvisoryLock(client, ev.data.userId);
          if (ev.eventType === 'USER_SESSIONS_REVOKED') {
            await client.query(
              `INSERT INTO core_identity_revocations (
                 user_id, min_valid_session_epoch, last_revocation_seq, revoked_at, synced_at
               )
               VALUES ($1::uuid, $2::integer, $3::bigint, $4::timestamptz, clock_timestamp())
               ON CONFLICT (user_id) DO UPDATE SET
                 min_valid_session_epoch = GREATEST(core_identity_revocations.min_valid_session_epoch, EXCLUDED.min_valid_session_epoch),
                 last_revocation_seq = GREATEST(core_identity_revocations.last_revocation_seq, EXCLUDED.last_revocation_seq),
                 revoked_at = GREATEST(core_identity_revocations.revoked_at, EXCLUDED.revoked_at),
                 synced_at = clock_timestamp()`,
              [ev.data.userId, ev.data.revokedBeforeEpoch, ev.data.revocationSeq, ev.data.sourceRecordedAt]
            );
            await client.query(
              `INSERT INTO core_applied_revocation_seqs (revocation_seq, user_id, min_valid_session_epoch)
               VALUES ($1::bigint, $2::uuid, $3::integer)
               ON CONFLICT (revocation_seq) DO NOTHING`,
              [ev.data.revocationSeq, ev.data.userId, ev.data.revokedBeforeEpoch]
            );
          } else {
            await client.query(
              `INSERT INTO core_identity_session_revocations (
                 session_id, user_id, last_revocation_seq, revoked_at, retain_until
               )
               VALUES ($1::uuid, $2::uuid, $3::bigint, $4::timestamptz, $5::timestamptz)
               ON CONFLICT (session_id) DO UPDATE SET
                 last_revocation_seq = GREATEST(core_identity_session_revocations.last_revocation_seq, EXCLUDED.last_revocation_seq),
                 retain_until = GREATEST(core_identity_session_revocations.retain_until, EXCLUDED.retain_until)`,
              [
                ev.data.sessionId,
                ev.data.userId,
                ev.data.revocationSeq,
                ev.data.sourceRecordedAt,
                ev.data.retainUntil,
              ]
            );
            await client.query(
              `INSERT INTO core_applied_revocation_seqs (revocation_seq, user_id, revoked_session_id)
               VALUES ($1::bigint, $2::uuid, $3::uuid)
               ON CONFLICT (revocation_seq) DO NOTHING`,
              [ev.data.revocationSeq, ev.data.userId, ev.data.sessionId]
            );
          }
        }

        const stLocked = await client.query<{ last_applied_source_seq: string }>(
          `SELECT last_applied_source_seq::text FROM core_revocation_sync_state WHERE singleton_id = 1 FOR UPDATE`
        );
        newAppliedSeq = await advanceContiguousAppliedSeq(
          client,
          Number(stLocked.rows[0]!.last_applied_source_seq)
        );
        await client.query(
          `UPDATE core_revocation_sync_state
           SET last_applied_source_seq = $1::bigint
           WHERE singleton_id = 1`,
          [newAppliedSeq]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }

      if (newAppliedSeq === currentApplied) {
        // Sequence gap detected -> break and keep DEGRADED_SYNCING
        break;
      }
    }

    // 3. Update local cache and persist durable ACK after commit
    const stateRowRes = await this.pool.query<{
      last_applied_source_seq: string;
      last_acked_to_identity_seq: string;
      target_source_watermark: string;
    }>(
      `SELECT last_applied_source_seq::text, last_acked_to_identity_seq::text, target_source_watermark::text
       FROM core_revocation_sync_state WHERE singleton_id = 1`
    );
    const seqNow = Number(stateRowRes.rows[0]!.last_applied_source_seq);
    const wmNow = Number(stateRowRes.rows[0]!.target_source_watermark);

    if (seqNow >= wmNow && !this.pendingReseedAfter410) {
      this.instanceCache.recordInstanceUpdated(this.config.instanceId, seqNow);
    }

    const ackOk = await this.ackClient.sendAck(this.config.consumerId, seqNow);
    if (ackOk) {
      await this.pool.query(
        `UPDATE core_revocation_sync_state
         SET last_acked_to_identity_seq = GREATEST(last_acked_to_identity_seq, $1::bigint)
         WHERE singleton_id = 1`,
        [seqNow]
      );
    }

    if (seqNow >= wmNow && !this.pendingReseedAfter410) {
      this.startupSynced = true;
    }

    return await this.evaluateAndPersistHealth(ackOk);
  }

  private async forceDegradedAndEvaluate() {
    await this.pool.query(
      `UPDATE core_revocation_sync_state
       SET sync_health = 'DEGRADED_SYNCING',
           degraded_since = COALESCE(degraded_since, clock_timestamp())
       WHERE singleton_id = 1`
    );
    const r = await this.pool.query<{
      last_applied_source_seq: string;
      target_source_watermark: string;
    }>(
      `SELECT last_applied_source_seq::text, target_source_watermark::text
       FROM core_revocation_sync_state WHERE singleton_id = 1`
    );
    return {
      syncHealth: 'DEGRADED_SYNCING' as const,
      unmetConditions: [this.pendingReseedAfter410 ? 'UNRESOLVED_410_RESEED_REQUIRED' : 'WATERMARK_OR_SEQUENCE_GAP'],
      lastAppliedSourceSeq: Number(r.rows[0]?.last_applied_source_seq ?? 0),
      targetSourceWatermark: Number(r.rows[0]?.target_source_watermark ?? 0),
    };
  }

  async evaluateAndPersistHealth(ackPersistedThisCycle: boolean): Promise<{
    syncHealth: 'HEALTHY' | 'DEGRADED_SYNCING';
    unmetConditions: string[];
    lastAppliedSourceSeq: number;
    targetSourceWatermark: number;
  }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const rowRes = await client.query<{
        last_applied_source_seq: string;
        last_acked_to_identity_seq: string;
        target_source_watermark: string;
        now_utc_sec: string;
        hb_utc_sec: string | null;
        gap_exists: boolean;
      }>(
        `SELECT
           s.last_applied_source_seq::text,
           s.last_acked_to_identity_seq::text,
           s.target_source_watermark::text,
           floor(extract(epoch from clock_timestamp()))::text AS now_utc_sec,
           floor(extract(epoch from s.last_stream_heartbeat_at))::text AS hb_utc_sec,
           EXISTS (
             SELECT 1 FROM core_applied_revocation_seqs c
             WHERE c.revocation_seq > s.last_applied_source_seq
           ) AS gap_exists
         FROM core_revocation_sync_state s
         WHERE s.singleton_id = 1
         FOR UPDATE`
      );
      const st = rowRes.rows[0]!;
      const lastApplied = Number(st.last_applied_source_seq);
      const lastAcked = Number(st.last_acked_to_identity_seq);
      const targetWm = Number(st.target_source_watermark);

      const healthEval = evaluateCoreSyncHealthRecovery({
        lastAppliedSourceSeq: lastApplied,
        targetSourceWatermark: targetWm,
        hasContiguousSequenceGap: st.gap_exists,
        sourceHeartbeatEmittedAtUtcSeconds: st.hb_utc_sec !== null ? Number(st.hb_utc_sec) : null,
        nowUtcSeconds: Number(st.now_utc_sec),
        allCoreInstanceCachesUpdated: this.instanceCache.areAllInstancesUpdated(
          lastApplied,
          this.config.expectedInstanceCount
        ),
        ackPersistedToIdentity: ackPersistedThisCycle && lastAcked >= lastApplied,
        pendingReseedAfter410: this.pendingReseedAfter410,
      });

      const nextHealth =
        this.startupSynced && healthEval.nextSyncHealth === 'HEALTHY'
          ? 'HEALTHY'
          : 'DEGRADED_SYNCING';

      await client.query(
        `UPDATE core_revocation_sync_state
         SET sync_health = $1::varchar,
             degraded_since = CASE WHEN $1 = 'HEALTHY' THEN NULL ELSE COALESCE(degraded_since, clock_timestamp()) END
         WHERE singleton_id = 1`,
        [nextHealth]
      );
      await client.query('COMMIT');

      return {
        syncHealth: nextHealth,
        unmetConditions: healthEval.unmetConditions,
        lastAppliedSourceSeq: lastApplied,
        targetSourceWatermark: targetWm,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.syncCycle().catch(() => undefined);
    }, this.config.watermarkPollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
