import type pg from 'pg';
import {
  evaluateCoreSyncHealthRecovery,
  IdentityRevocationStreamEventSchema,
  RevocationStreamHeartbeatEventSchema,
} from '@platform/contracts';
import {
  resolveIdentityMtlsFetch,
  type TlsCertificateBundle,
} from '@platform/contracts/server/mtls-transport';
import type { CinemaCoreConfig } from '../config/env.ts';
import { acquireUserRevocationAdvisoryLock } from './advisory-lock.ts';

export interface InstanceCacheTracker {
  recordInstanceUpdated(instanceId: string, appliedSeq: number): void;
  areAllInstancesUpdated(requiredSeq: number, expectedInstanceCount: number): boolean;
  resetInstance?(instanceId: string): void;
}

export class InMemoryInstanceCacheTracker implements InstanceCacheTracker {
  private readonly syncedSeqByInstance = new Map<string, number>();

  recordInstanceUpdated(instanceId: string, appliedSeq: number): void {
    const prev = this.syncedSeqByInstance.get(instanceId) ?? 0;
    if (appliedSeq >= prev) {
      this.syncedSeqByInstance.set(instanceId, appliedSeq);
    }
  }

  areAllInstancesUpdated(requiredSeq: number, expectedInstanceCount: number): boolean {
    let readyCount = 0;
    for (const seq of this.syncedSeqByInstance.values()) {
      if (seq >= requiredSeq) readyCount += 1;
    }
    return readyCount >= expectedInstanceCount;
  }

  resetInstance(instanceId: string): void {
    this.syncedSeqByInstance.delete(instanceId);
  }
}

export interface AckClient {
  sendAck(consumerId: string, ackedContiguousSeq: number): Promise<boolean>;
}

export function createHttpRevocationAckClient(options: {
  identityInternalBaseUrl: string;
  internalServiceKey: string;
  servicePrincipal?: string;
  tls?: TlsCertificateBundle;
  fetchImpl?: typeof fetch;
}): AckClient {
  const baseUrl = options.identityInternalBaseUrl.replace(/\/+$/, '');
  return {
    async sendAck(consumerId: string, ackedContiguousSeq: number) {
      try {
        const fetchImpl = resolveIdentityMtlsFetch({
          identityBaseUrl: baseUrl,
          fetchImpl: options.fetchImpl,
          tls: options.tls,
          servicePrefix: 'CINEMA_CORE_MTLS',
        });
        const res = await fetchImpl(`${baseUrl}/api/v1/internal/revocations/ack`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-service-key': options.internalServiceKey,
            'x-service-principal': options.servicePrincipal ?? 'cinema-core',
          },
          body: JSON.stringify({ consumerId, ackedContiguousSeq }),
        });
        return res.status === 200;
      } catch {
        return false;
      }
    },
  };
}

export async function advanceContiguousAppliedSeq(tx: Pick<pg.PoolClient, 'query'>, startFrom: number): Promise<number> {
  let contiguous = startFrom;
  while (true) {
    const res = await tx.query<{ revocation_seq: string }>(
      `SELECT revocation_seq::text
       FROM core_applied_revocation_seqs
       WHERE revocation_seq > $1::bigint
       ORDER BY revocation_seq ASC
       LIMIT 200`,
      [contiguous]
    );
    if (res.rows.length === 0) break;
    let progressed = false;
    for (const row of res.rows) {
      const seq = Number(row.revocation_seq);
      if (seq === contiguous + 1) {
        contiguous = seq;
        progressed = true;
      } else {
        return contiguous;
      }
    }
    if (!progressed || res.rows.length < 200) break;
  }
  return contiguous;
}

export class IdentityRevocationConsumer {
  private readonly pool: pg.Pool;
  private readonly config: CinemaCoreConfig;
  private readonly instanceCache: InstanceCacheTracker;
  private readonly ackClient: AckClient;
  private readonly getPendingReseedFlag: () => boolean;
  private readonly getStartupSyncedFlag: () => boolean;

  constructor(options: {
    pool: pg.Pool;
    config: CinemaCoreConfig;
    instanceCache: InstanceCacheTracker;
    ackClient: AckClient;
    getPendingReseedFlag?: () => boolean;
    getStartupSyncedFlag?: () => boolean;
  }) {
    this.pool = options.pool;
    this.config = options.config;
    this.instanceCache = options.instanceCache;
    this.ackClient = options.ackClient;
    this.getPendingReseedFlag = options.getPendingReseedFlag ?? (() => true);
    this.getStartupSyncedFlag = options.getStartupSyncedFlag ?? (() => false);
  }

  /**
   * Consumes either a domain revocation event (`USER_SESSIONS_REVOKED` / `SESSION_SID_REVOKED`)
   * or a source CDC heartbeat (`REVOCATION_STREAM_HEARTBEAT`, R9).
   */
  async handleKafkaMessage(rawEvent: unknown): Promise<{
    handled: boolean;
    kind: 'REVOCATION' | 'HEARTBEAT' | 'IGNORED';
    lastAppliedSourceSeq?: number;
  }> {
    const hb = RevocationStreamHeartbeatEventSchema.safeParse(rawEvent);
    if (hb.success) {
      const data = hb.data.data;
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const stateRes = await client.query<{
          last_applied_source_seq: string;
          last_acked_to_identity_seq: string;
          target_source_watermark: string;
          now_utc_sec: string;
          hb_utc_sec: string;
        }>(
          `UPDATE core_revocation_sync_state
           SET last_stream_heartbeat_at = GREATEST(last_stream_heartbeat_at, $1::timestamptz),
               target_source_watermark = GREATEST(target_source_watermark, $2::bigint)
           WHERE singleton_id = 1
           RETURNING
             last_applied_source_seq::text,
             last_acked_to_identity_seq::text,
             target_source_watermark::text,
             floor(extract(epoch from clock_timestamp()))::text AS now_utc_sec,
             floor(extract(epoch from GREATEST(last_stream_heartbeat_at, $1::timestamptz)))::text AS hb_utc_sec`,
          [data.sourceEmittedAt, data.latestRevocationSeq]
        );
        const st = stateRes.rows[0]!;
        const lastApplied = Number(st.last_applied_source_seq);
        const lastAcked = Number(st.last_acked_to_identity_seq);
        const targetWm = Number(st.target_source_watermark);

        // Update this instance cache only if watermark matches what's locally applied
        if (lastApplied >= targetWm) {
          this.instanceCache.recordInstanceUpdated(this.config.instanceId, lastApplied);
        }

        const healthEval = evaluateCoreSyncHealthRecovery({
          lastAppliedSourceSeq: lastApplied,
          targetSourceWatermark: targetWm,
          hasContiguousSequenceGap: false,
          sourceHeartbeatEmittedAtUtcSeconds: Number(st.hb_utc_sec),
          nowUtcSeconds: Number(st.now_utc_sec),
          allCoreInstanceCachesUpdated: this.instanceCache.areAllInstancesUpdated(
            lastApplied,
            this.config.expectedInstanceCount
          ),
          ackPersistedToIdentity: lastAcked >= lastApplied,
          pendingReseedAfter410: this.getPendingReseedFlag(),
        });

        const nextHealth =
          this.getStartupSyncedFlag() && healthEval.nextSyncHealth === 'HEALTHY'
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
        return { handled: true, kind: 'HEARTBEAT', lastAppliedSourceSeq: lastApplied };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    const revParsed = IdentityRevocationStreamEventSchema.safeParse(rawEvent);
    if (!revParsed.success) {
      return { handled: false, kind: 'IGNORED' };
    }
    const rev = revParsed.data;

    let committedSeq = 0;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await acquireUserRevocationAdvisoryLock(client, rev.data.userId);

      if (rev.eventType === 'USER_SESSIONS_REVOKED') {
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
          [rev.data.userId, rev.data.revokedBeforeEpoch, rev.data.revocationSeq, rev.data.sourceRecordedAt]
        );
        await client.query(
          `INSERT INTO core_applied_revocation_seqs (revocation_seq, user_id, min_valid_session_epoch)
           VALUES ($1::bigint, $2::uuid, $3::integer)
           ON CONFLICT (revocation_seq) DO NOTHING`,
          [rev.data.revocationSeq, rev.data.userId, rev.data.revokedBeforeEpoch]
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
            rev.data.sessionId,
            rev.data.userId,
            rev.data.revocationSeq,
            rev.data.sourceRecordedAt,
            rev.data.retainUntil,
          ]
        );
        await client.query(
          `INSERT INTO core_applied_revocation_seqs (revocation_seq, user_id, revoked_session_id)
           VALUES ($1::bigint, $2::uuid, $3::uuid)
           ON CONFLICT (revocation_seq) DO NOTHING`,
          [rev.data.revocationSeq, rev.data.userId, rev.data.sessionId]
        );
      }

      const stRes = await client.query<{ last_applied_source_seq: string }>(
        `SELECT last_applied_source_seq::text FROM core_revocation_sync_state WHERE singleton_id = 1 FOR UPDATE`
      );
      const currentContiguous = Number(stRes.rows[0]!.last_applied_source_seq);
      const nextContiguous = await advanceContiguousAppliedSeq(client, currentContiguous);
      committedSeq = nextContiguous;

      await client.query(
        `UPDATE core_revocation_sync_state
         SET last_applied_source_seq = $1::bigint,
             target_source_watermark = GREATEST(target_source_watermark, $2::bigint),
             last_stream_heartbeat_at = GREATEST(last_stream_heartbeat_at, $3::timestamptz)
         WHERE singleton_id = 1`,
        [nextContiguous, rev.data.revocationSeq, rev.data.sourceRecordedAt]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    // ONLY AFTER Core DB COMMIT: record local instance cache and send ACK (H5)
    this.instanceCache.recordInstanceUpdated(this.config.instanceId, committedSeq);
    const ackOk = await this.ackClient.sendAck(this.config.consumerId, committedSeq);
    if (ackOk) {
      await this.pool.query(
        `UPDATE core_revocation_sync_state
         SET last_acked_to_identity_seq = GREATEST(last_acked_to_identity_seq, $1::bigint)
         WHERE singleton_id = 1`,
        [committedSeq]
      );
    }

    return { handled: true, kind: 'REVOCATION', lastAppliedSourceSeq: committedSeq };
  }
}
