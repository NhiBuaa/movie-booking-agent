import {
  InternalRevocationAckRequestSchema,
  InternalRevocationAckResponseSchema,
  InternalRevocationBatchResponseSchema,
  InternalRevocationWatermarkResponseSchema,
  REVOCATION_KAFKA_TOPIC,
  RevocationHistoryPrunedErrorSchema,
  evaluateRevocationHeartbeatHealth,
  mergeMonotonicSourceHeartbeat,
  parseRevocationKafkaMessage,
  rotateRevocationActivationEpoch,
  type IdentityRevocationStreamEvent,
  type RevocationActivationContext,
  type RevocationHeartbeatState,
} from '@platform/contracts';

export type CoreRevocationHealthState = 'HEALTHY' | 'DEGRADED_SYNCING';

export interface RevocationSinceResult {
  readonly status: 200 | 410;
  readonly body: unknown;
}

export interface RevocationSyncTransport {
  getWatermark(): Promise<unknown>;
  fetchSince(afterSeq: number, limit: number): Promise<RevocationSinceResult>;
  postAck(request: { consumerId: string; ackedContiguousSeq: number }): Promise<unknown>;
  reseedBaseline?(): Promise<{ latestRevocationSeq: number; serverTime: string }>;
}

export interface CoreRevocationSyncStateSnapshot {
  readonly consumerId: string;
  readonly health: CoreRevocationHealthState;
  readonly lastContiguousSeq: number;
  readonly lastAckedSeq: number;
  readonly knownWatermarkSeq: number;
  readonly activation: RevocationActivationContext | null;
  readonly hasPendingGap: boolean;
  readonly reseedCount: number;
  readonly appliedEventIds: readonly string[];
  readonly heartbeatFresh: boolean;
}

/**
 * Harness mức hợp đồng cho luồng đồng bộ thu hồi Cinema Core (008 + R5):
 * - Bù qua `/since`, phát hiện `410 REVOCATION_HISTORY_PRUNED` để reseed + xoay anchor/epoch.
 * - Ghi bền `POST /ack` đơn điệu trước khi chốt `anchorMs`.
 * - Chỉ chuyển `HEALTHY` khi đủ 4 cổng, trong đó bắt buộc có `REVOCATION_STREAM_HEARTBEAT` qua WAL `x-cdc-op = c` sau anchor và trong hạn 15s.
 */
export class CoreRevocationSyncHarness {
  readonly consumerId: string;
  readonly expectedTopic: string;
  private readonly transport: RevocationSyncTransport;

  private health: CoreRevocationHealthState = 'DEGRADED_SYNCING';
  private lastContiguousSeq = 0;
  private lastAckedSeq = 0;
  private knownWatermarkSeq = 0;
  private currentActivationEpoch = 0;
  private activation: RevocationActivationContext | null = null;
  private heartbeatState: RevocationHeartbeatState = { activeSample: null };
  private initialCatchUpComplete = false;
  private hasPendingGap = false;
  private reseedCount = 0;

  private readonly seenEventIds = new Set<string>();
  private readonly appliedEventIds: string[] = [];
  private readonly revokedUserEpochByUserId = new Map<string, number>();
  private readonly revokedSessionIds = new Set<string>();

  constructor(options: {
    consumerId?: string;
    expectedTopic?: string;
    transport: RevocationSyncTransport;
    initialLastContiguousSeq?: number;
  }) {
    this.consumerId = options.consumerId ?? 'cinema-core-primary';
    this.expectedTopic = options.expectedTopic ?? REVOCATION_KAFKA_TOPIC;
    this.transport = options.transport;
    this.lastContiguousSeq = options.initialLastContiguousSeq ?? 0;
  }

  async syncFromAuthoritativeSource(nowMs: number, pageLimit = 100): Promise<CoreRevocationSyncStateSnapshot> {
    this.health = 'DEGRADED_SYNCING';
    this.currentActivationEpoch += 1;
    this.heartbeatState = rotateRevocationActivationEpoch(this.heartbeatState, {
      activationEpoch: this.currentActivationEpoch,
      anchorMs: Math.max(1, nowMs),
      expectedTopic: this.expectedTopic,
    });
    this.activation = null;

    const rawWatermark = await this.transport.getWatermark();
    const watermark = InternalRevocationWatermarkResponseSchema.parse(rawWatermark);
    this.knownWatermarkSeq = Math.max(this.knownWatermarkSeq, watermark.latestRevocationSeq);

    while (this.lastContiguousSeq < this.knownWatermarkSeq) {
      const sinceRes = await this.transport.fetchSince(this.lastContiguousSeq, pageLimit);
      if (sinceRes.status === 410) {
        const pruned = RevocationHistoryPrunedErrorSchema.parse(sinceRes.body);
        if (!pruned.reseedRequired) {
          throw new Error('Expected reseedRequired: true on 410 REVOCATION_HISTORY_PRUNED.');
        }
        await this.performReseed(nowMs);
        break;
      }

      const batch = InternalRevocationBatchResponseSchema.parse(sinceRes.body);
      this.knownWatermarkSeq = Math.max(this.knownWatermarkSeq, batch.latestRevocationSeq);

      if (batch.events.length === 0) {
        break;
      }

      let progressed = false;
      for (const evt of batch.events) {
        const seq = evt.data.revocationSeq;
        if (!Number.isInteger(seq) || seq <= 0) {
          throw new Error('/since returned event without valid positive revocationSeq.');
        }
        if (seq > this.lastContiguousSeq + 1) {
          this.hasPendingGap = true;
          return this.evaluateHealth(nowMs);
        }
        this.applyRevocationEvent(evt);
        if (seq === this.lastContiguousSeq + 1) {
          this.lastContiguousSeq = seq;
          progressed = true;
        }
      }

      if (!progressed && this.lastContiguousSeq < batch.latestRevocationSeq) {
        break;
      }
    }

    const ackPayload = InternalRevocationAckRequestSchema.parse({
      consumerId: this.consumerId,
      ackedContiguousSeq: this.lastContiguousSeq,
    });
    const rawAck = await this.transport.postAck(ackPayload);
    const ack = InternalRevocationAckResponseSchema.parse(rawAck);

    this.lastAckedSeq = Math.max(this.lastAckedSeq, ack.lastAckedContiguousSeq);
    this.knownWatermarkSeq = Math.max(this.knownWatermarkSeq, ack.committedLastSeq);
    this.hasPendingGap = this.lastContiguousSeq < this.knownWatermarkSeq;
    this.initialCatchUpComplete = !this.hasPendingGap;

    const anchorMs = Date.parse(ack.serverTime);
    this.currentActivationEpoch += 1;
    const nextActivation: RevocationActivationContext = {
      activationEpoch: this.currentActivationEpoch,
      anchorMs,
      expectedTopic: this.expectedTopic,
    };
    this.activation = nextActivation;
    this.heartbeatState = rotateRevocationActivationEpoch(this.heartbeatState, nextActivation);

    return this.evaluateHealth(nowMs);
  }

  ingestKafkaMessage(
    rawValue: string,
    provenance: { readonly topic: string; readonly headers?: Readonly<Record<string, unknown>> } | undefined,
    nowMs: number
  ): CoreRevocationSyncStateSnapshot {
    const parsed = parseRevocationKafkaMessage(rawValue, provenance ? { ...provenance, expectedTopic: this.expectedTopic } : undefined);
    if (!parsed.ok) {
      this.health = 'DEGRADED_SYNCING';
      return this.evaluateHealth(nowMs);
    }

    const evt = parsed.event;
    if (evt.eventType === 'REVOCATION_STREAM_HEARTBEAT') {
      this.knownWatermarkSeq = Math.max(this.knownWatermarkSeq, evt.data.latestRevocationSeq);
      const merged = mergeMonotonicSourceHeartbeat(this.heartbeatState, evt, nowMs, {
        activation: this.activation,
        deliveryOrigin: parsed.deliveryOrigin,
      });
      this.heartbeatState = merged.state;
      return this.evaluateHealth(nowMs);
    }

    const seq = evt.data.revocationSeq;
    this.knownWatermarkSeq = Math.max(this.knownWatermarkSeq, seq);
    if (seq > this.lastContiguousSeq + 1) {
      this.hasPendingGap = true;
      this.health = 'DEGRADED_SYNCING';
      return this.evaluateHealth(nowMs);
    }

    this.applyRevocationEvent(evt);
    if (seq === this.lastContiguousSeq + 1) {
      this.lastContiguousSeq = seq;
    }
    return this.evaluateHealth(nowMs);
  }

  evaluateHealth(nowMs: number): CoreRevocationSyncStateSnapshot {
    const evaluated = evaluateRevocationHeartbeatHealth(this.heartbeatState, this.activation, nowMs);
    this.heartbeatState = evaluated.state;

    const allFourGatesSatisfied =
      this.initialCatchUpComplete &&
      !this.hasPendingGap &&
      this.activation !== null &&
      this.lastAckedSeq >= this.lastContiguousSeq &&
      evaluated.heartbeatFresh;

    this.health = allFourGatesSatisfied ? 'HEALTHY' : 'DEGRADED_SYNCING';
    return this.getSnapshot(evaluated.heartbeatFresh);
  }

  isSessionTokenRejected(userId: string, sessionId: string, sessionEpoch: number): boolean {
    if (this.revokedSessionIds.has(sessionId)) {
      return true;
    }
    const minValidEpoch = this.revokedUserEpochByUserId.get(userId);
    return minValidEpoch !== undefined && sessionEpoch < minValidEpoch;
  }

  private async performReseed(nowMs: number): Promise<void> {
    this.reseedCount += 1;
    const baseline = this.transport.reseedBaseline
      ? await this.transport.reseedBaseline()
      : (() => {
          throw new Error('410 REVOCATION_HISTORY_PRUNED encountered without reseedBaseline handler.');
        })();

    this.lastContiguousSeq = Math.max(this.lastContiguousSeq, baseline.latestRevocationSeq);
    this.knownWatermarkSeq = Math.max(this.knownWatermarkSeq, baseline.latestRevocationSeq);
    this.hasPendingGap = false;
    this.initialCatchUpComplete = true;

    this.currentActivationEpoch += 1;
    const nextActivation: RevocationActivationContext = {
      activationEpoch: this.currentActivationEpoch,
      anchorMs: Math.max(Date.parse(baseline.serverTime), nowMs),
      expectedTopic: this.expectedTopic,
    };
    this.activation = nextActivation;
    this.heartbeatState = rotateRevocationActivationEpoch(this.heartbeatState, nextActivation);
  }

  private applyRevocationEvent(evt: IdentityRevocationStreamEvent): void {
    if (!this.seenEventIds.has(evt.eventId)) {
      this.seenEventIds.add(evt.eventId);
      this.appliedEventIds.push(evt.eventId);
    }
    if (evt.eventType === 'USER_SESSIONS_REVOKED') {
      const prev = this.revokedUserEpochByUserId.get(evt.data.userId) ?? 0;
      if (evt.data.revokedBeforeEpoch > prev) {
        this.revokedUserEpochByUserId.set(evt.data.userId, evt.data.revokedBeforeEpoch);
      }
      return;
    }
    this.revokedSessionIds.add(evt.data.sessionId);
  }

  private getSnapshot(heartbeatFresh: boolean): CoreRevocationSyncStateSnapshot {
    return {
      consumerId: this.consumerId,
      health: this.health,
      lastContiguousSeq: this.lastContiguousSeq,
      lastAckedSeq: this.lastAckedSeq,
      knownWatermarkSeq: this.knownWatermarkSeq,
      activation: this.activation,
      hasPendingGap: this.hasPendingGap,
      reseedCount: this.reseedCount,
      appliedEventIds: [...this.appliedEventIds],
      heartbeatFresh,
    };
  }
}
