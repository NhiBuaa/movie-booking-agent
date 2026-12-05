import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildCanonicalNotificationDispatchString,
  buildEdgeProxySigningMessage,
  CoreWriteActionSchema,
  detectForbiddenOtpOrUnkeyedHashExposure,
  EDGE_PROXY_SIGNATURE_HEADER,
  EDGE_PROXY_SIGNING_VERSION,
  EDGE_PROXY_TIMESTAMP_HEADER,
  EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER,
  evaluateCoreAccountEntitlement,
  evaluateCoreGuardPrecedence,
  evaluateCoreSyncHealthRecovery,
  evaluateInternalRevocationAckRules,
  evaluateNotificationPayloadMacCheck,
  exportInternalServiceJsonSchemas,
  exportPasswordRecoveryJsonSchemas,
  InternalCoreAuthorizeActionRequestSchema,
  InternalCoreAuthorizeActionResponseSchema,
  isClaimCheckSourceInvalidation,
  isValidStrictIsoUtcTimestamp,
  normalizeAndValidateOtpCode,
  normalizeAndValidateRecoveryEmail,
  normalizeAndValidateResetGrantToken,
  normalizeCanonicalIpLiteral,
  normalizeRetryAfterHeader,
  OTP_DEDUP_MAX_GENERATION_RETRIES,
  OTP_DEDUP_WINDOW_HOURS,
  PASSWORD_RECOVERY_ACK_RULES_FIXTURES,
  PASSWORD_RECOVERY_BFF_DISPATCH_FIXTURES,
  PASSWORD_RECOVERY_BFF_SUCCESS_FIXTURES,
  PASSWORD_RECOVERY_CONTRACT_FIXTURES,
  PASSWORD_RECOVERY_CORE_AUTHORIZE_FIXTURES,
  PASSWORD_RECOVERY_CORE_HEALTH_RECOVERY_FIXTURES,
  PASSWORD_RECOVERY_IP_NORMALIZATION_FIXTURES,
  PASSWORD_RECOVERY_NOTIFICATION_MAC_SAMPLE,
  PASSWORD_RECOVERY_OTP_DEDUP_FIXTURES,
  PASSWORD_RECOVERY_TIMESTAMP_FIXTURES,
  PasswordRecoveryConfirmRequestSchema,
  PasswordRecoveryDomainError,
  PasswordRecoveryRequestSchema,
  PasswordRecoveryResendSchema,
  PasswordRecoveryVerifyOtpRequestSchema,
  parseStrictIsoUtcTimestamp,
  PUBLIC_RECOVERY_ERROR_MESSAGES,
  resolveCoreAuthorizeHttpDecision,
  resolveRecoveryBffErrorDispatch,
  resolveRecoveryBffSuccessDispatch,
  resolveResendHttpConflictBehavior,
  selectUniqueOtpWithDedup,
  validateEdgeProxyProofMetadata,
  validateResetPasswordPairClient,
  validateResetPasswordPairServer,
} from '../src/auth/password-recovery.ts';
import { buildCombinedDraft07Bundle } from '../scripts/export-password-recovery-schemas.ts';

const wireSchemas = {
  PasswordRecoveryRequest: PasswordRecoveryRequestSchema,
  PasswordRecoveryResendRequest: PasswordRecoveryResendSchema,
  PasswordRecoveryVerifyOtpRequest: PasswordRecoveryVerifyOtpRequestSchema,
  PasswordRecoveryConfirmRequest: PasswordRecoveryConfirmRequestSchema,
} as const;

describe('@platform/contracts — 008 Password Recovery schemas, JSON Schema export & golden fixtures', () => {
  it('validates Wire vs App layer fixtures consistently across all 4 request shapes', () => {
    for (const fixture of PASSWORD_RECOVERY_CONTRACT_FIXTURES) {
      const schema = wireSchemas[fixture.schema];
      const wireResult = schema.safeParse(fixture.input);
      expect(wireResult.success, fixture.name).toBe(fixture.wireValid);

      if (!wireResult.success) {
        continue;
      }

      if (fixture.schema === 'PasswordRecoveryRequest' || fixture.schema === 'PasswordRecoveryResendRequest') {
        const emailParsed = normalizeAndValidateRecoveryEmail(wireResult.data as { email: string });
        expect(emailParsed.email.length).toBeGreaterThan(0);
      } else if (fixture.schema === 'PasswordRecoveryVerifyOtpRequest') {
        const data = wireResult.data as { email: string; otpCode: string };
        normalizeAndValidateRecoveryEmail({ email: data.email });
        if (fixture.appValid) {
          expect(normalizeAndValidateOtpCode(data.otpCode)).toBe(data.otpCode.trim());
        } else {
          const expectedCode =
            'expectedAppErrorCode' in fixture ? fixture.expectedAppErrorCode : 'INVALID_OTP_FORMAT';
          try {
            normalizeAndValidateOtpCode(data.otpCode);
            expect.fail(`Expected ${expectedCode} PasswordRecoveryDomainError`);
          } catch (err) {
            expect(err).toBeInstanceOf(PasswordRecoveryDomainError);
            expect((err as PasswordRecoveryDomainError).code).toBe(expectedCode);
          }
        }
      } else if (fixture.schema === 'PasswordRecoveryConfirmRequest') {
        const data = wireResult.data as {
          resetGrantToken: string;
          newPassword: string;
          confirmPassword: string;
        };
        normalizeAndValidateResetGrantToken(data.resetGrantToken);
        const allowAll = () => false;
        if (fixture.appValid) {
          const clientRes = validateResetPasswordPairClient(data.newPassword, data.confirmPassword);
          expect(clientRes.normalizedPasswordNfc.length, fixture.name).toBeGreaterThanOrEqual(15);
          const serverRes = validateResetPasswordPairServer(data.newPassword, data.confirmPassword, allowAll);
          expect(serverRes.normalizedPasswordNfc, fixture.name).toBe(clientRes.normalizedPasswordNfc);
        } else {
          const expectedCode =
            'expectedAppErrorCode' in fixture ? fixture.expectedAppErrorCode : 'PASSWORD_CONFIRM_MISMATCH';
          try {
            validateResetPasswordPairServer(data.newPassword, data.confirmPassword, allowAll);
            expect.fail(`Expected ${expectedCode} PasswordRecoveryDomainError`);
          } catch (err) {
            expect(err).toBeInstanceOf(PasswordRecoveryDomainError);
            expect((err as PasswordRecoveryDomainError).code).toBe(expectedCode);
          }
        }
      }
    }
  });

  it('keeps committed generated/password-recovery.schemas.json synchronized with Zod 4 Draft-07 exporter', async () => {
    const generatedPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../generated/password-recovery.schemas.json'
    );
    const committedRaw = await fs.readFile(generatedPath, 'utf8');
    const committedJson = JSON.parse(committedRaw);
    const rebuiltBundle = buildCombinedDraft07Bundle();
    expect(committedJson).toEqual(rebuiltBundle);

    const publicSchemas = exportPasswordRecoveryJsonSchemas();
    const internalSchemas = exportInternalServiceJsonSchemas();
    expect(Object.keys(publicSchemas).sort()).toEqual([
      'PasswordRecoveryAcceptedResponse',
      'PasswordRecoveryConfirmRequest',
      'PasswordRecoveryConfirmResponse',
      'PasswordRecoveryRequest',
      'PasswordRecoveryResendRequest',
      'PasswordRecoveryVerifyOtpRequest',
      'PasswordRecoveryVerifyOtpResponse',
    ]);
    expect(Object.keys(internalSchemas).sort()).toEqual([
      'InternalCoreAuthorizeActionRequest',
      'InternalCoreAuthorizeActionResponse',
      'InternalIdentityConfirmResponse',
      'InternalRevocationAckRequest',
      'InternalRevocationAckResponse',
    ]);
  });

  it('matches BFF success and error dispatch fixtures (H1 neutral 400 & fallback 503/504)', () => {
    for (const fixture of PASSWORD_RECOVERY_BFF_SUCCESS_FIXTURES) {
      const actual = resolveRecoveryBffSuccessDispatch(
        fixture.kind,
        fixture.identityStatus,
        fixture.identityBody
      );
      expect(actual.clientStatus, fixture.name).toBe(fixture.expectedClientStatus);
      expect(actual.internalLoggedAsError, fixture.name).toBe(fixture.expectedClientStatus === 500);
      if ('expectedClientMessage' in fixture && fixture.expectedClientMessage) {
        expect((actual.clientPayload as { message?: string }).message).toBe(fixture.expectedClientMessage);
      }
      if ('expectedGrantExpiresAt' in fixture && fixture.expectedGrantExpiresAt) {
        expect((actual.clientPayload as { grantExpiresAt?: string }).grantExpiresAt).toBe(
          fixture.expectedGrantExpiresAt
        );
      }
      if (
        'expectedCurrentClientSessionInvalidated' in fixture &&
        fixture.expectedCurrentClientSessionInvalidated !== undefined
      ) {
        expect(
          (actual.clientPayload as { currentClientSessionInvalidated?: boolean })
            .currentClientSessionInvalidated
        ).toBe(fixture.expectedCurrentClientSessionInvalidated);
      }
      if ('mustNotContainSentinels' in fixture && fixture.mustNotContainSentinels) {
        const serialized = JSON.stringify(actual.clientPayload);
        for (const sentinel of fixture.mustNotContainSentinels) {
          expect(serialized).not.toContain(sentinel);
        }
      }
    }

    for (const fixture of PASSWORD_RECOVERY_BFF_DISPATCH_FIXTURES) {
      const actual = resolveRecoveryBffErrorDispatch(
        fixture.identityStatus,
        fixture.identityBody,
        'headers' in fixture ? fixture.headers : undefined
      );
      expect(actual.clientStatus, fixture.name).toBe(fixture.expectedClientStatus);
      expect(actual.clientPayload.code, fixture.name).toBe(fixture.expectedClientCode);
      expect(actual.internalLoggedAsError, fixture.name).toBe(fixture.expectedInternalErrorLogged);
      if ('expectedClientMessage' in fixture && fixture.expectedClientMessage) {
        expect(actual.clientPayload.message, fixture.name).toBe(fixture.expectedClientMessage);
      }
      if ('expectedRetryAfter' in fixture && fixture.expectedRetryAfter) {
        expect(actual.retryAfterHeader, fixture.name).toBe(fixture.expectedRetryAfter);
      }
      if ('mustNotContainSentinels' in fixture && fixture.mustNotContainSentinels) {
        const serialized = JSON.stringify(actual);
        for (const sentinel of fixture.mustNotContainSentinels) {
          expect(serialized).not.toContain(sentinel);
        }
      }
    }

    expect(PUBLIC_RECOVERY_ERROR_MESSAGES.INVALID_OR_EXPIRED_OTP).toBeTruthy();
    expect(normalizeRetryAfterHeader('42')).toBe('42');
    expect(normalizeRetryAfterHeader('1')).toBe('1');
    expect(normalizeRetryAfterHeader('0')).toBe('60');
    expect(normalizeRetryAfterHeader('-10')).toBe('60');
    expect(normalizeRetryAfterHeader('invalid')).toBe('60');
  });

  it('verifies strict UTC timestamps, IP canonicalization, edge HMAC proof, and Claim Check MAC helpers', () => {
    for (const tsFixture of PASSWORD_RECOVERY_TIMESTAMP_FIXTURES) {
      expect(isValidStrictIsoUtcTimestamp(tsFixture.input), tsFixture.input).toBe(tsFixture.valid);
      expect(parseStrictIsoUtcTimestamp(tsFixture.input), tsFixture.input).toBe(tsFixture.normalized);
    }

    for (const ipFixture of PASSWORD_RECOVERY_IP_NORMALIZATION_FIXTURES) {
      expect(normalizeCanonicalIpLiteral(ipFixture.raw), ipFixture.raw).toBe(ipFixture.canonical);
    }

    const edgeOk = validateEdgeProxyProofMetadata({
      verifiedClientIpValues: ['203.0.113.10'],
      timestampValues: ['1764400000'],
      signatureValues: ['a'.repeat(64)],
      nowUtcSeconds: 1764400020,
    });
    expect(edgeOk).toEqual({
      ok: true,
      verifiedClientIp: '203.0.113.10',
      timestampSec: 1764400000,
      signatureHex: 'a'.repeat(64),
    });

    expect(EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER).toBe('X-Verified-Client-IP');
    expect(EDGE_PROXY_TIMESTAMP_HEADER).toBe('X-Edge-Proxy-Timestamp');
    expect(EDGE_PROXY_SIGNATURE_HEADER).toBe('X-Edge-Proxy-Signature');
    expect(EDGE_PROXY_SIGNING_VERSION).toBe('v1');
    expect(
      buildEdgeProxySigningMessage({
        timestampUtcSeconds: 1764400000,
        canonicalIp: '203.0.113.10',
        method: 'post',
        pathname: '/api/auth/forgot-password/request',
      })
    ).toBe('v1\n1764400000\n203.0.113.10\nPOST\n/api/auth/forgot-password/request');
    expect(
      buildEdgeProxySigningMessage({
        timestampUtcSeconds: 1764400000,
        canonicalIp: '203.0.113.10',
        method: 'POST',
        pathname: '/api/auth/forgot-password/request?foo=1',
      })
    ).toBeNull();
    expect(
      buildEdgeProxySigningMessage({
        timestampUtcSeconds: 1764400000,
        canonicalIp: '203.0.113.10',
        method: 'POST\nGET',
        pathname: '/api/auth/forgot-password/request',
      })
    ).toBeNull();

    const macString = buildCanonicalNotificationDispatchString(PASSWORD_RECOVERY_NOTIFICATION_MAC_SAMPLE);
    expect(macString).toContain(PASSWORD_RECOVERY_NOTIFICATION_MAC_SAMPLE.idempotencyKey);
    expect(macString).toContain(PASSWORD_RECOVERY_NOTIFICATION_MAC_SAMPLE.otpCode);

    const key = 'notif_mac_secret_at_least_32_characters_ok';
    const macHex = crypto.createHmac('sha256', key).update(macString, 'utf8').digest('hex');
    const macEval = evaluateNotificationPayloadMacCheck({
      payloadMacVersion: 'hmac-sha256-v1',
      payloadMacKeyId: 'notif-k1',
      expectedMacHex: macHex,
      keyRing: { 'notif-k1': key },
      canonicalPayload: macString,
      computeHmacSha256Hex: (secretKey, message) =>
        crypto.createHmac('sha256', secretKey).update(message, 'utf8').digest('hex'),
      constantTimeEqualsHex: (aHex, bHex) =>
        aHex.length === bHex.length && crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex')),
    });
    expect(macEval).toEqual({ status: 'VALID', keyId: 'notif-k1' });

    expect(
      detectForbiddenOtpOrUnkeyedHashExposure('{"otp":"012345","hash":"sha256:abcdef"}', ['012345', 'sha256:'])
    ).toEqual(['012345', 'sha256:']);
    expect(
      detectForbiddenOtpOrUnkeyedHashExposure('{"claimId":"abc","attemptCount":1}', ['012345', 'sha256:'])
    ).toEqual([]);

    expect(
      isClaimCheckSourceInvalidation(410, {
        success: false,
        code: 'CLAIM_INVALIDATED',
        message: 'Superseded',
      })
    ).toBe(true);
    expect(isClaimCheckSourceInvalidation(410, { success: false, code: 'CLAIM_PURGED_OR_UNKNOWN' })).toBe(false);
    expect(resolveResendHttpConflictBehavior('concurrent_idempotent_requests')).toEqual({
      retryable: true,
      keepSameIdempotencyKey: true,
      maxTotalAttempts: 5,
    });
    expect(resolveResendHttpConflictBehavior('invalid_idempotent_request')).toEqual({
      retryable: false,
      terminalStatus: 'FAILED_INVARIANT_MISMATCH',
      fireCriticalAlert: true,
    });
  });

  it('verifies Core authorize guard precedence, OTP 24h dedup R7, Ack rules, and R9 health recovery fixtures', () => {
    for (const fixture of PASSWORD_RECOVERY_CORE_AUTHORIZE_FIXTURES) {
      const actual = evaluateCoreGuardPrecedence(fixture.input);
      expect(actual.allowed, fixture.name).toBe(fixture.expectedAllowed);
      if (!actual.allowed && !fixture.expectedAllowed) {
        expect(actual.status, fixture.name).toBe(fixture.expectedStatus);
        expect(actual.code, fixture.name).toBe(fixture.expectedCode);
      }
    }

    const restricted = evaluateCoreAccountEntitlement(
      {
        iss: 'https://identity.internal',
        aud: 'cinema-core',
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 1,
        claimVersion: 1,
        accountStatus: 'PENDING_CLOSURE',
        emailVerified: true,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      'user-a',
      'READ_OWNED_RESOURCE'
    );
    expect(restricted).toEqual({ allowed: true });

    const directDecision = resolveCoreAuthorizeHttpDecision({
      expectedAction: 'CREATE_HOLD',
      claims: {
        iss: 'https://identity.internal',
        aud: 'cinema-core',
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 2,
        claimVersion: 1,
        accountStatus: 'ACTIVE',
        emailVerified: true,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      httpStatus: 200,
      rawResponse: { code: 'FORBIDDEN', allowed: false, accountStatus: 'LOCKED', emailVerified: true, currentSessionEpoch: 2 },
    });
    expect(directDecision).toEqual({
      kind: 'EARLY_DENY',
      status: 503,
      code: 'AUTH_VERIFICATION_DEGRADED',
    });

    for (const ackFixture of PASSWORD_RECOVERY_ACK_RULES_FIXTURES) {
      const res = evaluateInternalRevocationAckRules(ackFixture.input);
      expect(res.ok, ackFixture.name).toBe(ackFixture.expectedOk);
      if (res.ok && ackFixture.expectedOk) {
        expect(res.nextAckedContiguousSeq).toBe(ackFixture.expectedNextSeq);
      } else if (!res.ok && !ackFixture.expectedOk) {
        expect(res.httpStatus).toBe(ackFixture.expectedStatus);
        expect(res.code).toBe(ackFixture.expectedCode);
      }
    }

    expect(OTP_DEDUP_WINDOW_HOURS).toBe(24);
    expect(OTP_DEDUP_MAX_GENERATION_RETRIES).toBe(8);
    const keyMap: Record<string, string> = { 'otp-k1': 'test-hmac-secret-k1-at-least-32-chars' };
    for (const dedupFixture of PASSWORD_RECOVERY_OTP_DEDUP_FIXTURES) {
      let drawIndex = 0;
      const computeOtpHmacHex = (secretKey: string, verificationId: string, rawOtp: string) =>
        crypto.createHmac('sha256', secretKey).update(`${verificationId}:${rawOtp}`, 'utf8').digest('hex');

      const result = selectUniqueOtpWithDedup({
        nextVerificationId: 'verif-next-1',
        activeKeyId: 'otp-k1',
        keyRing: keyMap,
        historicalCyclesInWindow: dedupFixture.existingOtpsInWindow.map((item) => ({
          verificationId: item.verificationId,
          otpHmacKeyId: item.otpHmacKeyId,
          otpHmacHex: computeOtpHmacHex(
            keyMap[item.otpHmacKeyId] ?? 'missing-key-fallback',
            item.verificationId,
            item.rawOtp
          ),
        })),
        drawCandidateOtp: () => dedupFixture.draws[drawIndex++] ?? '999999',
        computeOtpHmacHex,
        timingSafeHexEqual: (aHex, bHex) =>
          aHex.length === bHex.length &&
          crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex')),
      });
      if (dedupFixture.expectedOk) {
        expect(result.ok, dedupFixture.name).toBe(true);
        if (result.ok) {
          expect(result.rawOtp).toBe(dedupFixture.expectedRawOtp);
          expect(result.drawsUsed).toBe(dedupFixture.expectedDrawsUsed);
        }
      } else {
        expect(result.ok, dedupFixture.name).toBe(false);
        if (!result.ok) {
          expect(result.reason).toBe(dedupFixture.expectedReason);
        }
      }
    }

    for (const healthFixture of PASSWORD_RECOVERY_CORE_HEALTH_RECOVERY_FIXTURES) {
      const actual = evaluateCoreSyncHealthRecovery(healthFixture.input);
      expect(actual.nextSyncHealth, healthFixture.name).toBe(healthFixture.expectedSyncHealth);
      expect(actual.unmetConditions, healthFixture.name).toEqual([...healthFixture.expectedUnmet]);
    }
  });

  it('T006 — enforces REVISE_ORDER action, CANCEL_OWNED_HOLD emailVerified requirement, and regression for existing A-05 write actions', () => {
    expect(CoreWriteActionSchema.options).toEqual([
      'CREATE_HOLD',
      'CREATE_ORDER',
      'CREATE_PAYMENT_INTENT',
      'REVISE_ORDER',
    ]);

    const reviseReq = InternalCoreAuthorizeActionRequestSchema.safeParse({
      sub: 'user-a',
      sid: 'sid-a1',
      sessionEpoch: 2,
      action: 'REVISE_ORDER',
    });
    expect(reviseReq.success).toBe(true);

    const reviseResp = InternalCoreAuthorizeActionResponseSchema.safeParse({
      code: 'ALLOWED',
      allowed: true,
      action: 'REVISE_ORDER',
      sub: 'user-a',
      sid: 'sid-a1',
      authorizedSessionEpoch: 2,
      accountStatus: 'ACTIVE',
      emailVerified: true,
    });
    expect(reviseResp.success).toBe(true);

    const verifiedClaims = {
      iss: 'https://identity.internal',
      aud: 'cinema-core' as const,
      sub: 'user-a',
      sid: 'sid-a1',
      sessionEpoch: 2,
      claimVersion: 1 as const,
      accountStatus: 'ACTIVE' as const,
      emailVerified: true,
      iat: 1_764_400_000,
      exp: 1_764_400_120,
    };

    // CANCEL_OWNED_HOLD (B-08): requires emailVerified even for owner & PENDING_CLOSURE
    expect(
      evaluateCoreAccountEntitlement(
        { ...verifiedClaims, emailVerified: false },
        'user-a',
        'CANCEL_OWNED_HOLD'
      )
    ).toEqual({ allowed: false, status: 403, code: 'EMAIL_VERIFICATION_REQUIRED' });

    expect(
      evaluateCoreAccountEntitlement(
        { ...verifiedClaims, accountStatus: 'PENDING_CLOSURE', emailVerified: false },
        'user-a',
        'CANCEL_OWNED_HOLD'
      )
    ).toEqual({ allowed: false, status: 403, code: 'EMAIL_VERIFICATION_REQUIRED' });

    expect(
      evaluateCoreAccountEntitlement(
        { ...verifiedClaims, accountStatus: 'PENDING_CLOSURE', emailVerified: true },
        'user-a',
        'CANCEL_OWNED_HOLD'
      )
    ).toEqual({ allowed: true });

    // REVISE_ORDER through live guard precedence: never falls back to claims
    expect(
      evaluateCoreGuardPrecedence({
        claimsValid: true,
        localRevoked: false,
        localFreshnessHealthy: true,
        action: 'REVISE_ORDER' as never,
        claims: verifiedClaims,
        resourceOwnerUserId: 'user-a',
        identityAuthorizeCall: {
          reachable: true,
          httpStatus: 200,
          rawResponse: {
            code: 'ALLOWED',
            allowed: true,
            action: 'CREATE_ORDER',
            sub: 'user-a',
            sid: 'sid-a1',
            authorizedSessionEpoch: 2,
            accountStatus: 'ACTIVE',
            emailVerified: true,
          },
        },
      })
    ).toEqual({ allowed: false, status: 503, code: 'AUTH_VERIFICATION_DEGRADED' });

    expect(
      evaluateCoreGuardPrecedence({
        claimsValid: true,
        localRevoked: false,
        localFreshnessHealthy: true,
        action: 'REVISE_ORDER' as never,
        claims: verifiedClaims,
        resourceOwnerUserId: 'user-a',
        identityAuthorizeCall: {
          reachable: true,
          httpStatus: 200,
          rawResponse: {
            code: 'ALLOWED',
            allowed: true,
            action: 'REVISE_ORDER',
            sub: 'user-a',
            sid: 'sid-a1',
            authorizedSessionEpoch: 2,
            accountStatus: 'ACTIVE',
            emailVerified: true,
          },
        },
      })
    ).toEqual({ allowed: true });
  });
});
