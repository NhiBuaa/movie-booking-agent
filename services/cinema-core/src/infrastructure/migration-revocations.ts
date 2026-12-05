import type { PoolClient } from 'pg';
import { z } from 'zod';

const sequence = z.string().regex(/^[1-9][0-9]{0,18}$/)
  .pipe(z.string().refine((value) => BigInt(value) <= 9223372036854775807n));
const source = z.string().trim().min(1);

// The operator supplies references to records already verified by Identity/Core.
// This evidence describes an existing recovery. Adoption never performs reseed.
export const revocationHistorySchema = z.strictObject({
  trustedReseed: z.strictObject({ throughSeq: sequence, source }).optional(),
  prunedSids: z.array(z.strictObject({
    throughSeq: sequence,
    userId: z.uuid(),
    sessionId: z.uuid(),
    revokedAt: z.iso.datetime({ offset: true }),
    retainUntil: z.iso.datetime({ offset: true }),
    source,
  })).optional(),
});

export type RevocationHistoryEvidence = z.infer<typeof revocationHistorySchema>;

export async function verifyRevocationData(client: PoolClient, evidence?: RevocationHistoryEvidence) {
  const history = revocationHistorySchema.optional().parse(evidence);
  const pruning = (history?.prunedSids ?? []).map((entry) => ({
    seq: entry.throughSeq, subject: entry.userId, sid: entry.sessionId,
    revoked_at: entry.revokedAt, retain_until: entry.retainUntil,
  }));
  // A-05 allows pruning strictly below checkpoint - 10,000. Find the last
  // missing sequence there without generating the prefix. A subject's epoch
  // event after the gap and any snapshot cut bounds its earlier source epochs.
  // Include logged events above the checkpoint: consumer/backfill use GREATEST
  // even when application is out of order.
  const { rows } = await client.query<{ valid: boolean }>(`
    WITH logged AS (
      SELECT * FROM public.core_applied_revocation_seqs
    ), retention AS (
      SELECT s.*, GREATEST(10001, last_applied_source_seq) - 10001 AS prune_limit
      FROM public.core_revocation_sync_state s WHERE singleton_id = 1
    ), bounds AS (
      SELECT r.*, GREATEST(r.prune_limit, $1::bigint) AS prefix FROM retention r
    ), prune_edges AS (
      SELECT e.revocation_seq AS seq FROM logged e CROSS JOIN bounds b
      WHERE e.revocation_seq BETWEEN 1 AND b.prune_limit
      UNION ALL
      SELECT prune_limit + 1 FROM bounds
    ), prune_gaps AS (
      SELECT seq, lag(seq, 1, 0::bigint) OVER (ORDER BY seq) AS previous_seq
      FROM prune_edges
    ), epoch_evidence_cut AS (
      SELECT GREATEST($1::bigint, COALESCE(max(seq - 1) FILTER (WHERE seq - previous_seq > 1), 0))
        AS through_seq
      FROM prune_gaps
    ), epoch_history AS (
      SELECT user_id, max(min_valid_session_epoch) AS max_epoch, max(revocation_seq) AS last_epoch_seq
      FROM logged WHERE min_valid_session_epoch IS NOT NULL GROUP BY user_id
    ), epochs AS (
      SELECT * FROM public.core_identity_revocations
    ), sessions AS (
      SELECT * FROM public.core_identity_session_revocations
    ), pruned AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb)
        AS p(seq bigint, subject uuid, sid uuid, revoked_at timestamptz, retain_until timestamptz)
    )
    SELECT EXISTS (
      SELECT 1 FROM bounds b
      WHERE b.last_applied_source_seq >= 0
        AND b.last_acked_to_identity_seq BETWEEN 0 AND b.last_applied_source_seq
        AND b.target_source_watermark >= 0
        AND $1::bigint <= b.last_applied_source_seq
        AND (SELECT count(*) FROM logged e
             WHERE e.revocation_seq > b.prefix AND e.revocation_seq <= b.last_applied_source_seq)
            = b.last_applied_source_seq - b.prefix
        AND ((b.last_applied_source_seq = $1::bigint AND $1::bigint > 0)
          OR NOT EXISTS (SELECT 1 FROM logged e WHERE e.revocation_seq = NULLIF(b.last_applied_source_seq, 9223372036854775807) + 1))
    ) AND NOT EXISTS (
      SELECT 1 FROM epochs p CROSS JOIN bounds b CROSS JOIN epoch_evidence_cut cut
      LEFT JOIN logged e ON e.revocation_seq = p.last_revocation_seq
      LEFT JOIN epoch_history h ON h.user_id = p.user_id
      WHERE h.last_epoch_seq IS NULL OR h.last_epoch_seq <= cut.through_seq
        OR p.min_valid_session_epoch IS DISTINCT FROM h.max_epoch
        OR p.min_valid_session_epoch <= 0 OR p.last_revocation_seq <= 0
        OR (e.revocation_seq IS NULL AND p.last_revocation_seq > b.prefix)
        OR (e.revocation_seq IS NOT NULL AND
            (e.user_id <> p.user_id OR e.min_valid_session_epoch IS NULL OR
             e.min_valid_session_epoch > p.min_valid_session_epoch))
    ) AND NOT EXISTS (
      SELECT 1 FROM sessions p CROSS JOIN bounds b
      LEFT JOIN logged e ON e.revocation_seq = p.last_revocation_seq
      WHERE p.last_revocation_seq <= 0 OR p.retain_until < p.revoked_at + interval '24 hours'
        OR (e.revocation_seq IS NULL AND p.last_revocation_seq > b.prefix)
        OR (e.revocation_seq IS NOT NULL AND
            (e.user_id <> p.user_id OR e.revoked_session_id IS DISTINCT FROM p.session_id))
    ) AND NOT EXISTS (
      SELECT 1 FROM pruned p CROSS JOIN bounds b
      LEFT JOIN logged e ON e.revocation_seq = p.seq
      WHERE p.seq > b.last_applied_source_seq
        OR p.retain_until < p.revoked_at + interval '24 hours'
        OR p.retain_until >= statement_timestamp()
        OR e.user_id IS DISTINCT FROM p.subject OR e.revoked_session_id IS DISTINCT FROM p.sid
    ) AND NOT EXISTS (
      SELECT 1 FROM logged e
      LEFT JOIN epochs u ON u.user_id = e.user_id
      LEFT JOIN sessions p ON p.session_id = e.revoked_session_id
      WHERE e.revocation_seq <= 0 OR e.min_valid_session_epoch <= 0
        OR (e.min_valid_session_epoch IS NULL) = (e.revoked_session_id IS NULL)
        OR (e.min_valid_session_epoch IS NOT NULL AND
            (u.user_id IS NULL OR u.last_revocation_seq < e.revocation_seq OR
             u.min_valid_session_epoch < e.min_valid_session_epoch))
        OR (e.revoked_session_id IS NOT NULL AND (
          (p.session_id IS NOT NULL AND (p.user_id <> e.user_id OR p.last_revocation_seq < e.revocation_seq))
          OR (p.session_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM pruned x
            WHERE x.subject = e.user_id AND x.sid = e.revoked_session_id AND x.seq >= e.revocation_seq
          ))
        ))
    ) AS valid
  `, [history?.trustedReseed?.throughSeq ?? '0', JSON.stringify(pruning)]);
  if (!rows[0]?.valid) {
    throw new Error('Cinema Core legacy revocation data is incomplete or inconsistent. Reconcile with the Identity/Core owners before adoption.');
  }
}
