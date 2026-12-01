import { and, eq, sql } from 'drizzle-orm';
import {
  AUTHENTICATED_VERIFICATION_ALREADY_VERIFIED_MESSAGE,
  AUTHENTICATED_VERIFICATION_SENT_MESSAGE,
  AuthenticatedSendVerificationRequestSchema,
  EMAIL_VERIFICATION_MAX_ATTEMPTS,
  EMAIL_VERIFICATION_OTP_TTL_MS,
  EMAIL_VERIFICATION_PURPOSE,
  EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS,
  InternalClaimCheckConsumeRequestSchema,
  normalizeVerificationEmailInput,
  PublicVerificationRequestSchema,
  UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE,
  UNIFIED_VERIFICATION_REJECTED_MESSAGE,
  UNIFIED_VERIFICATION_RESEND_MESSAGE,
  UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE,
  VERIFICATION_AUTHENTICATED_SUCCESS_MESSAGE,
  VERIFICATION_UNAUTHENTICATED_SUCCESS_MESSAGE,
  VERIFICATION_USER_MISMATCH_MESSAGE,
  VerifyEmailOtpRequestSchema,
  type AuthenticatedSendVerificationResponse,
  type InternalClaimCheckConsumeResponse,
  type OutboxNotificationClaimCheckEvent,
  type PublicVerificationRequestResponse,
  type VerificationErrorCode,
  type VerifyEmailOtpSuccessResponse,
} from '@platform/contracts';
import type pg from 'pg';
import type { IdentityConfig } from '../config.ts';
import type { IdentityDb } from '../db/client.ts';
import * as schema from '../db/schema.ts';
import {
  hasValidClaimCheckCredential,
  hasValidInternalBffCredential,
} from '../http-boundary.ts';
import type { IdentityRouteContext, IdentityRouteHandler } from '../server.ts';
import {
  readAuthoritativeSessionByToken,
  verifySignedSessionCookieToken,
} from '../session-policy.ts';
import { generateUUIDv7 } from '../utils/uuid.ts';
import {
  enqueuePublicVerificationRequest,
  type PublicVerificationIssuer,
} from '../verification-request-intake.ts';
import {
  computeOtpHmac,
  decryptClaimCheckPayload,
  encryptClaimCheckPayload,
  generateSixDigitOtp,
  hmacAuditIdentifier,
  runDummyOtpHmacCheck,
  safeEqualStrings,
  verifyOtpHmacConstantTime,
} from '../verification-crypto.ts';
import type { VerificationLimiter } from '../verification-limiter.ts';

const AUDIT_RETENTION_DAYS = 30;
const AUDIT_RETENTION_MS = AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const PUBLIC_OTP_MIN_RESPONSE_MS = 100;
const SAFE_CORRELATION_ID_REGEX = /^[A-Za-z0-9_-]{16,64}$/;

export interface SourceAuditEventInput {
  correlationId: string;
  actorType: 'CUSTOMER' | 'GUEST' | 'SYSTEM';
  actorIdentifierRaw?: string;
  action:
    | 'OTP_ISSUED'
    | 'OTP_SUPERSEDED'
    | 'OTP_VERIFY_SUCCEEDED'
    | 'OTP_VERIFY_FAILED'
    | 'OTP_REVOKED_MAX_ATTEMPTS'
    | 'EMAIL_VERIFIED';
  targetUserId: string | null;
  outcome: 'SUCCEEDED' | 'REJECTED' | 'DEGRADED';
  reasonCode: string;
  occurredAt: Date;
}

export type MandatoryAuditWriter = (
  tx: pg.PoolClient,
  event: SourceAuditEventInput,
  config: IdentityConfig
) => Promise<void>;

export type AuditCollectorForwarder = (eventIds: string[]) => Promise<void>;

export interface IssueVerificationChallengeResult {
  challengeId: string;
  claimId: string;
  eventId: string;
  issuedAt: Date;
  expiresAt: Date;
  supersededChallengeIds: string[];
  auditIds: string[];
}

export type DrizzleIdentityTx = Parameters<Parameters<IdentityDb['transaction']>[0]>[0];

function buildIssuedChallengeArtifacts(input: {
  userId: string;
  email: string;
  emailVersion: number;
  now: Date;
  config: IdentityConfig;
}) {
  const normalizedEmail = input.email.trim().toLowerCase();
  const challengeId = generateUUIDv7(input.now.getTime());
  const claimId = generateUUIDv7(input.now.getTime());
  const eventId = generateUUIDv7(input.now.getTime());
  const issuedAt = input.now;
  const expiresAt = new Date(issuedAt.getTime() + EMAIL_VERIFICATION_OTP_TTL_MS);
  const otp = generateSixDigitOtp();
  const otpHmac = computeOtpHmac({
    secret: input.config.otpHmacSecret,
    challengeId,
    purpose: EMAIL_VERIFICATION_PURPOSE,
    userId: input.userId,
    emailVersion: input.emailVersion,
    otp,
  });
  const encryptedPayload = encryptClaimCheckPayload(input.config.claimCheckEncryptionKey, {
    toEmail: normalizedEmail,
    otp,
    userId: input.userId,
    emailVersion: input.emailVersion,
    expiresAt: expiresAt.toISOString(),
  });
  const outboxPayload: OutboxNotificationClaimCheckEvent = {
    schemaVersion: 1,
    eventId,
    claimId,
    purpose: EMAIL_VERIFICATION_PURPOSE,
    emailVersion: input.emailVersion,
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };

  return {
    normalizedEmail,
    challengeId,
    claimId,
    eventId,
    issuedAt,
    expiresAt,
    otpHmac,
    encryptedPayload,
    outboxPayload,
  };
}

/**
 * Resolves authoritative post-lock current timestamp using PostgreSQL `clock_timestamp()`
 * unless a deterministic test clock override is supplied (`#15`).
 */
export async function resolveDbNow(
  client: Pick<pg.PoolClient, 'query'>,
  injectedNow?: () => Date
): Promise<Date> {
  if (injectedNow) {
    return injectedNow();
  }
  const res = await client.query<{ now: Date }>('SELECT clock_timestamp() AS "now"');
  return new Date(res.rows[0]!.now);
}

export async function issueEmailVerificationChallengeDrizzleTx(input: {
  tx: DrizzleIdentityTx;
  userId: string;
  email: string;
  emailVersion: number;
  now?: () => Date;
  config: IdentityConfig;
  correlationId: string;
  actorType: 'CUSTOMER' | 'GUEST' | 'SYSTEM';
  reasonCode: string;
  auditWriter?: (event: SourceAuditEventInput) => Promise<void>;
}): Promise<IssueVerificationChallengeResult> {
  const { tx, userId, config, correlationId, actorType, reasonCode, auditWriter } = input;
  const lockKey = `${userId}:${EMAIL_VERIFICATION_PURPOSE}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
  const now = input.now?.() ?? new Date(
    (await tx.execute<{ now: Date }>(sql`SELECT clock_timestamp() AS "now"`)).rows[0]!.now
  );

  const superseded = await tx
    .update(schema.emailVerificationChallenges)
    .set({ status: 'SUPERSEDED', supersededAt: now })
    .where(
      and(
        eq(schema.emailVerificationChallenges.userId, userId),
        eq(schema.emailVerificationChallenges.purpose, EMAIL_VERIFICATION_PURPOSE),
        eq(schema.emailVerificationChallenges.status, 'PENDING')
      )
    )
    .returning({ id: schema.emailVerificationChallenges.id });

  const writeAudit = async (event: SourceAuditEventInput): Promise<string> => {
    if (auditWriter) await auditWriter(event);
    const id = generateUUIDv7(event.occurredAt.getTime());
    await tx.insert(schema.auditOutboxEvents).values({
      id,
      correlationId: event.correlationId,
      actorType: event.actorType,
      actorIdHmac: event.actorIdentifierRaw
        ? hmacAuditIdentifier(config.otpHmacSecret, event.actorType, event.actorIdentifierRaw)
        : null,
      action: event.action,
      targetUserId: event.targetUserId,
      outcome: event.outcome,
      reasonCode: event.reasonCode,
      originalOccurredAt: event.occurredAt,
      retentionExpiresAt: new Date(event.occurredAt.getTime() + AUDIT_RETENTION_MS),
      deliveryStatus: 'PENDING',
      forwardAttempts: 0,
    });
    return id;
  };

  const auditIds: string[] = [];
  if (superseded.length > 0) {
    auditIds.push(
      await writeAudit({
        correlationId,
        actorType,
        actorIdentifierRaw: userId,
        action: 'OTP_SUPERSEDED',
        targetUserId: userId,
        outcome: 'SUCCEEDED',
        reasonCode,
        occurredAt: now,
      })
    );
  }

  const artifacts = buildIssuedChallengeArtifacts({ ...input, now });

  await tx.insert(schema.emailVerificationChallenges).values({
    id: artifacts.challengeId,
    userId,
    purpose: EMAIL_VERIFICATION_PURPOSE,
    emailSnapshot: artifacts.normalizedEmail,
    emailVersion: input.emailVersion,
    otpHmac: artifacts.otpHmac,
    status: 'PENDING',
    failedAttempts: 0,
    maxAttempts: EMAIL_VERIFICATION_MAX_ATTEMPTS,
    issuedAt: artifacts.issuedAt,
    expiresAt: artifacts.expiresAt,
  });

  await tx.insert(schema.claimCheckPayloads).values({
    claimId: artifacts.claimId,
    challengeId: artifacts.challengeId,
    userId,
    purpose: EMAIL_VERIFICATION_PURPOSE,
    encryptedPayload: artifacts.encryptedPayload,
    consumeCount: 0,
    expiresAt: artifacts.expiresAt,
    createdAt: artifacts.issuedAt,
  });

  await tx.insert(schema.outboxEvents).values({
    id: artifacts.eventId,
    aggregateType: 'notification',
    aggregateId: artifacts.claimId,
    eventType: 'EMAIL_VERIFICATION_REQUESTED',
    payload: artifacts.outboxPayload,
    status: 'PENDING',
    retryCount: 0,
    createdAt: artifacts.issuedAt,
  });

  auditIds.push(
    await writeAudit({
      correlationId,
      actorType,
      actorIdentifierRaw: userId,
      action: 'OTP_ISSUED',
      targetUserId: userId,
      outcome: 'SUCCEEDED',
      reasonCode,
      occurredAt: artifacts.issuedAt,
    })
  );

  return {
    challengeId: artifacts.challengeId,
    claimId: artifacts.claimId,
    eventId: artifacts.eventId,
    issuedAt: artifacts.issuedAt,
    expiresAt: artifacts.expiresAt,
    supersededChallengeIds: superseded.map((r) => r.id),
    auditIds,
  };
}

export async function defaultWriteSourceAuditEvent(
  tx: pg.PoolClient,
  event: SourceAuditEventInput,
  config: IdentityConfig
): Promise<string> {
  const id = generateUUIDv7(event.occurredAt.getTime());
  const retentionExpiresAt = new Date(event.occurredAt.getTime() + AUDIT_RETENTION_MS);
  const actorIdHmac = event.actorIdentifierRaw
    ? hmacAuditIdentifier(config.otpHmacSecret, event.actorType, event.actorIdentifierRaw)
    : null;

  await tx.query(
    `INSERT INTO "audit_outbox_events" (
       "id",
       "correlation_id",
       "actor_type",
       "actor_id_hmac",
       "action",
       "target_user_id",
       "outcome",
       "reason_code",
       "original_occurred_at",
       "retention_expires_at",
       "delivery_status",
       "forward_attempts"
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PENDING', 0)`,
    [
      id,
      event.correlationId,
      event.actorType,
      actorIdHmac,
      event.action,
      event.targetUserId,
      event.outcome,
      event.reasonCode,
      event.occurredAt,
      retentionExpiresAt,
    ]
  );

  return id;
}

async function writeAuditWithHook(
  tx: pg.PoolClient,
  event: SourceAuditEventInput,
  config: IdentityConfig,
  customWriter?: MandatoryAuditWriter
): Promise<string> {
  if (customWriter) {
    await customWriter(tx, event, config);
  }
  return defaultWriteSourceAuditEvent(tx, event, config);
}

/**
 * Atomically supersedes prior PENDING A-02 challenges under canonical lock hierarchy,
 * creates a new 6-digit HMAC OTP challenge + encrypted Claim Check payload + PII-free notification outbox + source audit.
 * Caller MUST hold `users FOR UPDATE` and `pg_advisory_xact_lock` prior to calling.
 */
export async function issueEmailVerificationChallengeTx(input: {
  tx: pg.PoolClient;
  userId: string;
  email: string;
  emailVersion: number;
  now: Date;
  config: IdentityConfig;
  correlationId: string;
  actorType: 'CUSTOMER' | 'GUEST' | 'SYSTEM';
  reasonCode: string;
  mandatoryAuditWriter?: MandatoryAuditWriter;
}): Promise<IssueVerificationChallengeResult> {
  const { tx, userId, emailVersion, now, config, correlationId, actorType, reasonCode } = input;

  const superseded = await tx.query<{ id: string }>(
    `UPDATE "email_verification_challenges"
        SET "status" = 'SUPERSEDED',
            "superseded_at" = $2
      WHERE "user_id" = $1
        AND "purpose" = $3
        AND "status" = 'PENDING'
      RETURNING "id"`,
    [userId, now, EMAIL_VERIFICATION_PURPOSE]
  );

  const auditIds: string[] = [];
  if (superseded.rows.length > 0) {
    auditIds.push(
      await writeAuditWithHook(
        tx,
        {
          correlationId,
          actorType,
          actorIdentifierRaw: userId,
          action: 'OTP_SUPERSEDED',
          targetUserId: userId,
          outcome: 'SUCCEEDED',
          reasonCode,
          occurredAt: now,
        },
        config,
        input.mandatoryAuditWriter
      )
    );
  }

  const artifacts = buildIssuedChallengeArtifacts(input);

  await tx.query(
    `INSERT INTO "email_verification_challenges" (
       "id",
       "user_id",
       "purpose",
       "email_snapshot",
       "email_version",
       "otp_hmac",
       "status",
       "failed_attempts",
       "max_attempts",
       "issued_at",
       "expires_at"
     ) VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', 0, $7, $8, $9)`,
    [
      artifacts.challengeId,
      userId,
      EMAIL_VERIFICATION_PURPOSE,
      artifacts.normalizedEmail,
      emailVersion,
      artifacts.otpHmac,
      EMAIL_VERIFICATION_MAX_ATTEMPTS,
      artifacts.issuedAt,
      artifacts.expiresAt,
    ]
  );

  await tx.query(
    `INSERT INTO "claim_check_payloads" (
       "claim_id",
       "challenge_id",
       "user_id",
       "purpose",
       "encrypted_payload",
       "consume_count",
       "expires_at",
       "created_at"
     ) VALUES ($1, $2, $3, $4, $5, 0, $6, $7)`,
    [
      artifacts.claimId,
      artifacts.challengeId,
      userId,
      EMAIL_VERIFICATION_PURPOSE,
      artifacts.encryptedPayload,
      artifacts.expiresAt,
      artifacts.issuedAt,
    ]
  );

  await tx.query(
    `INSERT INTO "outbox_events" (
       "id",
       "aggregate_type",
       "aggregate_id",
       "event_type",
       "payload",
       "status",
       "retry_count",
       "created_at"
     ) VALUES ($1, 'notification', $2, 'EMAIL_VERIFICATION_REQUESTED', $3::jsonb, 'PENDING', 0, $4)`,
    [
      artifacts.eventId,
      artifacts.claimId,
      JSON.stringify(artifacts.outboxPayload),
      artifacts.issuedAt,
    ]
  );

  auditIds.push(
    await writeAuditWithHook(
      tx,
      {
        correlationId,
        actorType,
        actorIdentifierRaw: userId,
        action: 'OTP_ISSUED',
        targetUserId: userId,
        outcome: 'SUCCEEDED',
        reasonCode,
        occurredAt: artifacts.issuedAt,
      },
      config,
      input.mandatoryAuditWriter
    )
  );

  return {
    challengeId: artifacts.challengeId,
    claimId: artifacts.claimId,
    eventId: artifacts.eventId,
    issuedAt: artifacts.issuedAt,
    expiresAt: artifacts.expiresAt,
    supersededChallengeIds: superseded.rows.map((r) => r.id),
    auditIds,
  };
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, private',
  });
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResponse(
  status: number,
  code: VerificationErrorCode,
  message: string,
  retryAfterSeconds?: number
): Response {
  const extraHeaders = retryAfterSeconds
    ? { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterSeconds))) }
    : undefined;
  return jsonResponse(
    {
      success: false,
      error: {
        code,
        message,
        ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
      },
    },
    status,
    extraHeaders
  );
}

function resolveCorrelationId(request: Request, trustedInternalCaller: boolean): string {
  if (trustedInternalCaller) {
    const headerVal = request.headers.get('x-correlation-id')?.trim();
    if (headerVal && SAFE_CORRELATION_ID_REGEX.test(headerVal)) {
      return headerVal;
    }
  }
  return generateUUIDv7();
}

export async function forwardPendingAuditEvents(
  pool: pg.Pool,
  forwarder: AuditCollectorForwarder | undefined,
  eventIds: string[]
): Promise<void> {
  if (!forwarder || eventIds.length === 0) return;
  try {
    await forwarder(eventIds);
    await pool.query(
      `UPDATE "audit_outbox_events"
          SET "delivery_status" = 'FORWARDED',
              "forward_attempts" = "forward_attempts" + 1,
              "forwarded_at" = clock_timestamp(),
              "last_forward_error" = NULL
        WHERE "id" = ANY($1::uuid[])
          AND "retention_expires_at" > clock_timestamp()`,
      [eventIds]
    );
  } catch {
    await pool
      .query(
        `UPDATE "audit_outbox_events"
            SET "delivery_status" = 'FAILED',
                "forward_attempts" = "forward_attempts" + 1,
                "last_forward_error" = 'COLLECTOR_UNAVAILABLE'
          WHERE "id" = ANY($1::uuid[])`,
        [eventIds]
      )
      .catch(() => undefined);
  }
}

export interface CreateEmailVerificationHandlersOptions {
  config: IdentityConfig;
  pool: pg.Pool;
  rateLimiter: VerificationLimiter;
  now?: () => Date;
  mandatoryAuditWriter?: MandatoryAuditWriter;
  auditForwarder?: AuditCollectorForwarder;
  minPublicLatencyMs?: number;
}

export function createPublicVerificationIssuer({
  config, now, mandatoryAuditWriter,
}: Pick<CreateEmailVerificationHandlersOptions, 'config' | 'now' | 'mandatoryAuditWriter'>): PublicVerificationIssuer {
  return async (tx, receipt) => {
    const { rows: [user] } = await tx.query<{
      id: string;
      status: string;
      email_verified: boolean;
      email_version: number;
    }>(
      `SELECT "id", "status", "email_verified", "email_version"
         FROM "users"
        WHERE "email" = $1 AND "created_at" <= $2
        FOR UPDATE`,
      [receipt.email, receipt.receivedAt]
    );
    if (!user || user.status !== 'ACTIVE' || user.email_verified) return;

    // Issuance still serializes with registration, session resend, verify and Claim Check.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${user.id}:${EMAIL_VERIFICATION_PURPOSE}`]);
    const { rows: [latest] } = await tx.query<{ issued_at: Date }>(
      `SELECT "issued_at" FROM "email_verification_challenges"
        WHERE "user_id" = $1 AND "purpose" = $2
        ORDER BY "issued_at" DESC LIMIT 1`,
      [user.id, EMAIL_VERIFICATION_PURPOSE]
    );
    // A queued request made during cooldown stays ineligible after the cooldown elapses.
    // This also excludes a request queued before a newer registration or resend issued a code.
    if (latest && receipt.receivedAt.getTime() - latest.issued_at.getTime() <
        EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS * 1000) return;

    const issuedAt = await resolveDbNow(tx, now);
    if (issuedAt >= receipt.expiresAt) return;
    await issueEmailVerificationChallengeTx({
      tx,
      userId: user.id,
      email: receipt.email,
      emailVersion: user.email_version,
      now: issuedAt,
      config,
      correlationId: receipt.id,
      actorType: 'GUEST',
      reasonCode: 'PUBLIC_RESEND_REQUEST',
      mandatoryAuditWriter,
    });
  };
}

async function applyMinTimingFloor(startedAt: number, minMs: number): Promise<void> {
  if (minMs <= 0) return;
  const elapsed = performance.now() - startedAt;
  const remaining = minMs - elapsed;
  if (remaining > 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
}

export function createEmailVerificationHandlers(options: CreateEmailVerificationHandlersOptions): {
  emailVerificationRequest: IdentityRouteHandler;
  emailVerificationSendAuth: IdentityRouteHandler;
  emailVerificationVerify: IdentityRouteHandler;
  internalClaimCheckConsume: IdentityRouteHandler;
} {
  const {
    config,
    pool,
    rateLimiter,
    now,
    mandatoryAuditWriter,
    auditForwarder,
    minPublicLatencyMs = 0,
  } = options;
  const minPublicVerifyLatencyMs = options.minPublicLatencyMs ?? PUBLIC_OTP_MIN_RESPONSE_MS;

  /**
   * Public unauthenticated request/resend OTP (`FR-004`, `#4`, `#15`).
   * Maintains strict anti-enumeration parity across all 6 account states, even on qualified write failure.
   */
  const emailVerificationRequest: IdentityRouteHandler = async (
    ctx: IdentityRouteContext
  ): Promise<Response> => {
    const startedAt = performance.now();
    if (!hasValidInternalBffCredential(ctx.request, config)) {
      ctx.logStep('ev_request_auth', performance.now() - startedAt, 'FORBIDDEN', 'rejected');
      return errorResponse(403, 'AUTH_REQUIRED', 'Forbidden internal route.');
    }

    let rawBody: unknown;
    try {
      rawBody = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      ctx.logStep('ev_request_parse', performance.now() - startedAt, 'INVALID_INPUT', 'rejected');
      return errorResponse(400, 'INVALID_INPUT', 'Định dạng yêu cầu không hợp lệ.');
    }

    const parsed = PublicVerificationRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      ctx.logStep('ev_request_validate', performance.now() - startedAt, 'INVALID_INPUT', 'rejected');
      return errorResponse(
        400,
        'INVALID_INPUT',
        parsed.error.issues[0]?.message ?? 'Vui lòng nhập địa chỉ email hợp lệ.'
      );
    }

    const { email } = parsed.data;
    const quota = await rateLimiter.consumeRequestQuota(email, ctx.clientIp);
    if (!quota.enforced) {
      await applyMinTimingFloor(startedAt, minPublicLatencyMs);
      ctx.logStep('ev_request_limiter', performance.now() - startedAt, 'SERVICE_DEGRADED', 'error');
      return errorResponse(503, 'SERVICE_DEGRADED', UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
    }
    if (!quota.allowed) {
      await applyMinTimingFloor(startedAt, minPublicLatencyMs);
      ctx.logStep('ev_request_quota', performance.now() - startedAt, 'RATE_LIMITED', 'rejected');
      return errorResponse(
        429,
        'RATE_LIMITED',
        UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE,
        quota.retryAfterSeconds ?? 60
      );
    }

    try {
      await enqueuePublicVerificationRequest({ pool, encryptionKey: config.claimCheckEncryptionKey, now }, email);
    } catch {
      await applyMinTimingFloor(startedAt, minPublicLatencyMs);
      ctx.logStep('ev_request_receipt_unconfirmed', performance.now() - startedAt, 'SERVICE_DEGRADED', 'error');
      return errorResponse(503, 'SERVICE_DEGRADED', UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
    }

    await applyMinTimingFloor(startedAt, minPublicLatencyMs);
    ctx.logStep('ev_request_ok', performance.now() - startedAt, 'ACCEPTED', 'ok');

    const responseBody: PublicVerificationRequestResponse = {
      accepted: true,
      message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
      cooldownSeconds: EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS,
    };
    return jsonResponse(responseBody, 200);
  };

  /**
   * Authenticated self-service verification email request (`FR-008`, `3.1A`, `#15`, `#19`).
   */
  const emailVerificationSendAuth: IdentityRouteHandler = async (
    ctx: IdentityRouteContext
  ): Promise<Response> => {
    const startedAt = performance.now();
    if (!hasValidInternalBffCredential(ctx.request, config)) {
      ctx.logStep('ev_auth_send_key', performance.now() - startedAt, 'FORBIDDEN', 'rejected');
      return errorResponse(403, 'AUTH_REQUIRED', 'Forbidden internal route.');
    }

    let rawBody: unknown;
    try {
      const body = ctx.bodyBuffer.toString('utf8').trim();
      rawBody = body ? JSON.parse(body) : {};
    } catch {
      ctx.logStep('ev_auth_send_parse', performance.now() - startedAt, 'INVALID_INPUT', 'rejected');
      return errorResponse(400, 'INVALID_INPUT', 'Định dạng yêu cầu gửi mã xác minh không hợp lệ.');
    }
    const parsed = AuthenticatedSendVerificationRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      ctx.logStep('ev_auth_send_validate', performance.now() - startedAt, 'INVALID_INPUT', 'rejected');
      return errorResponse(400, 'INVALID_INPUT', 'Định dạng yêu cầu gửi mã xác minh không hợp lệ.');
    }

    const useSecureCookies = new URL(config.baseUrl).protocol === 'https:';
    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );
    if (!token) {
      ctx.logStep('ev_auth_send_session', performance.now() - startedAt, 'AUTH_REQUIRED', 'rejected');
      return errorResponse(401, 'AUTH_REQUIRED', 'Vui lòng đăng nhập để thực hiện thao tác này.');
    }

    let sessionRecord: Awaited<ReturnType<typeof readAuthoritativeSessionByToken>>;
    try {
      sessionRecord = await readAuthoritativeSessionByToken(pool, token, now ? now() : new Date());
    } catch {
      ctx.logStep('ev_auth_send_session_error', performance.now() - startedAt, 'SERVICE_DEGRADED', 'error');
      return errorResponse(503, 'SERVICE_DEGRADED', UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
    }
    if (!sessionRecord) {
      ctx.logStep('ev_auth_send_session', performance.now() - startedAt, 'AUTH_REQUIRED', 'rejected');
      return errorResponse(401, 'AUTH_REQUIRED', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.');
    }

    const normalizedEmail = normalizeVerificationEmailInput(sessionRecord.snapshot.user.email);
    if (parsed.data.email && parsed.data.email !== normalizedEmail) {
      ctx.logStep('ev_auth_send_mismatch', performance.now() - startedAt, 'USER_MISMATCH', 'rejected');
      return errorResponse(403, 'USER_MISMATCH', VERIFICATION_USER_MISMATCH_MESSAGE);
    }
    const quota = await rateLimiter.consumeRequestQuota(normalizedEmail, ctx.clientIp);
    if (!quota.enforced) {
      ctx.logStep('ev_auth_send_limiter', performance.now() - startedAt, 'SERVICE_DEGRADED', 'error');
      return errorResponse(503, 'SERVICE_DEGRADED', UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
    }
    if (!quota.allowed) {
      ctx.logStep('ev_auth_send_quota', performance.now() - startedAt, 'RATE_LIMITED', 'rejected');
      return errorResponse(
        429,
        'RATE_LIMITED',
        UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE,
        quota.retryAfterSeconds ?? 60
      );
    }

    const correlationId = resolveCorrelationId(ctx.request, true);
    let client: pg.PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const userResult = await client.query<{
        id: string;
        email: string;
        status: string;
        email_verified: boolean;
        email_version: number;
      }>(
        `SELECT "id", "email", "status", "email_verified", "email_version"
           FROM "users"
          WHERE "id" = $1
          LIMIT 1
          FOR UPDATE`,
        [sessionRecord.snapshot.user.id]
      );
      const user = userResult.rows[0];
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `${user?.id ?? ZERO_UUID}:${EMAIL_VERIFICATION_PURPOSE}`,
      ]);
      const currentNow = await resolveDbNow(client, now);

      if (!user || user.status !== 'ACTIVE') {
        await client.query('ROLLBACK');
        ctx.logStep('ev_auth_send_status', performance.now() - startedAt, 'EMAIL_VERIFICATION_REJECTED', 'rejected');
        return errorResponse(400, 'EMAIL_VERIFICATION_REJECTED', UNIFIED_VERIFICATION_REJECTED_MESSAGE);
      }
      const lockedEmail = normalizeVerificationEmailInput(user.email);
      if (lockedEmail !== normalizedEmail) {
        await client.query('ROLLBACK');
        ctx.logStep('ev_auth_send_email_changed', performance.now() - startedAt, 'EMAIL_VERSION_MISMATCH', 'rejected');
        return errorResponse(400, 'EMAIL_VERIFICATION_REJECTED', UNIFIED_VERIFICATION_REJECTED_MESSAGE);
      }
      if (user.email_verified) {
        await client.query('COMMIT');
        ctx.logStep('ev_auth_send_already', performance.now() - startedAt, 'ALREADY_VERIFIED', 'ok');
        const body: AuthenticatedSendVerificationResponse = {
          sent: false,
          alreadyVerified: true,
          message: AUTHENTICATED_VERIFICATION_ALREADY_VERIFIED_MESSAGE,
          cooldownSeconds: 0,
        };
        return jsonResponse(body, 200);
      }

      // Check authoritative cooldown from latest issuance under lock (including A-01 registration `#15`).
      const latestChallengeRes = await client.query<{ issued_at: Date }>(
        `SELECT "issued_at"
           FROM "email_verification_challenges"
          WHERE "user_id" = $1
            AND "purpose" = $2
          ORDER BY "issued_at" DESC
          LIMIT 1`,
        [user.id, EMAIL_VERIFICATION_PURPOSE]
      );
      const latestIssuedAt = latestChallengeRes.rows[0]?.issued_at
        ? new Date(latestChallengeRes.rows[0].issued_at)
        : null;
      const elapsedMs = latestIssuedAt ? currentNow.getTime() - latestIssuedAt.getTime() : Infinity;
      const cooldownWindowMs = EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS * 1000;

      if (latestIssuedAt && elapsedMs < cooldownWindowMs) {
        const remainingSeconds = Math.max(1, Math.ceil((cooldownWindowMs - elapsedMs) / 1000));
        await client.query('COMMIT');
        if (rateLimiter.setResendCooldownFromIssuedAt) {
          await rateLimiter.setResendCooldownFromIssuedAt(lockedEmail, latestIssuedAt, currentNow);
        }
        ctx.logStep('ev_auth_send_cooldown', performance.now() - startedAt, 'COOLDOWN_ACTIVE', 'ok');
        const body: AuthenticatedSendVerificationResponse = {
          sent: false,
          alreadyVerified: false,
          message: `Bạn vừa yêu cầu mã xác minh. Vui lòng đợi ${remainingSeconds} giây trước khi yêu cầu mã mới.`,
          cooldownSeconds: remainingSeconds,
        };
        return jsonResponse(body, 200);
      }

      const issued = await issueEmailVerificationChallengeTx({
        tx: client,
        userId: user.id,
        email: lockedEmail,
        emailVersion: user.email_version,
        now: currentNow,
        config,
        correlationId,
        actorType: 'CUSTOMER',
        reasonCode: 'AUTHENTICATED_SEND_REQUEST',
        mandatoryAuditWriter,
      });
      await client.query('COMMIT');
      if (rateLimiter.setResendCooldownFromIssuedAt) {
        await rateLimiter.setResendCooldownFromIssuedAt(lockedEmail, issued.issuedAt, currentNow);
      } else {
        await rateLimiter.acquireResendCooldown(lockedEmail);
      }
      await forwardPendingAuditEvents(pool, auditForwarder, issued.auditIds);

      ctx.logStep('ev_auth_send_ok', performance.now() - startedAt, 'ACCEPTED', 'ok');
      const body: AuthenticatedSendVerificationResponse = {
        sent: true,
        alreadyVerified: false,
        message: AUTHENTICATED_VERIFICATION_SENT_MESSAGE,
        cooldownSeconds: EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS,
      };
      return jsonResponse(body, 200);
    } catch {
      if (client) await client.query('ROLLBACK').catch(() => undefined);
      ctx.logStep('ev_auth_send_error', performance.now() - startedAt, 'SERVICE_DEGRADED', 'error');
      return errorResponse(503, 'SERVICE_DEGRADED', UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
    } finally {
      client?.release();
    }
  };

  /**
   * Dual-mode OTP verification (`FR-003`..`FR-007`, `#4`, `#15`).
   */
  const emailVerificationVerify: IdentityRouteHandler = async (
    ctx: IdentityRouteContext
  ): Promise<Response> => {
    const startedAt = performance.now();
    if (!hasValidInternalBffCredential(ctx.request, config)) {
      ctx.logStep('ev_verify_key', performance.now() - startedAt, 'FORBIDDEN', 'rejected');
      return errorResponse(403, 'AUTH_REQUIRED', 'Forbidden internal route.');
    }

    let rawBody: unknown;
    try {
      rawBody = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      ctx.logStep('ev_verify_parse', performance.now() - startedAt, 'INVALID_INPUT', 'rejected');
      return errorResponse(400, 'INVALID_INPUT', 'Định dạng yêu cầu không hợp lệ.');
    }

    const parsed = VerifyEmailOtpRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      ctx.logStep('ev_verify_validate', performance.now() - startedAt, 'INVALID_INPUT', 'rejected');
      return errorResponse(
        400,
        'INVALID_INPUT',
        parsed.error.issues[0]?.message ?? 'Vui lòng nhập đầy đủ email và mã OTP 6 chữ số.'
      );
    }

    const useSecureCookies = new URL(config.baseUrl).protocol === 'https:';
    const sessionToken = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );

    let sessionMode: 'unauthenticated' | 'authenticated' = 'unauthenticated';
    let sessionUserId: string | undefined;
    let targetEmail: string | undefined = parsed.data.email;

    if (sessionToken) {
      let authSession: Awaited<ReturnType<typeof readAuthoritativeSessionByToken>>;
      try {
        authSession = await readAuthoritativeSessionByToken(
          pool,
          sessionToken,
          now ? now() : new Date()
        );
      } catch {
        ctx.logStep('ev_verify_session_err', performance.now() - startedAt, 'SERVICE_DEGRADED', 'error');
        return errorResponse(503, 'SERVICE_DEGRADED', UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
      }

      if (authSession) {
        sessionMode = 'authenticated';
        sessionUserId = authSession.snapshot.user.id;
        const sessionEmail = authSession.snapshot.user.email.trim().toLowerCase();
        if (targetEmail && targetEmail !== sessionEmail) {
          ctx.logStep('ev_verify_mismatch', performance.now() - startedAt, 'USER_MISMATCH', 'rejected');
          return errorResponse(403, 'USER_MISMATCH', VERIFICATION_USER_MISMATCH_MESSAGE);
        }
        targetEmail = sessionEmail;
      }
    }

    if (parsed.data.sessionMode === 'authenticated' && !sessionUserId) {
      ctx.logStep('ev_verify_session_required', performance.now() - startedAt, 'AUTH_REQUIRED', 'rejected');
      return errorResponse(401, 'AUTH_REQUIRED', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.');
    }

    if (!targetEmail) {
      ctx.logStep('ev_verify_missing_email', performance.now() - startedAt, 'INVALID_INPUT', 'rejected');
      return errorResponse(400, 'INVALID_INPUT', 'Vui lòng nhập địa chỉ email cần xác minh.');
    }

    const quota = await rateLimiter.consumeVerifyQuota(targetEmail, ctx.clientIp);
    if (!quota.enforced) {
      if (sessionMode === 'unauthenticated') await applyMinTimingFloor(startedAt, minPublicVerifyLatencyMs);
      ctx.logStep('ev_verify_limiter', performance.now() - startedAt, 'SERVICE_DEGRADED', 'error');
      return errorResponse(503, 'SERVICE_DEGRADED', UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
    }
    if (!quota.allowed) {
      if (sessionMode === 'unauthenticated') await applyMinTimingFloor(startedAt, minPublicVerifyLatencyMs);
      ctx.logStep('ev_verify_quota', performance.now() - startedAt, 'RATE_LIMITED', 'rejected');
      return errorResponse(
        429,
        'RATE_LIMITED',
        UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE,
        quota.retryAfterSeconds ?? 60
      );
    }

    const correlationId = resolveCorrelationId(ctx.request, true);
    const auditIdsToForward: string[] = [];

    let client: pg.PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      // Canonical lock hierarchy step 1: lock user row
      const userResult = await client.query<{
        id: string;
        status: string;
        email_verified: boolean;
        email_version: number;
      }>(
        `SELECT "id", "status", "email_verified", "email_version"
           FROM "users"
          WHERE "email" = $1
          LIMIT 1
          FOR UPDATE`,
        [targetEmail]
      );
      const user = userResult.rows[0];

      // Preserve lock ordering for real users without serializing requests for absent users.
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1::text)) WHERE $1::text IS NOT NULL',
        [user ? `${user.id}:${EMAIL_VERIFICATION_PURPOSE}` : null]
      );

      // Canonical lock hierarchy step 3: query/lock PENDING challenge (balanced read even if !user)
      const challengeResult = await client.query<{
        id: string;
        email_version: number;
        otp_hmac: string;
        failed_attempts: number;
        max_attempts: number;
        expires_at: Date;
      }>(
        `SELECT "id", "email_version", "otp_hmac", "failed_attempts", "max_attempts", "expires_at"
           FROM "email_verification_challenges"
          WHERE "user_id" = $1
            AND "purpose" = $2
            AND "status" = 'PENDING'
          ORDER BY "issued_at" DESC
          LIMIT 1
          FOR UPDATE`,
        [user?.id ?? null, EMAIL_VERIFICATION_PURPOSE]
      );

      // Post-lock current timestamp (`#15`)
      const currentNow = await resolveDbNow(client, now);

      const rejectSafely = async (
        reasonCode: string,
        action: 'OTP_VERIFY_FAILED' | 'OTP_REVOKED_MAX_ATTEMPTS' = 'OTP_VERIFY_FAILED',
        targetUserId: string | null = user?.id ?? null
      ): Promise<Response> => {
        await client!.query('SAVEPOINT audit_reject_sp');
        try {
          const auditId = await writeAuditWithHook(
            client!,
            {
              correlationId,
              actorType: sessionMode === 'authenticated' ? 'CUSTOMER' : 'GUEST',
              actorIdentifierRaw: sessionUserId ?? targetEmail,
              action,
              targetUserId,
              outcome: 'REJECTED',
              reasonCode,
              occurredAt: currentNow,
            },
            config,
            mandatoryAuditWriter
          );
          // Resolve deferred audit constraints before releasing the savepoint.
          await client!.query('SET CONSTRAINTS ALL IMMEDIATE');
          await client!.query('RELEASE SAVEPOINT audit_reject_sp');
          auditIdsToForward.push(auditId);
        } catch {
          await client!.query('ROLLBACK TO SAVEPOINT audit_reject_sp');
          ctx.logStep('ev_verify_audit_gap', performance.now() - startedAt, reasonCode, 'error');
        }

        const commit = await client!.query('COMMIT');
        if (commit.command !== 'COMMIT') throw new Error('Verification rejection transaction did not commit');
        // Forwarding can use the same pool. Return this connection before it borrows another.
        client!.release();
        client = undefined;
        await forwardPendingAuditEvents(pool, auditForwarder, auditIdsToForward);
        ctx.logStep('ev_verify_reject', performance.now() - startedAt, 'EMAIL_VERIFICATION_REJECTED', 'rejected');
        return errorResponse(400, 'EMAIL_VERIFICATION_REJECTED', UNIFIED_VERIFICATION_REJECTED_MESSAGE);
      };

      if (!user) {
        runDummyOtpHmacCheck(config.otpHmacSecret, parsed.data.otp);
        return await rejectSafely('ACCOUNT_NOT_FOUND');
      }

      if (sessionMode === 'authenticated' && sessionUserId && user.id !== sessionUserId) {
        await client.query('ROLLBACK');
        return errorResponse(403, 'USER_MISMATCH', VERIFICATION_USER_MISMATCH_MESSAGE);
      }

      if (user.status !== 'ACTIVE' || user.email_verified) {
        runDummyOtpHmacCheck(config.otpHmacSecret, parsed.data.otp);
        return await rejectSafely(user.email_verified ? 'ALREADY_VERIFIED' : `USER_${user.status}`);
      }

      const challenge = challengeResult.rows[0];
      if (!challenge) {
        runDummyOtpHmacCheck(config.otpHmacSecret, parsed.data.otp);
        return await rejectSafely('NO_PENDING_CHALLENGE');
      }

      if (challenge.email_version !== user.email_version) {
        runDummyOtpHmacCheck(config.otpHmacSecret, parsed.data.otp);
        return await rejectSafely('EMAIL_VERSION_MISMATCH');
      }

      const expiresAtMs = new Date(challenge.expires_at).getTime();
      if (expiresAtMs <= currentNow.getTime()) {
        runDummyOtpHmacCheck(config.otpHmacSecret, parsed.data.otp);
        return await rejectSafely('OTP_EXPIRED');
      }

      const otpMatches = verifyOtpHmacConstantTime({
        secret: config.otpHmacSecret,
        challengeId: challenge.id,
        purpose: EMAIL_VERIFICATION_PURPOSE,
        userId: user.id,
        emailVersion: challenge.email_version,
        candidateOtp: parsed.data.otp,
        expectedHmacHex: challenge.otp_hmac,
      });

      if (!otpMatches) {
        const nextAttempts = challenge.failed_attempts + 1;
        const reachedMax = nextAttempts >= challenge.max_attempts;
        const nextStatus = reachedMax ? 'REVOKED' : 'PENDING';
        const revokedAt = reachedMax ? currentNow : null;
        await client.query(
          `UPDATE "email_verification_challenges"
              SET "failed_attempts" = $2,
                  "status" = $3,
                  "revoked_at" = $4
            WHERE "id" = $1`,
          [challenge.id, nextAttempts, nextStatus, revokedAt]
        );
        return await rejectSafely(
          reachedMax ? 'MAX_ATTEMPTS_REVOKED' : 'OTP_MISMATCH',
          reachedMax ? 'OTP_REVOKED_MAX_ATTEMPTS' : 'OTP_VERIFY_FAILED'
        );
      }

      await client.query(
        `UPDATE "email_verification_challenges"
            SET "status" = 'CONSUMED',
                "consumed_at" = $2
          WHERE "id" = $1`,
        [challenge.id, currentNow]
      );

      await client.query(
        `UPDATE "users"
            SET "email_verified" = true,
                "email_verified_at" = $2,
                "updated_at" = $2
          WHERE "id" = $1`,
        [user.id, currentNow]
      );

      // Option A (NFR-SEC-02): mandatory source audit failure rolls back verified transition.
      auditIdsToForward.push(
        await writeAuditWithHook(
          client,
          {
            correlationId,
            actorType: sessionMode === 'authenticated' ? 'CUSTOMER' : 'GUEST',
            actorIdentifierRaw: user.id,
            action: 'OTP_VERIFY_SUCCEEDED',
            targetUserId: user.id,
            outcome: 'SUCCEEDED',
            reasonCode: 'OTP_VALID',
            occurredAt: currentNow,
          },
          config,
          mandatoryAuditWriter
        ),
        await writeAuditWithHook(
          client,
          {
            correlationId,
            actorType: sessionMode === 'authenticated' ? 'CUSTOMER' : 'GUEST',
            actorIdentifierRaw: user.id,
            action: 'EMAIL_VERIFIED',
            targetUserId: user.id,
            outcome: 'SUCCEEDED',
            reasonCode: sessionMode === 'authenticated' ? 'VERIFIED_IN_SESSION' : 'VERIFIED_GUEST',
            occurredAt: currentNow,
          },
          config,
          mandatoryAuditWriter
        )
      );

      await client.query('COMMIT');
    } catch {
      if (client) await client.query('ROLLBACK').catch(() => undefined);
      ctx.logStep('ev_verify_persist_err', performance.now() - startedAt, 'SERVICE_DEGRADED', 'error');
      return errorResponse(503, 'SERVICE_DEGRADED', UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
    } finally {
      client?.release();
      if (sessionMode === 'unauthenticated') await applyMinTimingFloor(startedAt, minPublicVerifyLatencyMs);
    }

    await forwardPendingAuditEvents(pool, auditForwarder, auditIdsToForward);
    ctx.logStep('ev_verify_ok', performance.now() - startedAt, 'EMAIL_VERIFIED', 'ok');

    if (sessionMode === 'authenticated' && sessionUserId) {
      const responseBody: VerifyEmailOtpSuccessResponse = {
        verified: true,
        sessionMode: 'authenticated',
        nextAction: 'continue',
        message: VERIFICATION_AUTHENTICATED_SUCCESS_MESSAGE,
        user: {
          id: sessionUserId,
          emailVerified: true,
        },
      };
      return jsonResponse(responseBody, 200);
    }

    const responseBody: VerifyEmailOtpSuccessResponse = {
      verified: true,
      sessionMode: 'unauthenticated',
      nextAction: 'login',
      message: VERIFICATION_UNAUTHENTICATED_SUCCESS_MESSAGE,
    };
    return jsonResponse(responseBody, 200);
  };

  /**
   * Internal Claim Check resolution endpoint strictly isolated to Notification Service (`#3`, `#15`).
   * Rejects BFF keys (`INTERNAL_SERVICE_KEY`), verifies dedicated `CLAIM_CHECK_SERVICE_KEY` + `X-Service-Id`,
   * and acquires locks in canonical order (`users -> advisory -> challenge -> claim`) before reading `clock_timestamp()`.
   */
  const internalClaimCheckConsume: IdentityRouteHandler = async (
    ctx: IdentityRouteContext
  ): Promise<Response> => {
    const startedAt = performance.now();
    const serviceId = ctx.request.headers.get('x-service-id')?.trim() ?? '';
    if (!hasValidClaimCheckCredential(ctx.request, config) || !safeEqualStrings(serviceId, 'notification-service')) {
      ctx.logStep('claim_check_auth', performance.now() - startedAt, 'FORBIDDEN', 'rejected');
      return errorResponse(403, 'AUTH_REQUIRED', 'Forbidden internal Claim Check consumer.');
    }

    let rawBody: unknown;
    try {
      rawBody = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return errorResponse(400, 'INVALID_INPUT', 'Malformed Claim Check JSON body.');
    }

    const parsed = InternalClaimCheckConsumeRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return errorResponse(400, 'INVALID_INPUT', 'Invalid Claim Check request payload.');
    }

    let client: pg.PoolClient | undefined;
    try {
      client = await pool.connect();

      // Phase A: unlocked lookup of foreign keys so we lock tables strictly in canonical order
      const lookupRes = await client.query<{ user_id: string; challenge_id: string }>(
        `SELECT "user_id", "challenge_id"
           FROM "claim_check_payloads"
          WHERE "claim_id" = $1
          LIMIT 1`,
        [parsed.data.claimId]
      );
      const lookup = lookupRes.rows[0];
      if (!lookup) {
        ctx.logStep('claim_check_deny', performance.now() - startedAt, 'CLAIM_NOT_FOUND', 'rejected');
        const body: InternalClaimCheckConsumeResponse = {
          deliver: false,
          reasonCode: 'CLAIM_NOT_FOUND',
        };
        return jsonResponse(body, 404);
      }

      await client.query('BEGIN');

      // Canonical lock order: users -> advisory -> challenge -> claim
      const userRes = await client.query<{
        id: string;
        email: string;
        status: string;
        email_verified: boolean;
        email_version: number;
      }>(
        `SELECT "id", "email", "status", "email_verified", "email_version"
           FROM "users"
          WHERE "id" = $1
          LIMIT 1
          FOR UPDATE`,
        [lookup.user_id]
      );
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `${lookup.user_id}:${EMAIL_VERIFICATION_PURPOSE}`,
      ]);
      const challengeRes = await client.query<{
        status: string;
        expires_at: Date;
        email_version: number;
      }>(
        `SELECT "status", "expires_at", "email_version"
           FROM "email_verification_challenges"
          WHERE "id" = $1
          LIMIT 1
          FOR UPDATE`,
        [lookup.challenge_id]
      );
      const claimRes = await client.query<{
        claim_id: string;
        encrypted_payload: string;
        expires_at: Date;
      }>(
        `SELECT "claim_id", "encrypted_payload", "expires_at"
           FROM "claim_check_payloads"
          WHERE "claim_id" = $1
          LIMIT 1
          FOR UPDATE`,
        [parsed.data.claimId]
      );

      // Post-lock current timestamp (`#15`)
      const currentNow = await resolveDbNow(client, now);

      const userRow = userRes.rows[0];
      const challengeRow = challengeRes.rows[0];
      const claimRow = claimRes.rows[0];

      const deny = async (reasonCode: string, statusCode = 410): Promise<Response> => {
        await client!.query('ROLLBACK');
        ctx.logStep('claim_check_deny', performance.now() - startedAt, reasonCode, 'rejected');
        const body: InternalClaimCheckConsumeResponse = {
          deliver: false,
          reasonCode,
        };
        return jsonResponse(body, statusCode);
      };

      if (!claimRow || !challengeRow || !userRow) {
        return await deny('CLAIM_NOT_FOUND', 404);
      }
      if (userRow.status !== 'ACTIVE') {
        return await deny(`USER_${userRow.status}`);
      }
      if (userRow.email_verified) {
        return await deny('ALREADY_VERIFIED');
      }
      if (challengeRow.email_version !== userRow.email_version) {
        return await deny('EMAIL_VERSION_MISMATCH');
      }
      if (challengeRow.status !== 'PENDING') {
        return await deny(`CHALLENGE_${challengeRow.status}`);
      }
      if (
        new Date(challengeRow.expires_at).getTime() <= currentNow.getTime() ||
        new Date(claimRow.expires_at).getTime() <= currentNow.getTime()
      ) {
        return await deny('CHALLENGE_EXPIRED');
      }

      const decrypted = decryptClaimCheckPayload(
        config.claimCheckEncryptionKey,
        claimRow.encrypted_payload
      );
      if (
        decrypted.userId !== userRow.id ||
        decrypted.emailVersion !== userRow.email_version
      ) {
        return await deny('PAYLOAD_VERSION_MISMATCH');
      }
      const lockedEmail = normalizeVerificationEmailInput(userRow.email);
      if (normalizeVerificationEmailInput(decrypted.toEmail) !== lockedEmail) {
        return await deny('EMAIL_VERSION_MISMATCH');
      }

      await client.query(
        `UPDATE "claim_check_payloads"
            SET "consume_count" = "consume_count" + 1,
                "last_consumed_at" = $2
          WHERE "claim_id" = $1`,
        [claimRow.claim_id, currentNow]
      );
      await client.query('COMMIT');

      ctx.logStep('claim_check_ok', performance.now() - startedAt, 'CONSUMED', 'ok');
      const body: InternalClaimCheckConsumeResponse = {
        deliver: true,
        toEmail: lockedEmail,
        otp: decrypted.otp,
        expiresAt: decrypted.expiresAt,
      };
      return jsonResponse(body, 200);
    } catch {
      if (client) await client.query('ROLLBACK').catch(() => undefined);
      ctx.logStep('claim_check_err', performance.now() - startedAt, 'SERVICE_DEGRADED', 'error');
      return errorResponse(503, 'SERVICE_DEGRADED', UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
    } finally {
      client?.release();
    }
  };

  return {
    emailVerificationRequest,
    emailVerificationSendAuth,
    emailVerificationVerify,
    internalClaimCheckConsume,
  };
}
