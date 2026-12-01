import {
  AccountStatus,
  CustomerRegisterRequestSchema,
  CustomerRegistrationDomainError,
  CustomerRegistrationErrorCode,
  getPhoneLookupVariants,
  normalizeAndValidateCustomerRegisterData,
  OutboxEventStatus,
  RegistrationRoleCode,
  UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
  validateCustomerPasswordServer,
  type CustomerRegisteredEventPayload,
} from '@platform/contracts';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { loadRegistrationBlocklist } from '../blocklist.ts';
import type { IdentityConfig } from '../config.ts';
import * as schema from '../db/schema.ts';
import { hashForTimingEqualization, hashRawArgon2id } from '../password-hash.ts';
import type { RegisterRateLimiter } from '../register-limiter.ts';
import type { IdentityRouteContext, IdentityRouteHandler } from '../server.ts';
import { generateUUIDv7 } from '../utils/uuid.ts';
import type { VerificationLimiter } from '../verification-limiter.ts';
import {
  forwardPendingAuditEvents,
  issueEmailVerificationChallengeDrizzleTx,
  resolveDbNow,
  type AuditCollectorForwarder,
  type SourceAuditEventInput,
} from './email-verification.ts';

const PWD2_NFC_PREFIX = 'pwd2-nfc:';

export interface CreateRegisterCustomerHandlerOptions {
  config: IdentityConfig;
  pool: pg.Pool;
  now?: () => Date;
  rateLimiter?: RegisterRateLimiter;
  verificationLimiter?: VerificationLimiter;
  loadBlocklist?: () => Promise<ReadonlySet<string>>;
  withHashConcurrencySlot?: <T>(
    fn: () => Promise<T>
  ) => Promise<{ executed: true; result: T } | { executed: false }>;
  /**
   * Optional test hook invoked right before inserting into `outbox_events` inside the DB transaction
   * to verify atomic 4-table rollback semantics under failure injection.
   */
  beforeOutboxInsertHook?: (ctx: { userId: string }) => Promise<void> | void;
  auditForwarder?: AuditCollectorForwarder;
  mandatoryAuditWriter?: (event: SourceAuditEventInput) => Promise<void>;
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>
): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function isDuplicateRegistrationContact(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as {
    code?: unknown;
    constraint?: unknown;
    cause?: { code?: unknown; constraint?: unknown };
  };
  return [candidate, candidate.cause].some(
    (error) => error?.code === '23505' &&
      (error.constraint === 'users_email_unique' ||
        error.constraint === 'users_phone_number_uidx' ||
        error.constraint === 'users_phone_number_canonical_uidx')
  );
}

function extractFieldErrors(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const firstSegment = issue.path[0];
    if (typeof firstSegment === 'string' && !(firstSegment in fieldErrors)) {
      fieldErrors[firstSegment] = issue.message;
    }
  }
  return fieldErrors;
}

export function createRegisterCustomerHandler(
  options: CreateRegisterCustomerHandlerOptions
): IdentityRouteHandler {
  const {
    config,
    pool,
    rateLimiter,
    verificationLimiter,
    beforeOutboxInsertHook,
    auditForwarder,
    mandatoryAuditWriter,
  } = options;
  const now = options.now ?? (() => new Date());
  const db = drizzle(pool, { schema });
  const loadBlocklist = options.loadBlocklist ?? (() => loadRegistrationBlocklist());
  const runWithHashSlot =
    options.withHashConcurrencySlot ??
    (async <T>(fn: () => Promise<T>) => ({ executed: true as const, result: await fn() }));

  return async (ctx: IdentityRouteContext): Promise<Response> => {
    const started = performance.now();
    const currentNow = now();

    if (rateLimiter) {
      const decision = await rateLimiter.consumeIpQuota(ctx.clientIp, currentNow);
      if (decision.degraded) {
        ctx.logStep('register_rate_limit', performance.now() - started, 'REDIS_DEGRADED', 'error');
      }
      if (!decision.allowed) {
        const retryAfter = String(Math.max(1, decision.retryAfterSeconds ?? 900));
        ctx.logStep(
          'register_rate_limit',
          performance.now() - started,
          CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED,
          'rejected'
        );
        return jsonResponse(
          {
            success: false,
            code: CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED,
            message: 'Bạn đã gửi quá nhiều yêu cầu đăng ký từ địa chỉ này. Vui lòng thử lại sau ít phút.',
          },
          429,
          { 'Retry-After': retryAfter }
        );
      }
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      ctx.logStep(
        'register_parse',
        performance.now() - started,
        CustomerRegistrationErrorCode.VALIDATION_ERROR,
        'rejected'
      );
      return jsonResponse(
        {
          success: false,
          code: CustomerRegistrationErrorCode.VALIDATION_ERROR,
          message: 'Dữ liệu JSON gửi lên không hợp lệ.',
        },
        400
      );
    }

    const parsedWire = CustomerRegisterRequestSchema.safeParse(rawJson);
    if (!parsedWire.success) {
      const fieldErrors = extractFieldErrors(parsedWire.error.issues);
      const firstMessage = parsedWire.error.issues[0]?.message ?? 'Dữ liệu đăng ký không hợp lệ.';
      ctx.logStep(
        'register_wire_validate',
        performance.now() - started,
        CustomerRegistrationErrorCode.VALIDATION_ERROR,
        'rejected'
      );
      return jsonResponse(
        {
          success: false,
          code: CustomerRegistrationErrorCode.VALIDATION_ERROR,
          message: firstMessage,
          ...(Object.keys(fieldErrors).length > 0 ? { fieldErrors } : {}),
        },
        400
      );
    }

    let normalized: ReturnType<typeof normalizeAndValidateCustomerRegisterData>;
    try {
      normalized = normalizeAndValidateCustomerRegisterData(parsedWire.data);
    } catch (err) {
      if (err instanceof CustomerRegistrationDomainError) {
        const fieldKey =
          err.code === CustomerRegistrationErrorCode.FULL_NAME_REQUIRED
            ? 'fullName'
            : err.code === CustomerRegistrationErrorCode.INVALID_EMAIL_FORMAT
              ? 'email'
              : 'phone';
        ctx.logStep('register_normalize', performance.now() - started, err.code, 'rejected');
        return jsonResponse(
          {
            success: false,
            code: err.code,
            message: err.message,
            fieldErrors: { [fieldKey]: err.message },
          },
          400
        );
      }
      ctx.logStep(
        'register_normalize',
        performance.now() - started,
        CustomerRegistrationErrorCode.INTERNAL_ERROR,
        'error'
      );
      return jsonResponse(
        {
          success: false,
          code: CustomerRegistrationErrorCode.INTERNAL_ERROR,
          message: 'Hệ thống đang bận hoặc gặp sự cố xử lý, vui lòng thử lại sau.',
        },
        500
      );
    }

    let blockedSet: ReadonlySet<string>;
    try {
      blockedSet = await loadBlocklist();
    } catch {
      ctx.logStep('register_blocklist_load', performance.now() - started, 'BLOCKLIST_SERVICE_UNAVAILABLE', 'error');
      return jsonResponse(
        {
          success: false,
          code: CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
          message: 'Dịch vụ kiểm tra an toàn mật khẩu tạm thời không khả dụng. Vui lòng thử lại sau.',
        },
        503
      );
    }

    const passwordPolicy = validateCustomerPasswordServer(normalized.password, (lower) =>
      blockedSet.has(lower)
    );
    if (!passwordPolicy.valid) {
      if (passwordPolicy.code === 'BLOCKLIST_SERVICE_UNAVAILABLE') {
        ctx.logStep('register_pwd_policy', performance.now() - started, passwordPolicy.code, 'error');
        return jsonResponse(
          {
            success: false,
            code: CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
            message:
              passwordPolicy.message ??
              'Dịch vụ kiểm tra an toàn mật khẩu tạm thời không khả dụng. Vui lòng thử lại sau.',
          },
          503
        );
      }
      const errCode = passwordPolicy.code ?? CustomerRegistrationErrorCode.PWD_LENGTH_INVALID;
      ctx.logStep('register_pwd_policy', performance.now() - started, errCode, 'rejected');
      return jsonResponse(
        {
          success: false,
          code: errCode,
          message: passwordPolicy.message ?? 'Mật khẩu không đạt tiêu chuẩn bảo mật.',
          fieldErrors: { password: passwordPolicy.message ?? 'Mật khẩu không đạt tiêu chuẩn bảo mật.' },
        },
        400
      );
    }

    const slot = await runWithHashSlot(async (): Promise<Response> => {
      try {
        await pool.query('SELECT 1');
      } catch {
        ctx.logStep(
          'register_db_probe',
          performance.now() - started,
          CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
          'error'
        );
        return jsonResponse(
          {
            success: false,
            code: CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
            message: 'Hệ thống đang bận hoặc gặp sự cố xử lý, vui lòng thử lại sau.',
          },
          503
        );
      }

      try {
        const phoneVariants = normalized.phone ? getPhoneLookupVariants(normalized.phone) : [];
        const existingResult =
          phoneVariants.length > 0
            ? await pool.query<{ id: string }>(
                'SELECT "id" FROM "users" WHERE "email" = $1 OR ("phone_number" IS NOT NULL AND "phone_number" = ANY($2::text[])) LIMIT 1',
                [normalized.email, phoneVariants]
              )
            : await pool.query<{ id: string }>(
                'SELECT "id" FROM "users" WHERE "email" = $1 LIMIT 1',
                [normalized.email]
              );

        if (existingResult.rows.length > 0) {
          // Anti-enumeration Method B (for both existing email and existing optional phone):
          // perform equal-cost Argon2id work without modifying existing user records.
          await hashForTimingEqualization(normalized.password);
          ctx.logStep('register_existing_absorbed', performance.now() - started, 'REGISTER_ABSORBED', 'ok');
          return jsonResponse(
            {
              success: true,
              message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
            },
            200
          );
        }

        const nfcPassword = normalized.password.normalize('NFC');
        const passwordHash = `${PWD2_NFC_PREFIX}${await hashRawArgon2id(nfcPassword)}`;
        const userId = generateUUIDv7(currentNow.getTime());
        const accountId = generateUUIDv7(currentNow.getTime());
        const roleId = generateUUIDv7(currentNow.getTime());
        const outboxId = generateUUIDv7(currentNow.getTime());

        const eventPayload: CustomerRegisteredEventPayload = {
          eventId: outboxId,
          eventType: 'CUSTOMER_REGISTERED',
          eventVersion: 'v1',
          timestamp: currentNow.toISOString(),
          data: {
            userId,
            email: normalized.email,
            fullName: normalized.fullName,
            ...(normalized.phone ? { phone: normalized.phone } : {}),
            emailVerified: false,
            role: RegistrationRoleCode.CUSTOMER,
          },
        };

        const issuance = await db.transaction(async (tx) => {
          await tx.insert(schema.users).values({
            id: userId,
            name: normalized.fullName,
            email: normalized.email,
            emailVerified: false,
            phoneNumber: normalized.phone ?? null,
            status: AccountStatus.ACTIVE,
            createdAt: currentNow,
            updatedAt: currentNow,
          });

          await tx.insert(schema.accounts).values({
            id: accountId,
            accountId: userId,
            providerId: 'credential',
            userId,
            password: passwordHash,
            createdAt: currentNow,
            updatedAt: currentNow,
          });

          await tx.insert(schema.userRoleAssignments).values({
            id: roleId,
            userId,
            roleCode: RegistrationRoleCode.CUSTOMER,
            cinemaId: null,
            assignedAt: currentNow,
          });

          if (beforeOutboxInsertHook) {
            await beforeOutboxInsertHook({ userId });
          }

          await tx.insert(schema.outboxEvents).values({
            id: outboxId,
            aggregateType: 'USER',
            aggregateId: userId,
            eventType: 'CUSTOMER_REGISTERED',
            payload: eventPayload,
            status: OutboxEventStatus.PENDING,
            retryCount: 0,
            createdAt: currentNow,
          });

          return issueEmailVerificationChallengeDrizzleTx({
            tx,
            userId,
            email: normalized.email,
            emailVersion: 1,
            now: options.now,
            config,
            correlationId: outboxId,
            actorType: 'GUEST',
            reasonCode: 'CUSTOMER_REGISTRATION_A01',
            auditWriter: mandatoryAuditWriter,
          });
        });

        if (verificationLimiter?.setResendCooldownFromIssuedAt) {
          try {
            const afterCommit = await resolveDbNow(pool, options.now);
            await verificationLimiter.setResendCooldownFromIssuedAt(normalized.email, issuance.issuedAt, afterCommit);
          } catch {
            // The durable challenge enforces the cooldown even if its mirror is unavailable.
            ctx.logStep('register_verification_cooldown', performance.now() - started, 'COOLDOWN_SYNC_FAILED', 'error');
          }
        }

        await forwardPendingAuditEvents(pool, auditForwarder, issuance.auditIds);

        ctx.logStep('register_created', performance.now() - started, 'REGISTER_CREATED', 'ok');
        return jsonResponse(
          {
            success: true,
            message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
          },
          200
        );
      } catch (err) {
        if (isDuplicateRegistrationContact(err)) {
          // Concurrent duplicate request (23505 on email or canonical phone) rolls back cleanly
          // and returns unified neutral 200 OK without overwriting existing credentials.
          ctx.logStep('register_race_absorbed', performance.now() - started, 'REGISTER_RACE_ABSORBED', 'ok');
          return jsonResponse(
            {
              success: true,
              message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
            },
            200
          );
        }

        ctx.logStep(
          'register_tx_error',
          performance.now() - started,
          CustomerRegistrationErrorCode.INTERNAL_ERROR,
          'error'
        );
        return jsonResponse(
          {
            success: false,
            code: CustomerRegistrationErrorCode.INTERNAL_ERROR,
            message: 'Hệ thống đang bận hoặc gặp sự cố xử lý, vui lòng thử lại sau.',
          },
          500
        );
      }
    });

    if (!slot.executed) {
      ctx.logStep('register_concurrency', performance.now() - started, 'SERVICE_BUSY', 'rejected');
      return jsonResponse(
        {
          success: false,
          code: CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
          message: 'Hệ thống đang bận hoặc gặp sự cố xử lý, vui lòng thử lại sau.',
        },
        503
      );
    }

    return slot.result;
  };
}
