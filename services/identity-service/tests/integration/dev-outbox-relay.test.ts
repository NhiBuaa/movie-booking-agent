import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from '../helpers/environment.ts';
import {
  runDevOutboxRelayCycle,
  type DevOutboxRelayCursorState,
} from '../../scripts/dev-outbox-relay.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';

describe('Finding 5 — dev-outbox-relay keyset cursor pagination, wrap-around retry & restart dedup', () => {
  let env: IsolatedIdentityEnv;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
  }, 60_000);

  afterAll(async () => {
    await env?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await env.pool.query(`TRUNCATE TABLE outbox_events RESTART IDENTITY CASCADE`);
  });

  it('paginates >50 events via lossless PostgreSQL microsecond cursor without starving tail events, retries early failures on wrap-around, and preserves source_event_id dedup on restart', async () => {
    const totalEvents = 65;
    const insertedIds: string[] = [];

    // Seed 65 events inside the 15-minute window using explicit microsecond increments
    // (including events within the same millisecond: +400us vs +900us)
    for (let i = 0; i < totalEvents; i += 1) {
      const eventId = generateUUIDv7();
      insertedIds.push(eventId);
      const offsetMicros = i * 500; // sub-millisecond spacing tests microsecond PG cursor fidelity
      const payload = {
        eventId,
        eventType: 'SECURITY_EMAIL_DISPATCH_REQUESTED',
        eventVersion: 'v1',
        timestamp: new Date().toISOString(),
        data: {
          claimId: crypto.randomUUID(),
          referenceId: crypto.randomUUID(),
          purpose: 'PASSWORD_RESET',
          sourceService: 'IDENTITY',
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      };
      await env.pool.query(
        `INSERT INTO outbox_events (
           id, aggregate_type, aggregate_id, topic, event_type, payload, created_at
         )
         VALUES (
           $1::uuid,
           'CLAIM_CHECK',
           $2::uuid,
           'SECURITY_EMAIL_DISPATCH',
           'SECURITY_EMAIL_DISPATCH_REQUESTED',
           $3::jsonb,
           (clock_timestamp() - interval '2 minutes') + ($4::bigint * interval '1 microsecond')
         )`,
        [eventId, payload.data.claimId, JSON.stringify(payload), offsetMicros]
      );
    }

    const failOnceIds = new Set<string>([insertedIds[1]!, insertedIds[14]!, insertedIds[21]!]);
    const throwNetworkOnceId = insertedIds[21]!;
    const deliveredToNotification = new Map<string, number>();

    const fetchMock: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { eventId: string };
      if (failOnceIds.has(parsed.eventId)) {
        failOnceIds.delete(parsed.eventId);
        if (parsed.eventId === throwNetworkOnceId) {
          throw new Error('ECONNRESET_TRANSIENT');
        }
        return new Response(JSON.stringify({ message: 'Transient 503' }), { status: 503 });
      }
      // Mimics Notification's idempotent UNIQUE(source_event_id) persistence
      deliveredToNotification.set(
        parsed.eventId,
        (deliveredToNotification.get(parsed.eventId) ?? 0) + 1
      );
      return new Response(JSON.stringify({ accepted: true, duplicate: false }), { status: 202 });
    };

    const seenIds = new Set<string>();
    const cursorState: DevOutboxRelayCursorState = { cursor: null };

    // Poll 1: page 1 (50 rows). 3 fail transiently, 47 succeed -> cursor advances past row 50
    const poll1 = await runDevOutboxRelayCycle({
      pool: env.pool,
      ingestUrl: 'http://notification-service:4020/internal/dev/dispatch-events',
      internalServiceKey: 'test_notif_key_at_least_24_chars',
      seenIds,
      cursorState,
      pageSize: 50,
      fetchImpl: fetchMock,
    });
    expect(poll1).toBe(47);
    expect(seenIds.size).toBe(47);
    expect(cursorState.cursor).not.toBeNull();
    expect(cursorState.cursor?.id).toBe(insertedIds[49]);
    // Un-acked rows were NOT marked in seenIds
    expect(seenIds.has(insertedIds[1]!)).toBe(false);
    expect(seenIds.has(insertedIds[14]!)).toBe(false);
    expect(seenIds.has(insertedIds[21]!)).toBe(false);

    // Poll 2: picks up events 51..65 immediately (does NOT starve behind earlier failures!) -> wraps cursor to null
    const poll2 = await runDevOutboxRelayCycle({
      pool: env.pool,
      ingestUrl: 'http://notification-service:4020/internal/dev/dispatch-events',
      internalServiceKey: 'test_notif_key_at_least_24_chars',
      seenIds,
      cursorState,
      pageSize: 50,
      fetchImpl: fetchMock,
    });
    expect(poll2).toBe(15);
    expect(cursorState.cursor).toBeNull();
    for (let i = 50; i < totalEvents; i += 1) {
      expect(seenIds.has(insertedIds[i]!)).toBe(true);
    }

    // Poll 3: wrapped to head of window, skips 47 already-acked rows in page 1 and retries ONLY the 3 failed events
    const poll3 = await runDevOutboxRelayCycle({
      pool: env.pool,
      ingestUrl: 'http://notification-service:4020/internal/dev/dispatch-events',
      internalServiceKey: 'test_notif_key_at_least_24_chars',
      seenIds,
      cursorState,
      pageSize: 50,
      fetchImpl: fetchMock,
    });
    expect(poll3).toBe(3);
    expect(seenIds.size).toBe(totalEvents);
    expect(deliveredToNotification.size).toBe(totalEvents);
    expect(cursorState.cursor).not.toBeNull();

    // Poll 4 finishes tail scan (0 new work) and wraps cursor to null
    const poll4 = await runDevOutboxRelayCycle({
      pool: env.pool,
      ingestUrl: 'http://notification-service:4020/internal/dev/dispatch-events',
      internalServiceKey: 'test_notif_key_at_least_24_chars',
      seenIds,
      cursorState,
      pageSize: 50,
      fetchImpl: fetchMock,
    });
    expect(poll4).toBe(0);
    expect(cursorState.cursor).toBeNull();

    // Simulate relay restart (empty seenIds + reset cursor): all 65 re-relayed across 2 polls,
    // Notification dedup on UNIQUE(source_event_id) still holds exact set of 65 unique event IDs
    const seenAfterRestart = new Set<string>();
    const cursorAfterRestart: DevOutboxRelayCursorState = { cursor: null };
    const uniqueSourceEvents = new Set(deliveredToNotification.keys());
    const restartFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { eventId: string };
      const duplicate = uniqueSourceEvents.has(parsed.eventId);
      uniqueSourceEvents.add(parsed.eventId);
      return new Response(JSON.stringify({ accepted: true, duplicate }), { status: 202 });
    };

    const r1 = await runDevOutboxRelayCycle({
      pool: env.pool,
      ingestUrl: 'http://notification-service:4020/internal/dev/dispatch-events',
      internalServiceKey: 'test_notif_key_at_least_24_chars',
      seenIds: seenAfterRestart,
      cursorState: cursorAfterRestart,
      pageSize: 50,
      fetchImpl: restartFetch,
    });
    const r2 = await runDevOutboxRelayCycle({
      pool: env.pool,
      ingestUrl: 'http://notification-service:4020/internal/dev/dispatch-events',
      internalServiceKey: 'test_notif_key_at_least_24_chars',
      seenIds: seenAfterRestart,
      cursorState: cursorAfterRestart,
      pageSize: 50,
      fetchImpl: restartFetch,
    });
    expect(r1).toBe(50);
    expect(r2).toBe(15);
    expect(uniqueSourceEvents.size).toBe(totalEvents);
    expect(cursorAfterRestart.cursor).toBeNull();
  }, 30_000);
});
