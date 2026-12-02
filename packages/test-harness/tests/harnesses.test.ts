import { describe, expect, it } from 'vitest';
import { REVOCATION_CDC_OP_HEADER, REVOCATION_KAFKA_TOPIC } from '@platform/contracts';
import { CoreRevocationSyncHarness, type RevocationSyncTransport } from '../src/core-revocation-sync-harness.ts';
import {
  NotificationClaimCheckV2Harness,
  type ClaimCheckTransport,
  type FakeResendProvider,
  type FakeResendProviderRequest,
} from '../src/notification-claim-check-v2-harness.ts';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';

describe('CoreRevocationSyncHarness (008 + R5)', () => {
  it('stays DEGRADED_SYNCING until catch-up + ACK + valid WAL heartbeat after anchor <= 15s, and handles 410 reseed', async () => {
    const anchorMs = Date.parse('2026-12-01T10:00:05.000Z');
    let returnPruned = false;
    let ackedSeq = 0;

    const transport: RevocationSyncTransport = {
      async getWatermark() {
        if (returnPruned) {
          return {
            latestRevocationSeq: 5,
            earliestRetainedSeq: 4,
            serverTime: '2026-12-01T10:00:30.000Z',
          };
        }
        return {
          latestRevocationSeq: 2,
          earliestRetainedSeq: 1,
          serverTime: '2026-12-01T10:00:05.000Z',
        };
      },
      async fetchSince(afterSeq) {
        if (returnPruned) {
          return {
            status: 410,
            body: {
              success: false,
              code: 'REVOCATION_HISTORY_PRUNED',
              requestedAfterSeq: afterSeq,
              earliestRetainedSeq: 4,
              reseedRequired: true,
              message: 'Pruned',
            },
          };
        }
        return {
          status: 200,
          body: {
            events: [
              {
                eventId: UUID_1,
                eventType: 'USER_SESSIONS_REVOKED',
                eventVersion: 'v1',
                timestamp: '2026-12-01T10:00:01.000Z',
                data: {
                  userId: UUID_2,
                  reason: 'PASSWORD_CHANGED',
                  revokedBeforeEpoch: 3,
                  revocationSeq: 1,
                  sourceRecordedAt: '2026-12-01T10:00:01.000Z',
                },
              },
              {
                eventId: UUID_3,
                eventType: 'SESSION_SID_REVOKED',
                eventVersion: 'v1',
                timestamp: '2026-12-01T10:00:02.000Z',
                data: {
                  userId: UUID_2,
                  sessionId: UUID_4,
                  reason: 'EMAIL_CHANGE',
                  revocationSeq: 2,
                  sourceRecordedAt: '2026-12-01T10:00:02.000Z',
                  retainUntil: '2026-12-08T10:00:02.000Z',
                },
              },
            ],
            latestRevocationSeq: 2,
            earliestRetainedSeq: 1,
          },
        };
      },
      async postAck(req) {
        ackedSeq = Math.max(ackedSeq, req.ackedContiguousSeq);
        return {
          consumerId: req.consumerId,
          servicePrincipal: 'cinema-core',
          consumerStatus: 'ACTIVE',
          lastAckedContiguousSeq: ackedSeq,
          earliestRetainedSeq: 1,
          committedLastSeq: ackedSeq,
          serverTime: '2026-12-01T10:00:05.000Z',
        };
      },
      async reseedBaseline() {
        return {
          latestRevocationSeq: 5,
          serverTime: '2026-12-01T10:00:30.000Z',
        };
      },
    };

    const harness = new CoreRevocationSyncHarness({ transport });
    const afterSync = await harness.syncFromAuthoritativeSource(anchorMs);
    expect(afterSync.health).toBe('DEGRADED_SYNCING');
    expect(harness.isSessionTokenRejected(UUID_2, UUID_4, 2)).toBe(true);
    expect(harness.isSessionTokenRejected(UUID_2, UUID_5, 2)).toBe(true);
    expect(harness.isSessionTokenRejected(UUID_2, UUID_5, 3)).toBe(false);

    const hbPayload = JSON.stringify({
      eventId: UUID_5,
      eventType: 'REVOCATION_STREAM_HEARTBEAT',
      eventVersion: 'v1',
      data: {
        heartbeatId: UUID_1,
        sourceEmittedAt: '2026-12-01T10:00:06.000Z',
        latestRevocationSeq: 2,
        earliestRetainedSeq: 1,
      },
    });

    // Snapshot read (x-cdc-op=r) MUST NOT mark HEALTHY
    const afterSnapshotHb = harness.ingestKafkaMessage(
      hbPayload,
      { topic: REVOCATION_KAFKA_TOPIC, headers: { [REVOCATION_CDC_OP_HEADER]: 'r' } },
      anchorMs + 2_000
    );
    expect(afterSnapshotHb.health).toBe('DEGRADED_SYNCING');

    // Valid WAL heartbeat (x-cdc-op=c) after anchor -> HEALTHY
    const afterWalHb = harness.ingestKafkaMessage(
      hbPayload,
      { topic: REVOCATION_KAFKA_TOPIC, headers: { [REVOCATION_CDC_OP_HEADER]: 'c' } },
      anchorMs + 2_000
    );
    expect(afterWalHb.health).toBe('HEALTHY');
    expect(afterWalHb.lastContiguousSeq).toBe(2);

    // Beyond 15s -> DEGRADED_SYNCING
    expect(harness.evaluateHealth(Date.parse('2026-12-01T10:00:21.001Z')).health).toBe('DEGRADED_SYNCING');

    // 410 PRUNED reseed resets epoch & stays DEGRADED_SYNCING until new WAL heartbeat
    returnPruned = true;
    const afterReseed = await harness.syncFromAuthoritativeSource(Date.parse('2026-12-01T10:00:30.000Z'));
    expect(afterReseed.reseedCount).toBe(1);
    expect(afterReseed.health).toBe('DEGRADED_SYNCING');
  });
});

describe('NotificationClaimCheckV2Harness (R2a + R2b)', () => {
  const baseV2Outbox = {
    schemaVersion: 2 as const,
    eventId: UUID_1,
    claimId: UUID_2,
    requestId: UUID_3,
    purpose: 'EMAIL_CHANGE_NEW' as const,
    emailVersion: 2,
    issuedAt: '2026-12-01T10:00:00.000Z',
    expiresAt: '2026-12-01T10:15:00.000Z',
  };

  it('bounds provider calls <= 5, refuses paused worker after deadline, correlates webhook tags/providerId', async () => {
    let monoNow = 1_000;
    const sentRequests: FakeResendProviderRequest[] = [];
    const recordedOutcomes: unknown[] = [];

    const transport: ClaimCheckTransport = {
      async consume() {
        return {
          status: 200,
          body: {
            deliver: true,
            schemaVersion: 2,
            kind: 'OTP',
            purpose: 'EMAIL_CHANGE_NEW',
            requestId: UUID_3,
            leaseEpoch: 1,
            leaseToken: UUID_4,
            leaseExpiresAt: '2026-12-01T10:00:25.000Z',
            idempotencyKey: 'claim-2-attempt-1',
            toEmail: 'new@example.com',
            otp: '123456',
            expiresAt: '2026-12-01T10:15:00.000Z',
          },
        };
      },
      async authorizeSend(payload) {
        const req = payload as { dispatchAttemptId: string };
        return {
          status: 200,
          body: {
            authorizedToSend: true,
            alreadyDispatched: false,
            claimId: UUID_2,
            attemptNumber: 1,
            leaseEpoch: 1,
            dispatchAttemptId: req.dispatchAttemptId,
            dispatchStartedAt: '2026-12-01T10:00:00.000Z',
            dbNow: '2026-12-01T10:00:00.000Z',
            leaseExpiresAt: '2026-12-01T10:00:25.000Z',
            claimExpiresAt: '2026-12-01T10:15:00.000Z',
            dispatchDeadlineAt: '2026-12-01T10:00:25.000Z',
            remainingBudgetMs: 25_000,
            idempotencyKey: 'claim-2-attempt-1',
          },
        };
      },
      async release() {
        return {
          status: 200,
          body: {
            released: true,
            alreadyReleasedReplay: false,
            claimId: UUID_2,
            attemptNumber: 1,
            leaseEpoch: 1,
            releasedAt: '2026-12-01T10:00:02.000Z',
          },
        };
      },
      async turnOutcome(payload) {
        recordedOutcomes.push(payload);
        const body = payload as { outcome: 'SUCCEEDED' | 'RETRYABLE_FAILED' | 'UNKNOWN_OUTCOME' | 'TERMINAL_FAILED' };
        return {
          status: 200,
          body: {
            recorded: true,
            alreadyCommittedReplay: false,
            claimId: UUID_2,
            attemptNumber: 1,
            leaseEpoch: 1,
            turnStatus: body.outcome,
            outcomeRecordedAt: '2026-12-01T10:00:03.000Z',
            nextRetryAllowedAt: null,
          },
        };
      },
    };

    const provider: FakeResendProvider = {
      async send(req) {
        sentRequests.push(req);
        return { outcome: 'UNKNOWN_OUTCOME', outcomeCode: 'PROVIDER_TIMEOUT' };
      },
    };

    const harness = new NotificationClaimCheckV2Harness({
      transport,
      provider,
      monoClock: () => monoNow,
    });

    // Case 1: Worker paused past grant deadline -> 0 provider calls!
    const pausedRes = await harness.processOutboxEvent(baseV2Outbox, {
      dispatchAttemptId: UUID_5,
      beforePreSendGuard: () => {
        monoNow += 26_000;
      },
    });
    expect(pausedRes.providerCallsMade).toBe(0);
    expect(pausedRes.guardDecision?.canCallProvider).toBe(false);
    expect(pausedRes.guardDecision?.recoveryRoute).toBe('LEASE_LOST_RECOVERY');
    expect(sentRequests).toHaveLength(0);

    // Case 2: Valid window -> 1 provider call returning UNKNOWN_OUTCOME, then resolved via webhook cinora_dispatch_intent
    const activeRes = await harness.processOutboxEvent(baseV2Outbox, {
      dispatchAttemptId: UUID_5,
    });
    expect(activeRes.providerCallsMade).toBe(1);
    expect(activeRes.recordedTurnStatus).toBe('UNKNOWN_OUTCOME');
    expect(sentRequests[0]?.tags).toEqual([{ name: 'cinora_dispatch_intent', value: UUID_5 }]);

    // Unlinked webhook must keep UNKNOWN_OUTCOME and never trigger turn 6
    const unlinked = harness.handleVerifiedWebhook({
      eventId: 'evt-unlinked',
      type: 'email.delivered',
      providerMessageId: 'msg-unknown',
      tags: { cinora_dispatch_intent: UUID_4 },
    });
    expect(unlinked).toEqual({
      correlated: false,
      duplicateIgnored: false,
      resultingStatus: 'UNKNOWN_OUTCOME',
      nextAttemptTriggered: false,
    });

    // Verified webhook matching cinora_dispatch_intent resolves to SUCCEEDED & ignores replay
    const linked = harness.handleVerifiedWebhook({
      eventId: 'evt-1',
      type: 'email.delivered',
      providerMessageId: 'msg-123',
      tags: { cinora_dispatch_intent: UUID_5 },
    });
    expect(linked).toEqual({
      correlated: true,
      duplicateIgnored: false,
      resultingStatus: 'SUCCEEDED',
      nextAttemptTriggered: false,
    });
    expect(
      harness.handleVerifiedWebhook({
        eventId: 'evt-1',
        type: 'email.delivered',
        providerMessageId: 'msg-123',
      }).duplicateIgnored
    ).toBe(true);
    expect(recordedOutcomes).toHaveLength(1);
  });

  it('classifies v2 409 cap-reached (k=5) to passive reconciliation and protects against turn 6', async () => {
    const provider: FakeResendProvider = {
      async send() {
        throw new Error('Provider must never be called when consume rejects');
      },
    };
    const transport: ClaimCheckTransport = {
      async consume() {
        return {
          status: 409,
          body: {
            success: false,
            code: 'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED',
            message: 'Cap reached',
            attemptNumber: 5,
            reconciliationOnly: true,
            nextAttemptNumber: null,
          },
        };
      },
      async authorizeSend() {
        throw new Error('Unexpected authorizeSend');
      },
      async release() {
        throw new Error('Unexpected release');
      },
      async turnOutcome() {
        throw new Error('Unexpected turnOutcome');
      },
    };

    const harness = new NotificationClaimCheckV2Harness({
      transport,
      provider,
      monoClock: () => 100,
    });
    const res = await harness.processOutboxEvent(baseV2Outbox, { attemptNumber: 5 });
    expect(res.providerCallsMade).toBe(0);
    expect(res.plannedAction).toEqual({
      callProviderNow: false,
      nextStep: 'WAIT_PASSIVE_WEBHOOK_AT_CAP',
      scheduledAttemptNumber: null,
      scheduledAt: null,
      opensTurn6: false,
      jobCancelled: false,
    });
  });
});
