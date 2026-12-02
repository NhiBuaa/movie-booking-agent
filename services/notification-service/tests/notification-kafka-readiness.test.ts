import { Kafka, type Consumer, type ConsumerRunConfig } from 'kafkajs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotificationDb } from '../src/db/client.ts';
import { createNotificationKafkaConsumer } from '../src/kafka-consumer.ts';

describe('Kafka consumer readiness across reconnects', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['commit-ack', 'durable-write', 'partition-reassigned'] as const)('recovers from %s', async (failureAt) => {
    vi.useFakeTimers();
    const topic = 'outbox.event.notification';
    const sessions: Array<{
      emit(event: string, assigned?: number[]): void;
      receive(partition?: number, messageTopic?: string): Promise<void>;
    }> = [];
    const failure = new Error('Synthetic consumer transport failure');
    const brokerOffsets = new Map<string, string>();
    let failCommitAck = failureAt === 'commit-ack';
    let failDurableWrite = failureAt !== 'commit-ack';
    const write = vi.fn(async () => {
      if (failDurableWrite) throw failure;
    });
    const db = {
      insert: () => ({ values: () => ({ onConflictDoNothing: write }) }),
    } as unknown as NotificationDb;

    vi.spyOn(Kafka.prototype, 'consumer').mockImplementation(() => {
      const listeners = new Map<string, (event: { payload: { memberAssignment: Record<string, number[]> } }) => void>();
      let eachMessage: ConsumerRunConfig['eachMessage'];
      const emit = (event: string, assigned = [0, 1]) => listeners.get(event)?.({
        payload: { memberAssignment: { [topic]: assigned } },
      });
      sessions.push({
        emit,
        async receive(partition = 0, messageTopic = topic) {
          await eachMessage!({
            topic: messageTopic, partition,
            message: { key: null, value: null, timestamp: '0', offset: '0', attributes: 0, headers: {} },
            heartbeat: async () => undefined,
            pause: () => () => undefined,
          });
        },
      });
      return {
        events: {
          GROUP_JOIN: 'join', REBALANCING: 'rebalance', DISCONNECT: 'disconnect',
          STOP: 'stop', CRASH: 'crash',
        },
        on: (event: string, listener: (event: { payload: { memberAssignment: Record<string, number[]> } }) => void) =>
          listeners.set(event, listener),
        connect: async () => undefined,
        subscribe: async () => undefined,
        run: async (configuration: ConsumerRunConfig) => { eachMessage = configuration.eachMessage; },
        disconnect: async () => { emit('disconnect'); },
        commitOffsets: async ([{ topic, partition, offset }]: [{ topic: string; partition: number; offset: string }]) => {
          brokerOffsets.set(`${topic}:${partition}`, offset);
          if (failCommitAck) {
            failCommitAck = false;
            throw failure;
          }
        },
      } as unknown as Consumer;
    });

    const runner = createNotificationKafkaConsumer({
      db, topic, brokers: ['127.0.0.1:9092'], clientId: 'readiness-test', groupId: 'readiness-test',
    });
    try {
      await runner.start();
      expect(runner.isReady()).toBe(false);
      sessions[0]!.emit('join');
      expect(runner.isReady()).toBe(true);
      await expect(sessions[0]!.receive()).rejects.toBe(failure);
      expect(runner.isReady()).toBe(false);
      expect(brokerOffsets.get(`${topic}:0`)).toBe(failureAt === 'commit-ack' ? '1' : undefined);

      sessions[0]!.emit('crash');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sessions).toHaveLength(2);
      sessions[1]!.emit('join', failureAt === 'partition-reassigned' ? [1] : [0, 1]);

      if (failureAt === 'commit-ack') {
        // Offset already advanced, so there is no record available to unblock readiness.
        expect(runner.isReady()).toBe(true);
        expect(write).toHaveBeenCalledTimes(1);
      } else if (failureAt === 'partition-reassigned') {
        expect(runner.isReady()).toBe(true);
        expect(brokerOffsets.has(`${topic}:0`)).toBe(false);
      } else {
        expect(runner.isReady()).toBe(false);
        failDurableWrite = false;
        await sessions[1]!.receive(1);
        expect(brokerOffsets.get(`${topic}:1`)).toBe('1');
        expect(runner.isReady()).toBe(false);
        await sessions[1]!.receive(0, 'unexpected.topic');
        expect(brokerOffsets.get('unexpected.topic:0')).toBe('1');
        expect(runner.isReady()).toBe(false);
        sessions[1]!.emit('rebalance');
        sessions[1]!.emit('join');
        expect(runner.isReady()).toBe(false);
        await sessions[1]!.receive();
        expect(brokerOffsets.get(`${topic}:0`)).toBe('1');
        expect(runner.isReady()).toBe(true);
      }
    } finally {
      await runner.stop();
    }
  });
});
