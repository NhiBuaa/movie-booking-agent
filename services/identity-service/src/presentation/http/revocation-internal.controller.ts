import type pg from 'pg';
import {
  evaluateInternalRevocationAckRules,
  InternalRevocationAckRequestSchema,
  InternalRevocationSinceQuerySchema,
} from '@platform/contracts';
import type { IdentityRouteContext } from '../../server.ts';
import type { IdentityRecoveryConfig } from '../../recovery-config.ts';
import { authenticateInternalVpcCall } from './internal-auth.guard.ts';

function jsonResp(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function createRevocationInternalControllers(params: {
  pool: pg.Pool;
  recoveryConfig: IdentityRecoveryConfig;
}) {
  const watermark = async (ctx: IdentityRouteContext): Promise<Response> => {
    const auth = authenticateInternalVpcCall(ctx.rawReq, params.recoveryConfig, ['cinema-core']);
    if (!auth.ok) {
      return jsonResp({ success: false, code: auth.code, message: auth.message }, 401);
    }

    const res = await params.pool.query<{
      last_seq: string;
      earliest_retained_seq: string;
      server_time: string;
    }>(
      `SELECT
         last_seq::text,
         earliest_retained_seq::text,
         to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS server_time
       FROM identity_revocation_watermarks
       WHERE scope = 'SESSION_REVOCATION'`
    );

    const row = res.rows[0];
    if (!row) {
      return jsonResp(
        { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Revocation watermark unavailable.' },
        503
      );
    }

    return jsonResp(
      {
        latestRevocationSeq: Number(row.last_seq),
        earliestRetainedSeq: Number(row.earliest_retained_seq),
        serverTime: row.server_time,
      },
      200
    );
  };

  const since = async (ctx: IdentityRouteContext): Promise<Response> => {
    const auth = authenticateInternalVpcCall(ctx.rawReq, params.recoveryConfig, ['cinema-core']);
    if (!auth.ok) {
      return jsonResp({ success: false, code: auth.code, message: auth.message }, 401);
    }

    const rawQuery: Record<string, string> = {};
    for (const key of ctx.searchParams.keys()) {
      rawQuery[key] = ctx.searchParams.get(key) ?? '';
    }
    const parsedQuery = InternalRevocationSinceQuerySchema.safeParse(rawQuery);
    if (!parsedQuery.success) {
      return jsonResp(
        { success: false, code: 'BAD_REQUEST', message: 'Invalid afterSeq or limit parameters.' },
        400
      );
    }

    const { afterSeq, limit } = parsedQuery.data;

    const client = await params.pool.connect();
    try {
      await client.query('BEGIN');
      const wmRes = await client.query<{
        last_seq: string;
        earliest_retained_seq: string;
        server_time: string;
      }>(
        `SELECT
           last_seq::text,
           earliest_retained_seq::text,
           to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS server_time
         FROM identity_revocation_watermarks
         WHERE scope = 'SESSION_REVOCATION'
         FOR SHARE`
      );
      const wm = wmRes.rows[0];
      if (!wm) {
        await client.query('ROLLBACK');
        return jsonResp(
          { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Revocation watermark unavailable.' },
          503
        );
      }

      const latestSeq = Number(wm.last_seq);
      const earliestRetainedSeq = Number(wm.earliest_retained_seq);

      if (afterSeq < earliestRetainedSeq - 1) {
        await client.query('COMMIT');
        return jsonResp(
          {
            success: false,
            code: 'REVOCATION_HISTORY_PRUNED',
            earliestRetainedSeq,
            latestRevocationSeq: latestSeq,
            reseedRequired: true,
            message: 'Requested revocation sequence has been pruned; trusted reseed required.',
          },
          410
        );
      }

      const evRes = await client.query<{ payload: unknown }>(
        `SELECT payload
         FROM outbox_events
         WHERE (topic = 'USER_SESSION_REVOCATION' OR aggregate_type = 'revocation')
           AND revocation_seq IS NOT NULL
           AND revocation_seq > $1::bigint
           AND revocation_seq <= $2::bigint
         ORDER BY revocation_seq ASC
         LIMIT $3::integer`,
        [afterSeq, latestSeq, limit]
      );

      await client.query('COMMIT');
      return jsonResp(
        {
          events: evRes.rows.map((r) => r.payload),
          watermarkLatestSeq: latestSeq,
          earliestRetainedSeq,
          serverTime: wm.server_time,
        },
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResp(
        { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Failed to load revocation batch.' },
        503
      );
    } finally {
      client.release();
    }
  };

  const ack = async (ctx: IdentityRouteContext): Promise<Response> => {
    const auth = authenticateInternalVpcCall(ctx.rawReq, params.recoveryConfig, ['cinema-core']);
    if (!auth.ok) {
      return jsonResp({ success: false, code: auth.code, message: auth.message }, 401);
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResp({ success: false, code: 'BAD_REQUEST', message: 'Malformed ACK JSON.' }, 400);
    }

    const parsed = InternalRevocationAckRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResp({ success: false, code: 'BAD_REQUEST', message: 'Invalid ACK payload.' }, 400);
    }

    const client = await params.pool.connect();
    try {
      await client.query('BEGIN');

      const wmRes = await client.query<{
        last_seq: string;
        earliest_retained_seq: string;
      }>(
        `SELECT last_seq::text, earliest_retained_seq::text
         FROM identity_revocation_watermarks
         WHERE scope = 'SESSION_REVOCATION'
         FOR SHARE`
      );
      const wm = wmRes.rows[0];
      if (!wm) {
        await client.query('ROLLBACK');
        return jsonResp(
          { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Watermark unavailable.' },
          503
        );
      }

      const cpRes = await client.query<{
        consumer_id: string;
        service_principal: string;
        status: 'ACTIVE' | 'RETIRED';
        last_acked_contiguous_seq: string;
      }>(
        `SELECT consumer_id, service_principal, status, last_acked_contiguous_seq::text
         FROM identity_revocation_consumer_checkpoints
         WHERE consumer_id = $1::varchar
         FOR UPDATE`,
        [parsed.data.consumerId]
      );
      const cp = cpRes.rows[0] ?? null;

      const decision = evaluateInternalRevocationAckRules({
        authenticatedServicePrincipal: auth.servicePrincipal,
        requestedConsumerId: parsed.data.consumerId,
        ackedContiguousSeq: parsed.data.ackedContiguousSeq,
        registeredConsumer: cp
          ? {
              consumerId: cp.consumer_id,
              servicePrincipal: cp.service_principal,
              status: cp.status,
              lastAckedContiguousSeq: Number(cp.last_acked_contiguous_seq),
            }
          : null,
        committedSourceLastSeq: Number(wm.last_seq),
      });

      if (!decision.ok) {
        await client.query('ROLLBACK');
        return jsonResp(
          {
            success: false,
            code: decision.code,
            message: `ACK rejected with ${decision.code}.`,
          },
          decision.httpStatus
        );
      }

      const updatedRes = await client.query<{
        last_acked_contiguous_seq: string;
        server_time: string;
      }>(
        `UPDATE identity_revocation_consumer_checkpoints
         SET last_acked_contiguous_seq = GREATEST(last_acked_contiguous_seq, $2::bigint),
             last_acked_at = clock_timestamp()
         WHERE consumer_id = $1::varchar
         RETURNING
           last_acked_contiguous_seq::text,
           to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS server_time`,
        [parsed.data.consumerId, decision.nextAckedContiguousSeq]
      );

      await client.query('COMMIT');
      return jsonResp(
        {
          consumerId: cp!.consumer_id,
          servicePrincipal: cp!.service_principal,
          consumerStatus: 'ACTIVE',
          lastAckedContiguousSeq: Number(updatedRes.rows[0]!.last_acked_contiguous_seq),
          earliestRetainedSeq: Number(wm.earliest_retained_seq),
          committedLastSeq: Number(wm.last_seq),
          serverTime: updatedRes.rows[0]!.server_time,
        },
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResp(
        { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Failed to persist revocation ACK.' },
        503
      );
    } finally {
      client.release();
    }
  };

  return { watermark, since, ack };
}
