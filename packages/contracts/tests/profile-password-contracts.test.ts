import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  A03_MAX_LOGIN_BODY_BYTES,
  A04_MAX_MUTATION_BODY_BYTES,
  CORE_REVOCATION_HEARTBEAT_STALE_SECONDS,
  EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS,
  PASSWORD_FIELD_MAX_UTF16_CODE_UNITS,
  REVOCATION_CDC_OP_HEADER,
  REVOCATION_KAFKA_TOPIC,
  applyEmailChangeCurrentSyncOutcome,
  applyEmailChangeRequestOutcome,
  applyInitiateEmailChangeOutcome,
  applyWebSignInStepResult,
  applyWebVerifyMfaResult,
  classifyClaimCheckV2ErrorResponse,
  decodeRevocationKafkaProvenance,
  evaluateClaimCheckPreSendGuard,
  evaluateRevocationHeartbeatHealth,
  evaluateWebMfaLockEntry,
  exportProfilePasswordJsonSchemas,
  mergeMonotonicSourceHeartbeat,
  parseAndValidateCustomerDob,
  parseRevocationKafkaMessage,
  planClaimCheckV2PostClassifyAction,
  prepareProfileUpdateInput,
  reconcileWebMfaUncertainOutcome,
  rotateRevocationActivationEpoch,
  toEmailChangeSyncFromProfile,
  validateChangePasswordClientFormat,
  type CustomerProfileView,
  type EmailChangeClientState,
  type PendingEmailChangeView,
  type RevocationHeartbeatState,
  type WebAuthMfaStoreState,
  type WebSharedAuthCoordMarker,
} from '../src/auth/profile.ts';
import type { AuthSnapshot } from '../src/auth/schemas.ts';
import { formatProfilePasswordJsonSchema } from '../scripts/export-profile-password-schemas.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const JSON_SCHEMA_DIR = resolve(TEST_DIR, '../generated/jsonschema');

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';
const UUID_D = '44444444-4444-4444-8444-444444444444';
const UUID_E = '55555555-5555-4555-8555-555555555555';

const AUTH_SNAPSHOT: AuthSnapshot = {
  user: {
    id: UUID_A,
    email: 'lan@example.com',
    name: 'Nguyễn Ngọc Lan',
    emailVerified: true,
    accountStatus: 'ACTIVE',
  },
  session: {
    id: UUID_B,
    mode: 'STANDARD',
    expiresAt: '2026-12-01T12:00:00.000Z',
    absoluteExpiresAt: '2026-12-02T12:00:00.000Z',
  },
};

function makePendingEmailChange(overrides: Partial<PendingEmailChangeView> = {}): PendingEmailChangeView {
  return {
    requestId: UUID_C,
    stateVersion: 1,
    maskedCurrentEmail: 'la***@example.com',
    maskedNewEmail: 'ne***@example.com',
    status: 'PENDING_VERIFICATION',
    oldVerified: false,
    newVerified: false,
    readyToCommit: false,
    expiresAt: '2026-12-01T10:15:00.000Z',
    resendAvailableAt: '2026-12-01T10:01:00.000Z',
    belongsToCurrentSession: true,
    ...overrides,
  };
}

describe('profile-password Draft-07 JSON Schema export & M1/N8/N9 helpers', () => {
  it('exports all 42 Draft-07 schemas matching generated files on disk', () => {
    const schemas = exportProfilePasswordJsonSchemas();
    const names = Object.keys(schemas).sort();
    expect(names).toHaveLength(42);

    const diskFiles = readdirSync(JSON_SCHEMA_DIR)
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(diskFiles).toEqual(names.map((name) => `${name}.json`));

    for (const name of names) {
      const schemaObj = schemas[name as keyof typeof schemas] as Record<string, unknown>;
      expect(schemaObj.$schema).toBe('http://json-schema.org/draft-07/schema#');
      const diskContent = readFileSync(resolve(JSON_SCHEMA_DIR, `${name}.json`), 'utf8');
      expect(diskContent).toBe(formatProfilePasswordJsonSchema(name, schemaObj));
    }
  });

  it('validates customer DOB strictly against Asia/Ho_Chi_Minh calendar and leap years (SP-06)', () => {
    // 2026-12-01T17:30:00.000Z = 2026-12-02T00:30:00+07:00 in Asia/Ho_Chi_Minh
    const refNow = new Date('2026-12-01T17:30:00.000Z');
    expect(parseAndValidateCustomerDob('02/12/2026', refNow)).toEqual({ ok: true, isoDate: '2026-12-02' });
    expect(parseAndValidateCustomerDob('03/12/2026', refNow)).toEqual({ ok: false, code: 'PROFILE_DOB_IN_FUTURE' });
    expect(parseAndValidateCustomerDob('2000-02-29', refNow)).toEqual({ ok: true, isoDate: '2000-02-29' });
    expect(parseAndValidateCustomerDob('1900-02-29', refNow)).toEqual({ ok: false, code: 'PROFILE_DOB_INVALID' });
    expect(parseAndValidateCustomerDob('2024-02-30', refNow)).toEqual({ ok: false, code: 'PROFILE_DOB_INVALID' });
  });

  it('keeps explicit null semantics on profile update (M1) and never coerces invalid phones to null', () => {
    expect(
      prepareProfileUpdateInput({
        name: '  Lan Nguyễn ',
        phoneNumber: null,
        dateOfBirth: null,
        gender: null,
        expectedVersion: 1,
      })
    ).toEqual({
      ok: true,
      data: {
        name: 'Lan Nguyễn',
        phoneNumber: null,
        dateOfBirth: null,
        gender: null,
        expectedVersion: 1,
        currentPassword: undefined,
      },
    });

    expect(
      prepareProfileUpdateInput({
        name: 'Lan Nguyễn',
        phoneNumber: '0912 345 678',
        dateOfBirth: '1999-05-01',
        gender: 'FEMALE',
        expectedVersion: 2,
      })
    ).toEqual({
      ok: true,
      data: {
        name: 'Lan Nguyễn',
        phoneNumber: '+84912345678',
        dateOfBirth: '1999-05-01',
        gender: 'FEMALE',
        expectedVersion: 2,
        currentPassword: undefined,
      },
    });

    expect(
      prepareProfileUpdateInput({
        name: 'Lan',
        phoneNumber: '',
        dateOfBirth: null,
        gender: null,
        expectedVersion: 1,
      })
    ).toEqual({ ok: false, code: 'PROFILE_PHONE_INVALID', field: 'phoneNumber' });
  });

  it('validates password change format using NFC codepoints and NFKC reuse detection (N8/N9/M2)', () => {
    expect(A03_MAX_LOGIN_BODY_BYTES).toBe(16_384);
    expect(PASSWORD_FIELD_MAX_UTF16_CODE_UNITS).toBe(16_384);
    expect(A04_MAX_MUTATION_BODY_BYTES).toBe(327_680);

    // 14 base + 1 astral emoji (2 UTF-16 code units, 1 code point) = 15 code points -> valid
    const fifteenCodePoints = `abcdefghijklmn${'\u{1F3AC}'}`;
    const res = validateChangePasswordClientFormat(fifteenCodePoints, fifteenCodePoints, 'old-pass-123456');
    expect(res).toEqual({
      ok: true,
      normalizedNewPassword: fifteenCodePoints.normalize('NFC'),
      matchesCurrentLiteralNfc: false,
      mayMatchCurrentViaNfkc: false,
    });

    // Short candidate matching NFKC current password is passed through to Identity for 409/422 classification
    expect(validateChangePasswordClientFormat('ﬁle123', 'ﬁle123', 'file123')).toEqual({
      ok: true,
      normalizedNewPassword: 'ﬁle123',
      matchesCurrentLiteralNfc: false,
      mayMatchCurrentViaNfkc: true,
    });

    expect(validateChangePasswordClientFormat('short', 'short', 'different-current')).toEqual({
      ok: false,
      reason: 'TOO_SHORT',
    });
    expect(validateChangePasswordClientFormat('123456789012345', 'different')).toEqual({
      ok: false,
      reason: 'MISMATCH',
    });
  });
});

describe('R1 Web MFA cross-tab lock entry and reconciliation helpers', () => {
  it('opens MFA_REQUIRED without setting authenticated or holding lock during user input', () => {
    const initial: WebAuthMfaStoreState = {
      status: 'unauthenticated',
      snapshot: null,
      pendingMfa: null,
      generation: 1,
      pendingLogout: false,
      lockHeldDuringUserInput: false,
      lastBroadcast: null,
      shouldRedirect: false,
    };

    const step1 = applyWebSignInStepResult(
      initial,
      { sentGeneration: 1, sharedAuthEpoch: 4 },
      {
        success: true,
        timestamp: '2026-12-01T10:00:00.000Z',
        data: {
          status: 'MFA_REQUIRED',
          challengeId: UUID_C,
          challengeExpiresAt: '2026-12-01T10:05:00.000Z',
          recoveryTtlSeconds: 90,
          allowedMethods: ['TOTP', 'BACKUP_CODE'],
        },
      }
    );

    expect(step1.applied).toBe(true);
    expect(step1.state.status).toBe('mfa_required');
    expect(step1.state.lockHeldDuringUserInput).toBe(false);
    expect(step1.state.lastBroadcast).toBeNull();
    expect(step1.state.shouldRedirect).toBe(false);

    // Tab B signed in before broadcast arrived -> shared coord epoch incremented
    const coordAfterTabBSignIn: WebSharedAuthCoordMarker = {
      authEpoch: 5,
      pendingLogout: false,
      activeUserId: UUID_D,
      lastTransition: 'SIGNED_IN',
    };
    const lockEntry = evaluateWebMfaLockEntry(
      step1.state,
      coordAfterTabBSignIn,
      UUID_C,
      Date.parse('2026-12-01T10:01:00.000Z')
    );
    expect(lockEntry.proceedWithHttp).toBe(false);
    if (!lockEntry.proceedWithHttp) {
      expect(lockEntry.abortReason).toBe('CROSS_TAB_AUTH_CHANGED');
      expect(lockEntry.triggerAuthoritativeRefresh).toBe(true);
    }
  });

  it('commits MFA verification cleanly and reconciles uncertain outcomes via authoritative cookie', () => {
    const mfaState: WebAuthMfaStoreState = {
      status: 'mfa_required',
      snapshot: null,
      pendingMfa: {
        challengeId: UUID_C,
        challengeExpiresAt: '2026-12-01T10:05:00.000Z',
        recoveryTtlSeconds: 90,
        allowedMethods: ['TOTP'],
        capturedGeneration: 2,
        capturedSharedAuthEpoch: 10,
      },
      generation: 2,
      pendingLogout: false,
      lockHeldDuringUserInput: false,
      lastBroadcast: null,
      shouldRedirect: false,
    };
    const coord: WebSharedAuthCoordMarker = {
      authEpoch: 10,
      pendingLogout: false,
      activeUserId: null,
      lastTransition: null,
    };

    const verified = applyWebVerifyMfaResult(
      mfaState,
      { challengeId: UUID_C, capturedGeneration: 2, capturedSharedAuthEpoch: 10 },
      AUTH_SNAPSHOT,
      coord
    );
    expect(verified.applied).toBe(true);
    expect(verified.state.status).toBe('authenticated');
    expect(verified.state.lastBroadcast).toBe('SIGNED_IN');
    expect(verified.nextSharedCoord?.authEpoch).toBe(11);

    const reconciledCommitted = reconcileWebMfaUncertainOutcome(
      mfaState,
      coord,
      { challengeId: UUID_C, capturedGeneration: 2, capturedSharedAuthEpoch: 10 },
      AUTH_SNAPSHOT,
      Date.parse('2026-12-01T10:01:00.000Z')
    );
    expect(reconciledCommitted.resolution).toBe('RECONCILED_COMMITTED_SESSION');
    expect(reconciledCommitted.state.shouldRedirect).toBe(true);

    const reconciledRecovery = reconcileWebMfaUncertainOutcome(
      mfaState,
      coord,
      { challengeId: UUID_C, capturedGeneration: 2, capturedSharedAuthEpoch: 10 },
      null,
      Date.parse('2026-12-01T10:01:00.000Z')
    );
    expect(reconciledRecovery.resolution).toBe('RECOVERY_ELIGIBLE');
  });
});

describe('R2a/R2b Claim Check v2 pre-send guard and classifier', () => {
  const baseGrant = {
    authorizedToSend: true as const,
    alreadyDispatched: false as const,
    claimId: UUID_A,
    attemptNumber: 1,
    leaseEpoch: 2,
    dispatchAttemptId: UUID_C,
    dispatchStartedAt: '2026-12-01T10:00:00.000Z',
    dbNow: '2026-12-01T10:00:00.000Z',
    leaseExpiresAt: '2026-12-01T10:00:25.000Z',
    claimExpiresAt: '2026-12-01T10:15:00.000Z',
    dispatchDeadlineAt: '2026-12-01T10:00:25.000Z',
    remainingBudgetMs: 25_000,
    idempotencyKey: 'claim-1-attempt-1',
  };

  it('bounds HTTP timeout conservatively and refuses send at expiry or lease loss', () => {
    const ok = evaluateClaimCheckPreSendGuard({
      grant: baseGrant,
      expectedTuple: { claimId: UUID_A, attemptNumber: 1, leaseEpoch: 2, dispatchAttemptId: UUID_C },
      localLease: { owned: true, remainingLocalLeaseMs: 12_000 },
      grantRequestMonoMs: 1_000,
      currentMonoMs: 2_500,
      configuredHttpTimeoutMs: 20_000,
    });
    expect(ok.canCallProvider).toBe(true);
    expect(ok.httpTimeoutMs).toBe(11_000);
    expect(ok.regrantAllowed).toBe(false);
    expect(ok.extendTtlAllowed).toBe(false);

    // Worker paused past lease deadline -> 0 provider calls, no regrant, no TTL extension
    const pausedPastDeadline = evaluateClaimCheckPreSendGuard({
      grant: baseGrant,
      expectedTuple: { claimId: UUID_A, attemptNumber: 1, leaseEpoch: 2, dispatchAttemptId: UUID_C },
      localLease: { owned: true, remainingLocalLeaseMs: 20_000 },
      grantRequestMonoMs: 1_000,
      currentMonoMs: 26_000,
      configuredHttpTimeoutMs: 10_000,
    });
    expect(pausedPastDeadline.canCallProvider).toBe(false);
    expect(pausedPastDeadline.providerCallInitiated).toBe(false);
    expect(pausedPastDeadline.recoveryRoute).toBe('LEASE_LOST_RECOVERY');
    expect(pausedPastDeadline.canRecordNewOutcome).toBe(false);

    const claimExpired = evaluateClaimCheckPreSendGuard({
      grant: { ...baseGrant, claimExpiresAt: '2026-12-01T10:00:02.000Z' },
      expectedTuple: { claimId: UUID_A, attemptNumber: 1, leaseEpoch: 2, dispatchAttemptId: UUID_C },
      localLease: { owned: true, remainingLocalLeaseMs: 20_000 },
      grantRequestMonoMs: 1_000,
      currentMonoMs: 3_000,
      configuredHttpTimeoutMs: 10_000,
    });
    expect(claimExpired.canCallProvider).toBe(false);
    expect(claimExpired.recoveryRoute).toBe('ABORT_CLAIM_EXPIRED_NO_EXTEND');
  });

  it('preserves scheduling metadata on v2 errors and distinguishes k<5 vs k=5 and v1 409', () => {
    const held = classifyClaimCheckV2ErrorResponse(409, {
      success: false,
      code: 'LEASE_ALREADY_HELD',
      message: 'Lease held',
      leaseExpiresAt: '2026-12-01T10:00:30.000Z',
    });
    expect(planClaimCheckV2PostClassifyAction(held)).toMatchObject({
      callProviderNow: false,
      nextStep: 'WAIT_LEASE_EXPIRY',
      scheduledAt: '2026-12-01T10:00:30.000Z',
      opensTurn6: false,
      jobCancelled: false,
    });

    const backoff = classifyClaimCheckV2ErrorResponse(409, {
      success: false,
      code: 'RETRY_BACKOFF_NOT_ELIGIBLE',
      message: 'Too early',
      retryEligibleAt: '2026-12-01T10:02:00.000Z',
      nextAttemptNumber: 3,
    });
    expect(planClaimCheckV2PostClassifyAction(backoff)).toMatchObject({
      nextStep: 'WAIT_RETRY_BACKOFF',
      scheduledAttemptNumber: 3,
      scheduledAt: '2026-12-01T10:02:00.000Z',
    });

    const kLessThan5 = classifyClaimCheckV2ErrorResponse(409, {
      success: false,
      code: 'TURN_DISPATCH_ALREADY_STARTED',
      message: 'Started',
      attemptNumber: 4,
      nextAttemptNumber: 5,
      retryEligibleAt: '2026-12-01T10:04:00.000Z',
    });
    expect(planClaimCheckV2PostClassifyAction(kLessThan5)).toMatchObject({
      nextStep: 'WAIT_RETRY_BACKOFF',
      scheduledAttemptNumber: 5,
      opensTurn6: false,
    });

    const k5Cap = classifyClaimCheckV2ErrorResponse(409, {
      success: false,
      code: 'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED',
      message: 'Cap reached',
      attemptNumber: EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS,
      reconciliationOnly: true,
      nextAttemptNumber: null,
    });
    expect(planClaimCheckV2PostClassifyAction(k5Cap)).toMatchObject({
      nextStep: 'WAIT_PASSIVE_WEBHOOK_AT_CAP',
      scheduledAttemptNumber: null,
      opensTurn6: false,
      jobCancelled: false,
    });

    const stale = classifyClaimCheckV2ErrorResponse(409, {
      success: false,
      code: 'STALE_WORKER_LEASE',
      message: 'Stale lease',
    });
    expect(planClaimCheckV2PostClassifyAction(stale).nextStep).toBe('STOP_STALE_WORKER');

    const v1Denied = classifyClaimCheckV2ErrorResponse(409, {
      deliver: false,
      reasonCode: 'SUPERSEDED',
    });
    // Wait: v1 non-404/410 denied returns RETRYABLE_ERROR in classifier unless 404/410; check missing metadata 409:
    expect(v1Denied.action).toBe('RETRYABLE_ERROR');
    const v1Gone = classifyClaimCheckV2ErrorResponse(410, { deliver: false, reasonCode: 'EXPIRED' });
    expect(planClaimCheckV2PostClassifyAction(v1Gone).jobCancelled).toBe(true);

    const malformedV2 = classifyClaimCheckV2ErrorResponse(409, {
      success: false,
      code: 'TURN_DISPATCH_ALREADY_STARTED',
      message: 'Missing fields',
    });
    expect(planClaimCheckV2PostClassifyAction(malformedV2)).toMatchObject({
      nextStep: 'PARK_SAFE_METADATA_ERROR',
      opensTurn6: false,
      jobCancelled: false,
    });
  });
});

describe('R4a/R4b Email Change snapshot TTL gating and session scoping', () => {
  function baseEmailState(overrides: Partial<EmailChangeClientState> = {}): EmailChangeClientState {
    return {
      userId: UUID_A,
      sessionId: UUID_B,
      activeRequest: null,
      appliedMutationGen: 0,
      latestServerRevision: null,
      latestServerObservedAtMs: null,
      latestAppliedNowMs: null,
      latestInitiateSeq: 0,
      terminalRequestIds: [],
      ...overrides,
    };
  }

  function makeProfileSnapshot(pending: PendingEmailChangeView | null, rev: number, observedAt: string): CustomerProfileView {
    return {
      userId: UUID_A,
      name: 'Lan',
      email: 'lan@example.com',
      emailVerified: true,
      phoneNumber: '+84912345678',
      dateOfBirth: '1999-01-01',
      gender: 'FEMALE',
      accountStatus: 'ACTIVE',
      passwordUpdatedAt: '2026-12-01T08:00:00.000Z',
      passwordCompromised: false,
      version: 1,
      emailChangeRevision: rev,
      observedAt,
      session: {
        id: UUID_B,
        mode: 'STANDARD',
        expiresAt: '2026-12-01T12:00:00.000Z',
        absoluteExpiresAt: '2026-12-02T12:00:00.000Z',
      },
      pendingEmailChange: pending,
    };
  }

  it('R4a probe (a): blocks newer-revision snapshot Y at exact expiresAt', () => {
    const expiredY = makePendingEmailChange({ requestId: UUID_D, expiresAt: '2026-12-01T10:15:00.000Z' });
    const res = applyEmailChangeCurrentSyncOutcome(
      baseEmailState({ latestServerRevision: 1 }),
      { kind: 'current', userId: UUID_A, sessionId: UUID_B },
      {
        userId: UUID_A,
        sessionId: UUID_B,
        emailChangeRevision: 2,
        observedAt: '2026-12-01T10:15:00.000Z',
        pendingRequest: expiredY,
      },
      Date.parse('2026-12-01T10:15:00.000Z')
    );

    expect(res.applied).toBe(false);
    expect(res.ignoredReason).toBe('STALE_EXPIRED_SNAPSHOT');
    expect(res.state.activeRequest).toBeNull();
    expect(res.state.latestServerRevision).toBe(2);
  });

  it('R4a probe (b): blocks delayed Y after post-expiry null at same revision without falsely marking Y terminal', () => {
    const afterExpiryNull = applyEmailChangeCurrentSyncOutcome(
      baseEmailState(),
      { kind: 'profile', userId: UUID_A, sessionId: UUID_B },
      toEmailChangeSyncFromProfile(makeProfileSnapshot(null, 5, '2026-12-01T10:15:01.000Z')),
      Date.parse('2026-12-01T10:15:01.000Z')
    );
    expect(afterExpiryNull.applied).toBe(true);
    expect(afterExpiryNull.state.activeRequest).toBeNull();
    expect(afterExpiryNull.state.terminalRequestIds).toEqual([]);

    const delayedSameRevY = makePendingEmailChange({
      requestId: UUID_D,
      expiresAt: '2026-12-01T10:15:00.000Z',
    });
    const blocked = applyEmailChangeCurrentSyncOutcome(
      afterExpiryNull.state,
      { kind: 'current', userId: UUID_A, sessionId: UUID_B },
      {
        userId: UUID_A,
        sessionId: UUID_B,
        emailChangeRevision: 5,
        observedAt: '2026-12-01T10:14:50.000Z',
        pendingRequest: delayedSameRevY,
      },
      // Simulated local clock skew backwards
      Date.parse('2026-12-01T10:14:00.000Z')
    );
    expect(blocked.applied).toBe(false);
    expect(blocked.ignoredReason).toBe('STALE_EXPIRED_SNAPSHOT');
    expect(blocked.state.activeRequest).toBeNull();
  });

  it('R4b: enforces per-(userId, sessionId) isolation and keeps newer stateVersion across initiate/commit races', () => {
    const yV1 = makePendingEmailChange({ requestId: UUID_D, stateVersion: 1, expiresAt: '2026-12-01T10:30:00.000Z' });
    const yV3 = makePendingEmailChange({
      requestId: UUID_D,
      stateVersion: 3,
      oldVerified: true,
      newVerified: true,
      readyToCommit: true,
      status: 'PENDING_VERIFICATION',
      expiresAt: '2026-12-01T10:30:00.000Z',
    });

    const afterVerify = applyEmailChangeRequestOutcome(
      baseEmailState({
        activeRequest: yV1,
        latestServerRevision: 2,
        latestInitiateSeq: 1,
        latestServerObservedAtMs: Date.parse('2026-12-01T10:00:00.000Z'),
        latestAppliedNowMs: Date.parse('2026-12-01T10:00:00.000Z'),
      }),
      { kind: 'verify-otp', userId: UUID_A, sessionId: UUID_B, requestId: UUID_D, commandSeq: 1 },
      {
        kind: 'verify-otp-success',
        response: {
          userId: UUID_A,
          sessionId: UUID_B,
          requestId: UUID_D,
          emailChangeRevision: 4,
          observedAt: '2026-12-01T10:01:00.000Z',
          verifiedSide: 'NEW',
          idempotentSideReplay: false,
          request: yV3,
        },
      },
      Date.parse('2026-12-01T10:01:00.000Z')
    );
    expect(afterVerify.applied).toBe(true);
    expect(afterVerify.state.activeRequest?.stateVersion).toBe(3);

    // Late initiate response from seq 1 rev 2 must not downgrade Y v3
    const lateInitiate = applyInitiateEmailChangeOutcome(
      afterVerify.state,
      { userId: UUID_A, sessionId: UUID_B, initiateSeq: 1, baseRequestId: null },
      {
        kind: 'success',
        response: {
          userId: UUID_A,
          sessionId: UUID_B,
          emailChangeRevision: 2,
          observedAt: '2026-12-01T10:00:00.000Z',
          request: yV1,
          message: 'Created',
        },
      },
      Date.parse('2026-12-01T10:01:02.000Z')
    );
    expect(lateInitiate.applied).toBe(false);
    expect(lateInitiate.ignoredReason).toBe('STALE_SERVER_REVISION');
    expect(lateInitiate.state.activeRequest?.stateVersion).toBe(3);

    // Session E must ignore Session B payloads
    const wrongSession = applyEmailChangeCurrentSyncOutcome(
      baseEmailState({ sessionId: UUID_E }),
      { kind: 'current', userId: UUID_A, sessionId: UUID_E },
      {
        userId: UUID_A,
        sessionId: UUID_B,
        emailChangeRevision: 4,
        observedAt: '2026-12-01T10:01:00.000Z',
        pendingRequest: yV3,
      },
      Date.parse('2026-12-01T10:01:00.000Z')
    );
    expect(wrongSession.applied).toBe(false);
    expect(wrongSession.ignoredReason).toBe('CONTEXT_MISMATCH');
  });
});

describe('R5 Revocation Kafka WAL provenance & activation anchor boundaries', () => {
  const hbEvent = {
    eventId: UUID_A,
    eventType: 'REVOCATION_STREAM_HEARTBEAT' as const,
    eventVersion: 'v1' as const,
    data: {
      heartbeatId: UUID_B,
      sourceEmittedAt: '2026-12-01T10:00:10.000Z',
      latestRevocationSeq: 12,
      earliestRetainedSeq: 1,
    },
  };

  it('requires exact topic + x-cdc-op=c header and never defaults missing provenance to WAL', () => {
    expect(
      decodeRevocationKafkaProvenance({
        topic: REVOCATION_KAFKA_TOPIC,
        headers: { [REVOCATION_CDC_OP_HEADER]: 'c' },
      })
    ).toEqual({ deliveryOrigin: 'WAL', cdcOp: 'c' });

    expect(
      decodeRevocationKafkaProvenance({
        topic: REVOCATION_KAFKA_TOPIC,
        headers: { [REVOCATION_CDC_OP_HEADER]: Buffer.from('r', 'utf8') },
      })
    ).toEqual({ deliveryOrigin: 'SNAPSHOT', cdcOp: 'r', reason: 'SNAPSHOT_READ_NOT_WAL' });

    const parsedWithoutProv = parseRevocationKafkaMessage(JSON.stringify(hbEvent));
    expect(parsedWithoutProv.ok).toBe(true);
    if (parsedWithoutProv.ok) {
      expect(parsedWithoutProv.deliveryOrigin).toBe('UNVERIFIED');
    }
  });

  it('resets heartbeat on activation anchor rotation, rejects pre-anchor/invalid clock, and enforces 15s boundary', () => {
    const anchorMs = Date.parse('2026-12-01T10:00:05.000Z');
    const activation = { activationEpoch: 2, anchorMs };
    let state: RevocationHeartbeatState = { activeSample: null };

    // Valid WAL heartbeat after anchor -> fresh within 15s
    const merged = mergeMonotonicSourceHeartbeat(state, hbEvent, anchorMs + 6_000, {
      activation,
      deliveryOrigin: 'WAL',
    });
    expect(merged.accepted).toBe(true);
    expect(merged.heartbeatFresh).toBe(true);
    state = merged.state;

    // Invalid clock (future > 300s) does not corrupt existing valid sample
    const skewed = mergeMonotonicSourceHeartbeat(
      state,
      {
        ...hbEvent,
        data: { ...hbEvent.data, sourceEmittedAt: '2026-12-01T10:15:00.000Z' },
      },
      Date.parse('2026-12-01T10:00:12.000Z'),
      { activation, deliveryOrigin: 'WAL' }
    );
    expect(skewed.accepted).toBe(false);
    expect(skewed.ignoredReason).toBe('INVALID_TIMESTAMP');
    expect(skewed.state.activeSample?.sourceEmittedAtMs).toBe(Date.parse('2026-12-01T10:00:10.000Z'));

    // Exact 15s boundary fresh, 15s + 1ms stale
    const emittedMs = Date.parse('2026-12-01T10:00:10.000Z');
    expect(
      evaluateRevocationHeartbeatHealth(state, activation, emittedMs + CORE_REVOCATION_HEARTBEAT_STALE_SECONDS * 1000)
        .heartbeatFresh
    ).toBe(true);
    expect(
      evaluateRevocationHeartbeatHealth(
        state,
        activation,
        emittedMs + CORE_REVOCATION_HEARTBEAT_STALE_SECONDS * 1000 + 1
      ).heartbeatFresh
    ).toBe(false);

    // Rotating activation invalidates old stored sample even if < 15s old
    const nextActivation = { activationEpoch: 3, anchorMs: emittedMs + 1_000 };
    const rotated = rotateRevocationActivationEpoch(state, nextActivation);
    expect(rotated.activeSample).toBeNull();
    expect(evaluateRevocationHeartbeatHealth(state, nextActivation, emittedMs + 2_000).heartbeatFresh).toBe(false);
  });
});
