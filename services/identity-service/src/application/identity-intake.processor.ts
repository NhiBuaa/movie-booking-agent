import type pg from 'pg';
import type { ClaimCheckSenderIdentity } from '@platform/contracts';
import type { IdentityRecoveryConfig } from '../recovery-config.ts';
import {
  decryptClaimCheckJson,
  encryptClaimCheckJson,
  type ClaimCheckPasswordResetPlaintextPayload,
} from '../infrastructure/crypto/claim-check-cipher.ts';
import { issueUniqueOtpForCycle } from '../infrastructure/crypto/otp-crypto.ts';
import { generateUUIDv7 } from '../utils/uuid.ts';

export const DEFAULT_RECOVERY_SENDER_IDENTITY: ClaimCheckSenderIdentity = {
  profile: 'SECURITY_AUTH_NOREPLY',
  from: 'Cinora <no-reply@cinora.vn>',
  replyTo: 'hotro@cinora.vn',
  brandName: 'CINORA',
};

interface ClaimedIntakeRow {
  id: string;
  intake_seq: string;
  request_kind: 'REQUEST' | 'RESEND';
  encrypted_email: string | null;
  request_id: string;
  actor_scope: string;
  expires_at: Date;
}

export interface IntakeProcessorBatchResult {
  claimedCount: number;
  issuedCount: number;
  noopCount: number;
  staleCount: number;
  expiredCount: number;
  failedTerminalCount: number;
}

export class IdentityIntakeProcessor {
  private readonly pool: pg.Pool;
  private readonly recoveryConfig: IdentityRecoveryConfig;
  private readonly senderIdentity: ClaimCheckSenderIdentity;
  private readonly workerId: string;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  // Test hook for deterministic R7 / concurrency tests
  private readonly drawCandidateOtp?: () => string;

  constructor(options: {
    pool: pg.Pool;
    recoveryConfig: IdentityRecoveryConfig;
    senderIdentity?: ClaimCheckSenderIdentity;
    workerId?: string;
    drawCandidateOtp?: () => string;
  }) {
    this.pool = options.pool;
    this.recoveryConfig = options.recoveryConfig;
    this.senderIdentity = options.senderIdentity ?? DEFAULT_RECOVERY_SENDER_IDENTITY;
    this.workerId = options.workerId ?? `ident-intake-${process.pid}`;
    this.drawCandidateOtp = options.drawCandidateOtp;
  }

  async processBatch(limit = 20): Promise<IntakeProcessorBatchResult> {
    if (this.running) {
      return {
        claimedCount: 0,
        issuedCount: 0,
        noopCount: 0,
        staleCount: 0,
        expiredCount: 0,
        failedTerminalCount: 0,
      };
    }
    this.running = true;
    try {
      const summary: IntakeProcessorBatchResult = {
        claimedCount: 0,
        issuedCount: 0,
        noopCount: 0,
        staleCount: 0,
        expiredCount: 0,
        failedTerminalCount: 0,
      };

      const claimed = await this.pool.query<ClaimedIntakeRow>(
        `WITH candidate AS (
           SELECT id
           FROM password_recovery_intake_requests
           WHERE (status = 'ACCEPTED' OR (status = 'PROCESSING' AND lease_expires_at <= clock_timestamp()))
             AND expires_at > clock_timestamp()
           ORDER BY intake_seq ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE password_recovery_intake_requests r
         SET status = 'PROCESSING',
             lease_owner = $2::varchar,
             lease_expires_at = clock_timestamp() + interval '30 seconds',
             attempt_count = r.attempt_count + 1
         FROM candidate
         WHERE r.id = candidate.id
         RETURNING r.id, r.intake_seq::text, r.request_kind, r.encrypted_email, r.request_id, r.actor_scope, r.expires_at`,
        [limit, this.workerId]
      );

      summary.claimedCount = claimed.rows.length;

      for (const intake of claimed.rows) {
        const outcome = await this.processOneIntake(intake);
        if (outcome === 'PROCESSED_ISSUED') summary.issuedCount += 1;
        else if (outcome === 'PROCESSED_NOOP') summary.noopCount += 1;
        else if (outcome === 'STALE_SUPERSEDED') summary.staleCount += 1;
        else if (outcome === 'EXPIRED') summary.expiredCount += 1;
        else summary.failedTerminalCount += 1;
      }

      return summary;
    } finally {
      this.running = false;
    }
  }

  private async markIntakeTerminal(
    client: pg.PoolClient,
    intakeId: string,
    status: 'PROCESSED_ISSUED' | 'PROCESSED_NOOP' | 'STALE_SUPERSEDED' | 'EXPIRED' | 'FAILED_TERMINAL',
    lastErrorCode: string | null = null
  ): Promise<void> {
    await client.query(
      `UPDATE password_recovery_intake_requests
       SET status = $2::varchar,
           encrypted_email = NULL,
           last_error_code = $3::varchar,
           lease_owner = NULL,
           lease_expires_at = NULL,
           processed_at = clock_timestamp()
       WHERE id = $1::uuid`,
      [intakeId, status, lastErrorCode]
    );
  }

  private async processOneIntake(
    intake: ClaimedIntakeRow
  ): Promise<'PROCESSED_ISSUED' | 'PROCESSED_NOOP' | 'STALE_SUPERSEDED' | 'EXPIRED' | 'FAILED_TERMINAL'> {
    if (!intake.encrypted_email) {
      const c = await this.pool.connect();
      try {
        await c.query('BEGIN');
        await this.markIntakeTerminal(c, intake.id, 'FAILED_TERMINAL', 'MISSING_ENCRYPTED_EMAIL');
        await c.query('COMMIT');
      } finally {
        c.release();
      }
      return 'FAILED_TERMINAL';
    }

    let canonicalEmail: string;
    try {
      const dec = decryptClaimCheckJson<{ canonicalEmail: string }>({
        ciphertext: intake.encrypted_email,
        keyRing: this.recoveryConfig.claimCheckEncryptionKeys,
        aadContext: `RECOVERY_INTAKE:${intake.id}`,
      });
      canonicalEmail = dec.canonicalEmail.trim().toLowerCase();
    } catch {
      const c = await this.pool.connect();
      try {
        await c.query('BEGIN');
        await this.markIntakeTerminal(c, intake.id, 'FAILED_TERMINAL', 'INTAKE_DECRYPT_FAILED');
        await c.query('COMMIT');
      } finally {
        c.release();
      }
      return 'FAILED_TERMINAL';
    }

    const preLookup = await this.pool.query<{ id: string }>(
      `SELECT id FROM users WHERE LOWER(TRIM(email)) = $1 LIMIT 1`,
      [canonicalEmail]
    );

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Re-check intake expiration under lock (R10 mutual guard)
      const intakeCheck = await client.query<{ status: string; expired: boolean }>(
        `SELECT status, expires_at <= clock_timestamp() AS expired
         FROM password_recovery_intake_requests
         WHERE id = $1::uuid
         FOR UPDATE`,
        [intake.id]
      );
      const lockedIntake = intakeCheck.rows[0];
      if (!lockedIntake || lockedIntake.status === 'EXPIRED' || lockedIntake.expired) {
        await this.markIntakeTerminal(client, intake.id, 'EXPIRED', 'INTAKE_EXPIRED');
        await client.query('COMMIT');
        return 'EXPIRED';
      }

      const candidateUserId = preLookup.rows[0]?.id;
      if (!candidateUserId) {
        await this.markIntakeTerminal(client, intake.id, 'PROCESSED_NOOP', 'ACCOUNT_NOT_FOUND');
        await client.query('COMMIT');
        return 'PROCESSED_NOOP';
      }

      // Canonical lock order step (1): users FOR UPDATE
      const userRes = await client.query<{
        id: string;
        name: string;
        email: string;
        email_version: number;
        status: string;
        last_processed_recovery_intake_seq: string;
      }>(
        `SELECT id, name, email, email_version, status, last_processed_recovery_intake_seq::text
         FROM users
         WHERE id = $1::uuid
         FOR UPDATE`,
        [candidateUserId]
      );

      const user = userRes.rows[0];
      if (!user) {
        await this.markIntakeTerminal(client, intake.id, 'PROCESSED_NOOP', 'ACCOUNT_NOT_FOUND');
        await client.query('COMMIT');
        return 'PROCESSED_NOOP';
      }

      const intakeSeqNum = BigInt(intake.intake_seq);
      const lastProcessedSeqNum = BigInt(user.last_processed_recovery_intake_seq);
      if (intakeSeqNum <= lastProcessedSeqNum) {
        await this.markIntakeTerminal(client, intake.id, 'STALE_SUPERSEDED', 'STALE_INTAKE_SEQ');
        await client.query('COMMIT');
        return 'STALE_SUPERSEDED';
      }

      const currentNormalizedEmail = user.email.trim().toLowerCase();
      if (
        currentNormalizedEmail !== canonicalEmail ||
        (user.status !== 'ACTIVE' && user.status !== 'PENDING_CLOSURE')
      ) {
        // T035: Proactively revoke lingering recovery cycles when account becomes LOCKED/DELETED or email changed
        const revokeReason =
          user.status === 'LOCKED'
            ? 'USER_LOCKED'
            : user.status === 'DELETED'
              ? 'USER_DELETED'
              : 'EMAIL_CHANGED';
        await client.query(
          `UPDATE verifications
           SET status = 'REVOKED', revocation_reason = $2::varchar, updated_at = clock_timestamp()
           WHERE user_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'PENDING'`,
          [user.id, revokeReason]
        );
        await client.query(
          `UPDATE password_recovery_claim_check_payloads
           SET status = 'REVOKED', encrypted_payload = NULL, revoked_at = clock_timestamp()
           WHERE user_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'ACTIVE'`,
          [user.id]
        );
        await client.query(
          `UPDATE password_recovery_reset_grants
           SET status = 'REVOKED', revocation_reason = $2::varchar, revoked_at = clock_timestamp(), updated_at = clock_timestamp()
           WHERE user_id = $1::uuid AND status = 'ACTIVE'`,
          [user.id, revokeReason]
        );
        await client.query(
          `UPDATE users SET last_processed_recovery_intake_seq = $2::bigint WHERE id = $1::uuid`,
          [user.id, intake.intake_seq]
        );
        await this.markIntakeTerminal(client, intake.id, 'PROCESSED_NOOP', 'ACCOUNT_INELIGIBLE');
        await client.query('COMMIT');
        return 'PROCESSED_NOOP';
      }

      // Canonical lock order steps (2) -> (3) -> (4)
      await client.query(
        `SELECT id FROM verifications WHERE user_id = $1::uuid AND purpose = 'PASSWORD_RESET' FOR UPDATE`,
        [user.id]
      );
      await client.query(
        `SELECT id FROM password_recovery_claim_check_payloads WHERE user_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'ACTIVE' FOR UPDATE`,
        [user.id]
      );
      await client.query(
        `SELECT id FROM password_recovery_reset_grants WHERE user_id = $1::uuid AND status = 'ACTIVE' FOR UPDATE`,
        [user.id]
      );

      // R7 — Query historical OTP cycles within otpDedupWindowHours (24h) under users FOR UPDATE
      const histRes = await client.query<{
        id: string;
        otp_hmac_key_id: string | null;
        otp_hmac: string | null;
      }>(
        `SELECT id, otp_hmac_key_id, otp_hmac
         FROM verifications
         WHERE user_id = $1::uuid
           AND purpose = 'PASSWORD_RESET'
           AND issued_at >= clock_timestamp() - make_interval(hours => $2)`,
        [user.id, this.recoveryConfig.otpDedupWindowHours]
      );

      const historicalCycles = histRes.rows
        .filter((r) => Boolean(r.otp_hmac_key_id && r.otp_hmac))
        .map((r) => ({
          verificationId: r.id,
          otpHmacKeyId: r.otp_hmac_key_id!,
          otpHmacHex: r.otp_hmac!,
        }));

      const nextVerificationId = generateUUIDv7();
      const otpIssued = issueUniqueOtpForCycle({
        nextVerificationId,
        activeKeyId: this.recoveryConfig.otpActiveKeyId,
        keyRing: this.recoveryConfig.otpHmacKeys,
        historicalCyclesInWindow: historicalCycles,
        drawCandidateOtp: this.drawCandidateOtp,
      });

      if (!otpIssued.ok) {
        // R7 fail-safe: DO NOT supersede or alter currently active OTP / grant!
        await client.query(
          `UPDATE users SET last_processed_recovery_intake_seq = $2::bigint WHERE id = $1::uuid`,
          [user.id, intake.intake_seq]
        );
        await this.markIntakeTerminal(client, intake.id, 'FAILED_TERMINAL', otpIssued.reason);
        await client.query('COMMIT');
        return 'FAILED_TERMINAL';
      }

      // Finding #3: Unified SUPERSEDED milestone for any active pending OTP, Claim Check & Step 2->3 grant
      await client.query(
        `UPDATE verifications
         SET status = 'SUPERSEDED', updated_at = clock_timestamp()
         WHERE user_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'PENDING'`,
        [user.id]
      );

      await client.query(
        `UPDATE password_recovery_claim_check_payloads
         SET status = 'REVOKED', encrypted_payload = NULL, revoked_at = clock_timestamp()
         WHERE user_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'ACTIVE'`,
        [user.id]
      );

      await client.query(
        `UPDATE password_recovery_reset_grants
         SET status = 'SUPERSEDED', revoked_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE user_id = $1::uuid AND status = 'ACTIVE'`,
        [user.id]
      );

      const dbTimestamps = await client.query<{
        issued_at_iso: string;
        expires_at_iso: string;
        issued_ts: Date;
        expires_ts: Date;
      }>(
        `SELECT
           to_char(t, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS issued_at_iso,
           to_char(t + interval '15 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at_iso,
           t AS issued_ts,
           t + interval '15 minutes' AS expires_ts
         FROM (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS t) q`
      );
      const { issued_at_iso: issuedAtIso, expires_at_iso: expiresAtIso } = dbTimestamps.rows[0]!;

      await client.query(
        `INSERT INTO verifications (
           id, identifier, value, purpose, user_id, target_email, target_email_version,
           otp_hmac_key_id, otp_hmac, attempt_count, max_attempts, status, issued_at, expires_at
         )
         VALUES (
           $1::uuid, $2::text, $3::text, 'PASSWORD_RESET', $4::uuid, $5::varchar, $6::integer,
           $7::varchar, $3::char(64), 0, 5, 'PENDING', $8::timestamptz, $9::timestamptz
         )`,
        [
          nextVerificationId,
          `pwd-reset:${user.id}`,
          otpIssued.nextOtpHmacHex,
          user.id,
          user.email,
          user.email_version,
          otpIssued.nextOtpHmacKeyId,
          issuedAtIso,
          expiresAtIso,
        ]
      );

      const claimId = generateUUIDv7();
      const claimPayloadObj: ClaimCheckPasswordResetPlaintextPayload = {
        templateVersion: 'v1',
        senderIdentity: this.senderIdentity,
        recipientEmail: user.email,
        otpCode: otpIssued.rawOtp,
        userName: user.name,
        issuedAt: issuedAtIso,
        expiresAt: expiresAtIso,
      };
      const encryptedClaimPayload = encryptClaimCheckJson({
        plaintextObject: claimPayloadObj,
        keyVersion: this.recoveryConfig.claimCheckActiveKeyVersion,
        keyRing: this.recoveryConfig.claimCheckEncryptionKeys,
        aadContext: `PASSWORD_RESET:${claimId}`,
      });

      await client.query(
        `INSERT INTO password_recovery_claim_check_payloads (
           id, user_id, reference_id, purpose, status, encrypted_payload, key_version, expires_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'PASSWORD_RESET', 'ACTIVE', $4::text, $5::varchar, $6::timestamptz
         )`,
        [
          claimId,
          user.id,
          nextVerificationId,
          encryptedClaimPayload,
          this.recoveryConfig.claimCheckActiveKeyVersion,
          expiresAtIso,
        ]
      );

      const outboxEventId = generateUUIDv7();
      const outboxEventPayload = {
        eventId: outboxEventId,
        eventType: 'SECURITY_EMAIL_DISPATCH_REQUESTED' as const,
        eventVersion: 'v1' as const,
        timestamp: issuedAtIso,
        data: {
          claimId,
          referenceId: nextVerificationId,
          purpose: 'PASSWORD_RESET' as const,
          sourceService: 'IDENTITY' as const,
          expiresAt: expiresAtIso,
        },
      };

      await client.query(
        `INSERT INTO outbox_events (
           id, aggregate_type, aggregate_id, aggregate_sequence_number, event_type, payload, topic
         )
         VALUES ($1::uuid, 'AUTH', $2::uuid, $3::bigint, 'SECURITY_EMAIL_DISPATCH_REQUESTED', $4::jsonb, 'SECURITY_EMAIL_DISPATCH')`,
        [outboxEventId, nextVerificationId, intake.intake_seq, JSON.stringify(outboxEventPayload)]
      );

      const auditId = generateUUIDv7();
      await client.query(
        `INSERT INTO password_recovery_audit_outbox_events (
           id, event_type, request_id, actor_user_id, actor_scope, target_type, target_id, outcome, reason_code, expires_at
         )
         VALUES (
           $1::uuid, 'PASSWORD_RESET_OTP_ISSUED', $2::varchar, $3::uuid, $4::varchar, 'VERIFICATION_OTP',
           $5::uuid, 'SUCCESS', $6::varchar, clock_timestamp() + interval '30 days'
         )`,
        [
          auditId,
          intake.request_id,
          user.id,
          intake.actor_scope,
          nextVerificationId,
          intake.request_kind === 'RESEND' ? 'OTP_RESENT_SUPERSEDED_PREVIOUS' : 'OTP_ISSUED',
        ]
      );

      await client.query(
        `UPDATE users SET last_processed_recovery_intake_seq = $2::bigint WHERE id = $1::uuid`,
        [user.id, intake.intake_seq]
      );
      await this.markIntakeTerminal(client, intake.id, 'PROCESSED_ISSUED');
      await client.query('COMMIT');
      return 'PROCESSED_ISSUED';
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      const c = await this.pool.connect().catch(() => null);
      if (c) {
        try {
          await c.query('BEGIN');
          await this.markIntakeTerminal(c, intake.id, 'FAILED_TERMINAL', 'BUSINESS_WRITE_FAILED');
          await c.query('COMMIT');
        } catch {
          await c.query('ROLLBACK').catch(() => undefined);
        } finally {
          c.release();
        }
      }
      return 'FAILED_TERMINAL';
    } finally {
      client.release();
    }
  }

  start(intervalMs = 500): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.processBatch().catch(() => undefined);
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
