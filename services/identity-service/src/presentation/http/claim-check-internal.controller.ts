import type pg from 'pg';
import type { IdentityRouteContext } from '../../server.ts';
import type { IdentityRecoveryConfig } from '../../recovery-config.ts';
import {
  decryptClaimCheckJson,
  type ClaimCheckPasswordResetPlaintextPayload,
} from '../../infrastructure/crypto/claim-check-cipher.ts';
import { authenticateInternalVpcCall } from './internal-auth.guard.ts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResp(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function createClaimCheckInternalHandler(params: {
  pool: pg.Pool;
  recoveryConfig: IdentityRecoveryConfig;
}) {
  return async (ctx: IdentityRouteContext): Promise<Response> => {
    const auth = authenticateInternalVpcCall(ctx.rawReq, params.recoveryConfig, [
      'notification-service',
    ]);
    if (!auth.ok) {
      return jsonResp({ success: false, code: auth.code, message: auth.message }, 401);
    }

    const prefix = '/api/v1/internal/claim-check/';
    const claimId = ctx.pathname.startsWith(prefix) ? ctx.pathname.slice(prefix.length) : '';
    if (!UUID_REGEX.test(claimId)) {
      return jsonResp(
        {
          success: false,
          code: 'CLAIM_PURGED_OR_UNKNOWN',
          message: 'Claim check metadata no longer exists.',
        },
        404
      );
    }

    const preRow = await params.pool.query<{ user_id: string }>(
      `SELECT user_id FROM password_recovery_claim_check_payloads WHERE id = $1::uuid AND purpose = 'PASSWORD_RESET'`,
      [claimId]
    );
    const ownerUserId = preRow.rows[0]?.user_id;
    if (!ownerUserId) {
      return jsonResp(
        {
          success: false,
          code: 'CLAIM_PURGED_OR_UNKNOWN',
          message: 'Claim check metadata no longer exists.',
        },
        404
      );
    }

    const client = await params.pool.connect();
    try {
      await client.query('BEGIN');

      // Lock order (1) users -> (2) verifications -> (3) password_recovery_claim_check_payloads
      const userRes = await client.query<{
        id: string;
        email: string;
        email_version: number;
        status: string;
        security_locked_at: Date | null;
      }>(
        `SELECT id, email, email_version, status, security_locked_at
         FROM users
         WHERE id = $1::uuid
         FOR SHARE`,
        [ownerUserId]
      );
      const user = userRes.rows[0];

      const claimRes = await client.query<{
        id: string;
        reference_id: string;
        status: string;
        encrypted_payload: string | null;
        expired: boolean;
        issued_at_iso: string;
        expires_at_iso: string;
      }>(
        `SELECT
           c.id,
           c.reference_id,
           c.status,
           c.encrypted_payload,
           c.expires_at <= clock_timestamp() AS expired,
           to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS issued_at_iso,
           to_char(c.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at_iso
         FROM password_recovery_claim_check_payloads c
         WHERE c.id = $1::uuid AND c.purpose = 'PASSWORD_RESET'
         FOR UPDATE`,
        [claimId]
      );
      const claim = claimRes.rows[0];
      if (!claim) {
        await client.query('COMMIT');
        return jsonResp(
          {
            success: false,
            code: 'CLAIM_PURGED_OR_UNKNOWN',
            message: 'Claim check metadata no longer exists.',
          },
          404
        );
      }

      const verifRes = await client.query<{
        id: string;
        status: string | null;
        target_email: string | null;
        target_email_version: number | null;
        expired: boolean;
        before_security_lock: boolean;
      }>(
        `SELECT
           v.id,
           v.status,
           v.target_email,
           v.target_email_version,
           v.expires_at <= clock_timestamp() AS expired,
           (v.issued_at <= COALESCE($2::timestamptz, '-infinity'::timestamptz)) AS before_security_lock
         FROM verifications v
         WHERE v.id = $1::uuid AND v.purpose = 'PASSWORD_RESET'
         FOR SHARE`,
        [claim.reference_id, user?.security_locked_at ?? null]
      );
      const verif = verifRes.rows[0];

      const isActive =
        Boolean(user) &&
        (user!.status === 'ACTIVE' || user!.status === 'PENDING_CLOSURE') &&
        Boolean(verif) &&
        verif!.status === 'PENDING' &&
        !verif!.expired &&
        !verif!.before_security_lock &&
        verif!.target_email === user!.email &&
        verif!.target_email_version === user!.email_version &&
        claim.status === 'ACTIVE' &&
        !claim.expired &&
        Boolean(claim.encrypted_payload);

      if (!isActive) {
        const isExpired = claim.status === 'EXPIRED' || claim.expired || Boolean(verif?.expired);
        const errorCode = isExpired ? 'CLAIM_EXPIRED' : 'CLAIM_INVALIDATED';
        if (claim.status === 'ACTIVE') {
          await client.query(
            `UPDATE password_recovery_claim_check_payloads
             SET status = 'EXPIRED', encrypted_payload = NULL, revoked_at = COALESCE(revoked_at, clock_timestamp())
             WHERE id = $1::uuid`,
            [claim.id]
          );
        }
        await client.query('COMMIT');
        return jsonResp(
          {
            success: false,
            code: errorCode,
            message: 'Claim check payload is expired or invalidated.',
          },
          410
        );
      }

      const decrypted = decryptClaimCheckJson<ClaimCheckPasswordResetPlaintextPayload>({
        ciphertext: claim.encrypted_payload!,
        keyRing: params.recoveryConfig.claimCheckEncryptionKeys,
        aadContext: `PASSWORD_RESET:${claim.id}`,
      });

      await client.query('COMMIT');
      return jsonResp(
        {
          claimId: claim.id,
          purpose: 'PASSWORD_RESET',
          templateVersion: decrypted.templateVersion,
          senderIdentity: decrypted.senderIdentity,
          recipientEmail: decrypted.recipientEmail,
          otpCode: decrypted.otpCode,
          userName: decrypted.userName,
          issuedAt: decrypted.issuedAt,
          expiresAt: decrypted.expiresAt,
        },
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResp(
        {
          success: false,
          code: 'SERVICE_UNAVAILABLE',
          message: 'Temporary error retrieving or transitioning claim check.',
        },
        503
      );
    } finally {
      client.release();
    }
  };
}
