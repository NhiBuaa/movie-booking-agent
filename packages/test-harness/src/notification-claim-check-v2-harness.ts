import { randomUUID } from 'node:crypto';
import {
  InternalClaimCheckAuthorizeSendResponseSchema,
  InternalClaimCheckConsumeV2RequestSchema,
  InternalClaimCheckConsumeV2ResponseSchema,
  InternalClaimCheckReleaseRequestSchema,
  InternalClaimCheckReleaseResponseSchema,
  InternalClaimCheckTurnOutcomeRequestSchema,
  InternalClaimCheckTurnOutcomeResponseSchema,
  OutboxNotificationClaimCheckUnionEventSchema,
  classifyClaimCheckV2ErrorResponse,
  evaluateClaimCheckPreSendGuard,
  planClaimCheckV2PostClassifyAction,
  type ClaimCheckDeliveryTurnStatus,
  type ClaimCheckV2ConsumeClassification,
  type PreSendGuardDecision,
} from '@platform/contracts';

export interface HarnessHttpResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface ClaimCheckTransport {
  consume(payload: unknown): Promise<HarnessHttpResponse>;
  authorizeSend(payload: unknown): Promise<HarnessHttpResponse>;
  release(payload: unknown): Promise<HarnessHttpResponse>;
  turnOutcome(payload: unknown): Promise<HarnessHttpResponse>;
}

export interface FakeResendProviderRequest {
  readonly claimId: string;
  readonly attemptNumber: number;
  readonly idempotencyKey: string;
  readonly dispatchAttemptId: string | null;
  readonly toEmail: string;
  readonly kind: 'A02_V1_OTP' | 'OTP' | 'EMAIL_CHANGE_COMPLETED_NOTICE';
  readonly timeoutMs: number;
  readonly tags?: readonly { readonly name: string; readonly value: string }[];
}

export type FakeResendProviderResult =
  | { readonly outcome: 'SUCCEEDED'; readonly providerMessageId: string; readonly outcomeCode: string }
  | { readonly outcome: 'RETRYABLE_FAILED'; readonly outcomeCode: string }
  | { readonly outcome: 'UNKNOWN_OUTCOME'; readonly outcomeCode: string }
  | { readonly outcome: 'TERMINAL_FAILED'; readonly outcomeCode: string };

export interface FakeResendProvider {
  send(request: FakeResendProviderRequest): Promise<FakeResendProviderResult>;
}

export interface LocalLeaseState {
  owned: boolean;
  remainingLocalLeaseMs: number;
}

export interface ProcessClaimCheckResult {
  readonly protocol: 'v1' | 'v2';
  readonly providerCallsMade: number;
  readonly guardDecision?: PreSendGuardDecision;
  readonly classification?: ClaimCheckV2ConsumeClassification;
  readonly plannedAction?: ReturnType<typeof planClaimCheckV2PostClassifyAction>;
  readonly providerResult?: FakeResendProviderResult;
  readonly recordedTurnStatus?: ClaimCheckDeliveryTurnStatus;
  readonly reconciledExistingDispatch?: boolean;
}

export interface VerifiedResendWebhookEvent {
  readonly eventId: string;
  readonly type: 'email.sent' | 'email.delivered' | 'email.bounced' | 'email.complained';
  readonly providerMessageId: string;
  readonly tags?: Readonly<Record<string, string>>;
}

export interface WebhookCorrelationRecord {
  readonly claimId: string;
  readonly attemptNumber: number;
  readonly dispatchAttemptId: string;
  readonly providerMessageId: string | null;
  status: ClaimCheckDeliveryTurnStatus;
}

/**
 * Harness giả lập Notification Worker hỗ trợ song song `A-02 v1` và `A-04 Claim Check v2` cho Đợt 1 cô lập:
 * - Gọi `consume` (`v1` | `ACQUIRE` | `TAKE_OVER` | `REPLAY_LEASE`), phân loại lỗi `R2b` (`k<5` vs `k=5` vs `STALE_WORKER_LEASE` vs `v1 404/410`).
 * - Chạy `authorize-send` + `evaluateClaimCheckPreSendGuard` ngay trước gọi fake provider (`0` gọi khi hết hạn/mất lease, `0` regrant, `0` gia hạn TTL).
 * - Ghi `/turn-outcome` với `providerCallInitiated` chính xác, hỗ trợ `/release`, và đối chiếu webhook `provider_message_id` / thẻ `cinora_dispatch_intent`.
 */
export class NotificationClaimCheckV2Harness {
  readonly workerId: string;
  private readonly transport: ClaimCheckTransport;
  private readonly provider: FakeResendProvider;
  private readonly monoClock: () => number;
  private readonly configuredHttpTimeoutMs: number;
  private readonly postProcessMarginMs: number;
  private readonly resendCorrelationEnabled: boolean;

  private readonly correlationsByDispatchId = new Map<string, WebhookCorrelationRecord>();
  private readonly dispatchIdByProviderMessageId = new Map<string, string>();
  private readonly processedWebhookEventIds = new Set<string>();

  constructor(options: {
    workerId?: string;
    transport: ClaimCheckTransport;
    provider: FakeResendProvider;
    monoClock: () => number;
    configuredHttpTimeoutMs?: number;
    postProcessMarginMs?: number;
    resendCorrelationEnabled?: boolean;
  }) {
    this.workerId = options.workerId ?? 'notification-worker-1';
    this.transport = options.transport;
    this.provider = options.provider;
    this.monoClock = options.monoClock;
    this.configuredHttpTimeoutMs = options.configuredHttpTimeoutMs ?? 15_000;
    this.postProcessMarginMs = options.postProcessMarginMs ?? 1_000;
    this.resendCorrelationEnabled = options.resendCorrelationEnabled ?? true;
  }

  async processOutboxEvent(
    rawEvent: unknown,
    options: {
      readonly attemptNumber?: number;
      readonly action?: 'ACQUIRE' | 'TAKE_OVER' | 'REPLAY_LEASE';
      readonly acquisitionId?: string;
      readonly replayLease?: { readonly leaseEpoch: number; readonly leaseToken: string };
      readonly dispatchAttemptId?: string;
      readonly localLease?: LocalLeaseState;
      readonly beforePreSendGuard?: () => Promise<void> | void;
      readonly beforeRecordTurnOutcome?: () => Promise<void> | void;
    } = {}
  ): Promise<ProcessClaimCheckResult> {
    const outboxEvent = OutboxNotificationClaimCheckUnionEventSchema.parse(rawEvent);
    const attemptNumber = options.attemptNumber ?? 1;

    const consumePayload =
      outboxEvent.schemaVersion === 1
        ? InternalClaimCheckConsumeV2RequestSchema.parse({
            claimId: outboxEvent.claimId,
            attemptNumber,
          })
        : options.action === 'REPLAY_LEASE'
          ? InternalClaimCheckConsumeV2RequestSchema.parse({
              claimId: outboxEvent.claimId,
              attemptNumber,
              action: 'REPLAY_LEASE',
              workerId: this.workerId,
              leaseEpoch: options.replayLease?.leaseEpoch ?? 1,
              leaseToken: options.replayLease?.leaseToken ?? randomUUID(),
            })
          : InternalClaimCheckConsumeV2RequestSchema.parse({
              claimId: outboxEvent.claimId,
              attemptNumber,
              action: options.action ?? 'ACQUIRE',
              workerId: this.workerId,
              acquisitionId: options.acquisitionId ?? randomUUID(),
            });

    const consumeRes = await this.transport.consume(consumePayload);
    if (consumeRes.status < 200 || consumeRes.status >= 300) {
      const classification = classifyClaimCheckV2ErrorResponse(consumeRes.status, consumeRes.body);
      const plannedAction = planClaimCheckV2PostClassifyAction(classification);
      return {
        protocol: outboxEvent.schemaVersion === 1 ? 'v1' : 'v2',
        providerCallsMade: 0,
        classification,
        plannedAction,
      };
    }

    const ready = InternalClaimCheckConsumeV2ResponseSchema.parse(consumeRes.body);
    if (!ready.deliver) {
      const classification = classifyClaimCheckV2ErrorResponse(consumeRes.status, ready);
      const plannedAction = planClaimCheckV2PostClassifyAction(classification);
      return {
        protocol: outboxEvent.schemaVersion === 1 ? 'v1' : 'v2',
        providerCallsMade: 0,
        classification,
        plannedAction,
      };
    }

    if (!('schemaVersion' in ready)) {
      const providerResult = await this.provider.send({
        claimId: outboxEvent.claimId,
        attemptNumber,
        idempotencyKey: `a02-v1:${outboxEvent.claimId}:${attemptNumber}`,
        dispatchAttemptId: null,
        toEmail: ready.toEmail,
        kind: 'A02_V1_OTP',
        timeoutMs: this.configuredHttpTimeoutMs,
      });
      return {
        protocol: 'v1',
        providerCallsMade: 1,
        providerResult,
      };
    }

    const dispatchAttemptId = options.dispatchAttemptId ?? randomUUID();
    const grantRequestMonoMs = this.monoClock();
    const authorizeRes = await this.transport.authorizeSend({
      claimId: outboxEvent.claimId,
      attemptNumber,
      workerId: this.workerId,
      leaseEpoch: ready.leaseEpoch,
      leaseToken: ready.leaseToken,
      dispatchAttemptId,
    });

    if (authorizeRes.status < 200 || authorizeRes.status >= 300) {
      const classification = classifyClaimCheckV2ErrorResponse(authorizeRes.status, authorizeRes.body);
      const plannedAction = planClaimCheckV2PostClassifyAction(classification);
      return {
        protocol: 'v2',
        providerCallsMade: 0,
        classification,
        plannedAction,
      };
    }

    const parsedGrant = InternalClaimCheckAuthorizeSendResponseSchema.parse(authorizeRes.body);
    if (!parsedGrant.authorizedToSend) {
      return {
        protocol: 'v2',
        providerCallsMade: 0,
        reconciledExistingDispatch: true,
        recordedTurnStatus: parsedGrant.reconciliation.turnStatus,
      };
    }

    this.correlationsByDispatchId.set(parsedGrant.dispatchAttemptId, {
      claimId: parsedGrant.claimId,
      attemptNumber: parsedGrant.attemptNumber,
      dispatchAttemptId: parsedGrant.dispatchAttemptId,
      providerMessageId: null,
      status: 'IN_FLIGHT',
    });

    const localLease: LocalLeaseState = options.localLease ?? {
      owned: true,
      remainingLocalLeaseMs: Math.max(0, parsedGrant.remainingBudgetMs),
    };

    if (options.beforePreSendGuard) {
      await options.beforePreSendGuard();
    }

    const guardDecision = evaluateClaimCheckPreSendGuard({
      grant: parsedGrant,
      expectedTuple: {
        claimId: outboxEvent.claimId,
        attemptNumber,
        leaseEpoch: ready.leaseEpoch,
        dispatchAttemptId,
      },
      localLease,
      grantRequestMonoMs,
      currentMonoMs: this.monoClock(),
      configuredHttpTimeoutMs: this.configuredHttpTimeoutMs,
      postProcessMarginMs: this.postProcessMarginMs,
    });

    if (!guardDecision.canCallProvider) {
      if (guardDecision.canRecordNewOutcome && localLease.owned) {
        const outcomeStatus =
          guardDecision.recoveryRoute === 'ABORT_CLAIM_EXPIRED_NO_EXTEND' ? 'TERMINAL_FAILED' : 'RETRYABLE_FAILED';
        const outcomeBody = InternalClaimCheckTurnOutcomeRequestSchema.parse({
          claimId: parsedGrant.claimId,
          attemptNumber: parsedGrant.attemptNumber,
          workerId: this.workerId,
          leaseEpoch: parsedGrant.leaseEpoch,
          leaseToken: ready.leaseToken,
          dispatchAttemptId: parsedGrant.dispatchAttemptId,
          providerCallInitiated: false,
          outcome: outcomeStatus,
          outcomeCode: guardDecision.recoveryRoute,
        });
        const outcomeRes = await this.transport.turnOutcome(outcomeBody);
        if (outcomeRes.status >= 200 && outcomeRes.status < 300) {
          const parsedOutcome = InternalClaimCheckTurnOutcomeResponseSchema.parse(outcomeRes.body);
          this.updateCorrelationStatus(parsedGrant.dispatchAttemptId, parsedOutcome.turnStatus, null);
          return {
            protocol: 'v2',
            providerCallsMade: 0,
            guardDecision,
            recordedTurnStatus: parsedOutcome.turnStatus,
          };
        }
      }
      return {
        protocol: 'v2',
        providerCallsMade: 0,
        guardDecision,
      };
    }

    const tags = this.resendCorrelationEnabled
      ? [{ name: 'cinora_dispatch_intent', value: parsedGrant.dispatchAttemptId }]
      : undefined;

    const providerResult = await this.provider.send({
      claimId: parsedGrant.claimId,
      attemptNumber: parsedGrant.attemptNumber,
      idempotencyKey: parsedGrant.idempotencyKey,
      dispatchAttemptId: parsedGrant.dispatchAttemptId,
      toEmail: ready.toEmail,
      kind: ready.kind,
      timeoutMs: guardDecision.httpTimeoutMs,
      tags,
    });

    if (options.beforeRecordTurnOutcome) {
      await options.beforeRecordTurnOutcome();
    }

    if (!localLease.owned) {
      return {
        protocol: 'v2',
        providerCallsMade: 1,
        guardDecision,
        providerResult,
      };
    }

    const providerMessageId = providerResult.outcome === 'SUCCEEDED' ? providerResult.providerMessageId : null;
    if (providerMessageId) {
      this.dispatchIdByProviderMessageId.set(providerMessageId, parsedGrant.dispatchAttemptId);
      const record = this.correlationsByDispatchId.get(parsedGrant.dispatchAttemptId);
      if (record) {
        this.correlationsByDispatchId.set(parsedGrant.dispatchAttemptId, { ...record, providerMessageId });
      }
    }

    const outcomeBody = InternalClaimCheckTurnOutcomeRequestSchema.parse({
      claimId: parsedGrant.claimId,
      attemptNumber: parsedGrant.attemptNumber,
      workerId: this.workerId,
      leaseEpoch: parsedGrant.leaseEpoch,
      leaseToken: ready.leaseToken,
      dispatchAttemptId: parsedGrant.dispatchAttemptId,
      providerCallInitiated: true,
      outcome: providerResult.outcome,
      outcomeCode: providerResult.outcomeCode,
      providerMessageId,
    });
    const outcomeRes = await this.transport.turnOutcome(outcomeBody);
    if (outcomeRes.status < 200 || outcomeRes.status >= 300) {
      const classification = classifyClaimCheckV2ErrorResponse(outcomeRes.status, outcomeRes.body);
      return {
        protocol: 'v2',
        providerCallsMade: 1,
        guardDecision,
        providerResult,
        classification,
      };
    }

    const parsedOutcome = InternalClaimCheckTurnOutcomeResponseSchema.parse(outcomeRes.body);
    this.updateCorrelationStatus(parsedGrant.dispatchAttemptId, parsedOutcome.turnStatus, providerMessageId);

    return {
      protocol: 'v2',
      providerCallsMade: 1,
      guardDecision,
      providerResult,
      recordedTurnStatus: parsedOutcome.turnStatus,
    };
  }

  async releaseLease(input: {
    readonly claimId: string;
    readonly attemptNumber: number;
    readonly leaseEpoch: number;
    readonly leaseToken: string;
  }) {
    const req = InternalClaimCheckReleaseRequestSchema.parse({
      claimId: input.claimId,
      attemptNumber: input.attemptNumber,
      workerId: this.workerId,
      leaseEpoch: input.leaseEpoch,
      leaseToken: input.leaseToken,
    });
    const res = await this.transport.release(req);
    if (res.status < 200 || res.status >= 300) {
      return {
        released: false as const,
        classification: classifyClaimCheckV2ErrorResponse(res.status, res.body),
      };
    }
    return {
      released: true as const,
      response: InternalClaimCheckReleaseResponseSchema.parse(res.body),
    };
  }

  handleVerifiedWebhook(event: VerifiedResendWebhookEvent): {
    readonly correlated: boolean;
    readonly duplicateIgnored: boolean;
    readonly resultingStatus: ClaimCheckDeliveryTurnStatus | null;
    readonly nextAttemptTriggered: false;
  } {
    if (this.processedWebhookEventIds.has(event.eventId)) {
      const existingId =
        this.dispatchIdByProviderMessageId.get(event.providerMessageId) ??
        (this.resendCorrelationEnabled ? event.tags?.cinora_dispatch_intent : undefined);
      const existing = existingId ? this.correlationsByDispatchId.get(existingId) : undefined;
      return {
        correlated: existing !== undefined,
        duplicateIgnored: true,
        resultingStatus: existing?.status ?? null,
        nextAttemptTriggered: false,
      };
    }

    const matchedDispatchId =
      this.dispatchIdByProviderMessageId.get(event.providerMessageId) ??
      (this.resendCorrelationEnabled ? event.tags?.cinora_dispatch_intent : undefined);

    if (!matchedDispatchId || !this.correlationsByDispatchId.has(matchedDispatchId)) {
      return {
        correlated: false,
        duplicateIgnored: false,
        resultingStatus: 'UNKNOWN_OUTCOME',
        nextAttemptTriggered: false,
      };
    }

    this.processedWebhookEventIds.add(event.eventId);
    this.dispatchIdByProviderMessageId.set(event.providerMessageId, matchedDispatchId);
    const nextStatus: ClaimCheckDeliveryTurnStatus =
      event.type === 'email.sent' || event.type === 'email.delivered' ? 'SUCCEEDED' : 'TERMINAL_FAILED';
    this.updateCorrelationStatus(matchedDispatchId, nextStatus, event.providerMessageId);

    return {
      correlated: true,
      duplicateIgnored: false,
      resultingStatus: nextStatus,
      nextAttemptTriggered: false,
    };
  }

  getCorrelationRecord(dispatchAttemptId: string): WebhookCorrelationRecord | undefined {
    const rec = this.correlationsByDispatchId.get(dispatchAttemptId);
    return rec ? { ...rec } : undefined;
  }

  private updateCorrelationStatus(
    dispatchAttemptId: string,
    status: ClaimCheckDeliveryTurnStatus,
    providerMessageId: string | null
  ): void {
    const existing = this.correlationsByDispatchId.get(dispatchAttemptId);
    if (!existing) {
      return;
    }
    this.correlationsByDispatchId.set(dispatchAttemptId, {
      ...existing,
      status,
      providerMessageId: providerMessageId ?? existing.providerMessageId,
    });
  }
}
