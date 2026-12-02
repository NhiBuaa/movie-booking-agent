import crypto from 'node:crypto';
import type pg from 'pg';
import {
  evaluateCoreGuardPrecedence,
  InternalCoreSessionAssertionClaimsSchema,
  isCoreWriteAction,
  type CoreTransactionAction,
  type CoreWriteAction,
  type InternalCoreSessionAssertionClaims,
} from '@platform/contracts';
import {
  resolveIdentityMtlsFetch,
  type TlsCertificateBundle,
} from '@platform/contracts/server/mtls-transport';
import type { CinemaCoreConfig } from '../config/env.ts';
import { acquireUserRevocationAdvisoryLock, type DbQueryExecutor } from './advisory-lock.ts';

export interface IdentityAuthorizeActionClient {
  authorizeAction(input: {
    sub: string;
    sid: string;
    sessionEpoch: number;
    action: CoreWriteAction;
  }): Promise<{ reachable: true; httpStatus: number; rawResponse: unknown } | { reachable: false }>;
}

export function createHttpIdentityAuthorizeClient(options: {
  identityInternalBaseUrl: string;
  internalServiceKey: string;
  servicePrincipal?: string;
  timeoutMs?: number;
  tls?: TlsCertificateBundle;
  fetchImpl?: typeof fetch;
}): IdentityAuthorizeActionClient {
  const baseUrl = options.identityInternalBaseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 1500;

  return {
    async authorizeAction(input) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const fetchImpl = resolveIdentityMtlsFetch({
          identityBaseUrl: baseUrl,
          fetchImpl: options.fetchImpl,
          tls: options.tls,
          servicePrefix: 'CINEMA_CORE_MTLS',
        });
        const res = await fetchImpl(`${baseUrl}/api/v1/internal/auth/authorize-core-action`, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            'x-internal-service-key': options.internalServiceKey,
            'x-service-principal': options.servicePrincipal ?? 'cinema-core',
          },
          body: JSON.stringify(input),
        });
        const rawResponse = await res.json().catch(() => null);
        return { reachable: true, httpStatus: res.status, rawResponse };
      } catch {
        return { reachable: false };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function verifyCoreAssertionJwtLocal(params: {
  jwt: string | null | undefined;
  signingSecret: string;
  expectedIssuer: string;
  nowUtcSeconds?: number;
}): { valid: true; claims: InternalCoreSessionAssertionClaims } | { valid: false } {
  if (!params.jwt || typeof params.jwt !== 'string') return { valid: false };
  const parts = params.jwt.trim().split('.');
  if (parts.length !== 3) return { valid: false };
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
      alg?: string;
      typ?: string;
    };
    if (header.alg !== 'HS256') return { valid: false };

    const expectedSig = crypto
      .createHmac('sha256', params.signingSecret)
      .update(`${headerB64}.${payloadB64}`, 'utf8')
      .digest();
    const suppliedSig = Buffer.from(sigB64, 'base64url');
    if (expectedSig.length !== suppliedSig.length || !crypto.timingSafeEqual(expectedSig, suppliedSig)) {
      return { valid: false };
    }

    const rawClaims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const parsed = InternalCoreSessionAssertionClaimsSchema.safeParse(rawClaims);
    if (!parsed.success) return { valid: false };

    const claims = parsed.data;
    const nowSec = params.nowUtcSeconds ?? Math.floor(Date.now() / 1000);
    if (
      claims.iss !== params.expectedIssuer ||
      claims.aud !== 'cinema-core' ||
      claims.claimVersion !== 1 ||
      claims.exp <= nowSec ||
      claims.exp - claims.iat > 120
    ) {
      return { valid: false };
    }

    return { valid: true, claims };
  } catch {
    return { valid: false };
  }
}

export type CoreFreshnessGuardDecision =
  | { allowed: true; claims: InternalCoreSessionAssertionClaims }
  | {
      allowed: false;
      httpStatus: 401 | 403 | 503;
      code:
        | 'INVALID_AUTH_CLAIM'
        | 'SESSION_REVOKED'
        | 'AUTH_VERIFICATION_DEGRADED'
        | 'FORBIDDEN'
        | 'ACCOUNT_ACTION_RESTRICTED'
        | 'EMAIL_VERIFICATION_REQUIRED';
    };

export class SessionFreshnessGuard {
  private readonly pool: pg.Pool;
  private readonly config: CinemaCoreConfig;
  private readonly authorizeClient: IdentityAuthorizeActionClient;
  private readonly isStartupSynced: () => boolean;

  get coreConfig(): CinemaCoreConfig {
    return this.config;
  }

  verifyAssertionJwt(
    jwt: string | null | undefined,
    nowUtcSeconds?: number
  ): { valid: true; claims: InternalCoreSessionAssertionClaims } | { valid: false } {
    return verifyCoreAssertionJwtLocal({
      jwt,
      signingSecret: this.config.coreAssertionSigningSecret,
      expectedIssuer: this.config.coreAssertionIssuer,
      nowUtcSeconds,
    });
  }

  constructor(options: {
    pool: pg.Pool;
    config: CinemaCoreConfig;
    authorizeClient: IdentityAuthorizeActionClient;
    isStartupSynced: () => boolean;
  }) {
    this.pool = options.pool;
    this.config = options.config;
    this.authorizeClient = options.authorizeClient;
    this.isStartupSynced = options.isStartupSynced;
  }

  /**
   * Evaluates strict global guard precedence (H4, R5, R9):
   * 401 INVALID_AUTH_CLAIM -> 401 local SESSION_REVOKED (epoch OR sid) ->
   * 503 local syncHealth/heartbeat/startupSynced -> POST /authorize-core-action (0 fallback!) -> 403 owner/status.
   */
  async authorizeCoreRequest(params: {
    assertionJwt: string | null | undefined;
    action: CoreTransactionAction;
    resourceOwnerUserId: string;
    nowUtcSeconds?: number;
  }): Promise<CoreFreshnessGuardDecision> {
    const localSig = verifyCoreAssertionJwtLocal({
      jwt: params.assertionJwt,
      signingSecret: this.config.coreAssertionSigningSecret,
      expectedIssuer: this.config.coreAssertionIssuer,
      nowUtcSeconds: params.nowUtcSeconds,
    });

    if (!localSig.valid) {
      return { allowed: false, httpStatus: 401, code: 'INVALID_AUTH_CLAIM' };
    }
    const claims = localSig.claims;

    // Check BOTH core_identity_revocations (epoch) and core_identity_session_revocations (sid) + local 4-condition freshness
    const localState = await this.pool.query<{
      epoch_revoked: boolean;
      sid_revoked: boolean;
      sync_healthy: boolean;
      heartbeat_fresh: boolean;
      behind_watermark: boolean;
    }>(
      `SELECT
         COALESCE((SELECT $2::integer < min_valid_session_epoch FROM core_identity_revocations WHERE user_id = $1::uuid), FALSE) AS epoch_revoked,
         EXISTS(SELECT 1 FROM core_identity_session_revocations WHERE session_id = $3::uuid) AS sid_revoked,
         COALESCE((SELECT sync_health = 'HEALTHY' FROM core_revocation_sync_state WHERE singleton_id = 1), FALSE) AS sync_healthy,
         COALESCE((SELECT last_applied_source_seq >= target_source_watermark FROM core_revocation_sync_state WHERE singleton_id = 1), FALSE) AS not_behind,
         COALESCE((SELECT (clock_timestamp() - last_stream_heartbeat_at) <= make_interval(secs => $4::integer) FROM core_revocation_sync_state WHERE singleton_id = 1), FALSE) AS heartbeat_fresh,
         COALESCE((SELECT target_source_watermark > last_applied_source_seq FROM core_revocation_sync_state WHERE singleton_id = 1), TRUE) AS behind_watermark`,
      [claims.sub, claims.sessionEpoch, claims.sid, this.config.heartbeatStaleSeconds]
    );

    const row = localState.rows[0];
    const localRevoked = Boolean(row?.epoch_revoked || row?.sid_revoked);
    const localFreshnessHealthy =
      this.isStartupSynced() &&
      Boolean(row?.sync_healthy) &&
      Boolean(row?.heartbeat_fresh) &&
      !row?.behind_watermark;

    let identityAuthorizeCall:
      | { reachable: true; httpStatus: number; rawResponse: unknown }
      | { reachable: false }
      | undefined;

    if (
      !localRevoked &&
      localFreshnessHealthy &&
      isCoreWriteAction(params.action)
    ) {
      identityAuthorizeCall = await this.authorizeClient.authorizeAction({
        sub: claims.sub,
        sid: claims.sid,
        sessionEpoch: claims.sessionEpoch,
        action: params.action,
      });
    }

    const decision = evaluateCoreGuardPrecedence({
      claimsValid: true,
      localRevoked,
      localFreshnessHealthy,
      action: params.action,
      claims,
      resourceOwnerUserId: params.resourceOwnerUserId,
      identityAuthorizeCall,
    });

    if (decision.allowed) {
      return { allowed: true, claims };
    }
    return {
      allowed: false,
      httpStatus: decision.status,
      code: decision.code,
    };
  }

  /**
   * R5 Transaction Hook for `createHoldHandler`, `createOrderHandler`, `createPaymentIntentHandler`:
   * Acquires shared `pg_advisory_xact_lock(userId)` inside the handler's ACID write transaction and
   * re-verifies epoch, sid revocation, and HEALTHY freshness immediately before COMMIT.
   */
  async assertFreshSessionInCoreWriteTx(
    tx: DbQueryExecutor,
    claims: InternalCoreSessionAssertionClaims
  ): Promise<
    | { ok: true }
    | { ok: false; httpStatus: 401 | 503; code: 'SESSION_REVOKED' | 'AUTH_VERIFICATION_DEGRADED' }
  > {
    await acquireUserRevocationAdvisoryLock(tx, claims.sub);

    const recheck = await tx.query<{
      epoch_revoked: boolean;
      sid_revoked: boolean;
      sync_healthy: boolean;
      heartbeat_fresh: boolean;
      behind_watermark: boolean;
    }>(
      `SELECT
         COALESCE((SELECT $2::integer < min_valid_session_epoch FROM core_identity_revocations WHERE user_id = $1::uuid), FALSE) AS epoch_revoked,
         EXISTS(SELECT 1 FROM core_identity_session_revocations WHERE session_id = $3::uuid) AS sid_revoked,
         COALESCE((SELECT sync_health = 'HEALTHY' FROM core_revocation_sync_state WHERE singleton_id = 1), FALSE) AS sync_healthy,
         COALESCE((SELECT (clock_timestamp() - last_stream_heartbeat_at) <= make_interval(secs => $4::integer) FROM core_revocation_sync_state WHERE singleton_id = 1), FALSE) AS heartbeat_fresh,
         COALESCE((SELECT target_source_watermark > last_applied_source_seq FROM core_revocation_sync_state WHERE singleton_id = 1), TRUE) AS behind_watermark`,
      [claims.sub, claims.sessionEpoch, claims.sid, this.config.heartbeatStaleSeconds]
    );
    const r = recheck.rows[0];
    if (r?.epoch_revoked || r?.sid_revoked) {
      return { ok: false, httpStatus: 401, code: 'SESSION_REVOKED' };
    }
    if (!this.isStartupSynced() || !r?.sync_healthy || !r?.heartbeat_fresh || r?.behind_watermark) {
      return { ok: false, httpStatus: 503, code: 'AUTH_VERIFICATION_DEGRADED' };
    }
    return { ok: true };
  }
}
