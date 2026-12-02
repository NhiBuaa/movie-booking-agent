import { createHash, randomUUID } from 'node:crypto';
import type { PersonalizationState } from '@platform/contracts';
import type { Redis } from 'ioredis';

const IDLE_TTL_MS = 30 * 60 * 1000;
const ABSOLUTE_TTL_MS = 24 * 60 * 60 * 1000;

export interface GuestLeaseRecord {
  leaseId: string;
  mode: 'ON' | 'OFF';
  status: 'ACTIVE' | 'OFF' | 'EXPIRED' | 'RESET';
  stateRevision: number;
  firstEnabledAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  genres: Record<string, number>;
  cinemas: Record<string, number>;
  formats: Record<string, number>;
  signalCount: number;
  lastOperationId?: string;
  lastOperationDigest?: string;
  recentSignalKeys?: string[];
}

export interface LeaseKvAdapter {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
}

export class InMemoryLeaseKv implements LeaseKvAdapter {
  private readonly store = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async del(key: string): Promise<void> {
    this.store.delete(key);
  }
}

export class RedisLeaseKv implements LeaseKvAdapter {
  private readonly redis: Redis;
  constructor(redis: Redis) {
    this.redis = redis;
  }
  async get(key: string): Promise<string | null> {
    return this.redis.get(key);
  }
  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, value, 'EX', Math.max(1, ttlSeconds));
  }
  async del(key: string): Promise<void> {
    await this.redis.del(key);
  }
}

function guestScopeMarker(leaseId?: string | null): string {
  if (!leaseId) return 'public:default';
  return `guest:${createHash('sha256').update(leaseId).digest('hex').slice(0, 16)}`;
}

function topSorted(scores: Record<string, number>, max = 5): string[] {
  return Object.entries(scores)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([k]) => k);
}

/**
 * Ephemeral Redis guest discovery lease manager.
 * Enforces min(lastActivity + 30m, firstEnabledAt + 24h) immutable 24h ceiling across off/on toggles.
 */
export class GuestLeaseStore {
  private readonly kv: LeaseKvAdapter;
  private readonly prefix: string;

  constructor(kv: LeaseKvAdapter, prefix?: string) {
    this.kv = kv;
    this.prefix = prefix ?? process.env.DISCOVERY_REDIS_GUEST_PREFIX ?? 'd01:guest:';
  }

  private key(leaseId: string): string {
    return `${this.prefix}lease:${leaseId}`;
  }

  private computeIdleExpiry(now: Date, absIso: string): Date {
    const absMs = new Date(absIso).getTime();
    const idleCandidate = now.getTime() + IDLE_TTL_MS;
    return new Date(Math.min(idleCandidate, absMs));
  }

  private isExpired(rec: GuestLeaseRecord, now: Date): boolean {
    const nowMs = now.getTime();
    return (
      nowMs >= new Date(rec.idleExpiresAt).getTime() ||
      nowMs >= new Date(rec.absoluteExpiresAt).getTime()
    );
  }

  private toState(
    rec: GuestLeaseRecord | null,
    opts: { expired?: boolean } = {},
  ): PersonalizationState {
    if (!rec) {
      return {
        scopeType: 'PUBLIC',
        scopeMarker: 'public:default',
        stateRevision: 0,
        mode: 'OFF',
        status: opts.expired ? 'EXPIRED' : 'OFF',
        guestLease: null,
        learnedSummary: {
          preferredGenres: [],
          preferredCinemas: [],
          preferredFormats: [],
          signalCount: 0,
        },
        issues: opts.expired ? ['PERSONALIZATION_EXPIRED'] : [],
      };
    }

    return {
      scopeType: 'GUEST',
      scopeMarker: guestScopeMarker(rec.leaseId),
      stateRevision: rec.stateRevision,
      mode: rec.mode,
      status: rec.status,
      guestLease: {
        active: rec.mode === 'ON' && rec.status === 'ACTIVE',
        firstEnabledAt: rec.firstEnabledAt,
        idleExpiresAt: rec.idleExpiresAt,
        absoluteExpiresAt: rec.absoluteExpiresAt,
      },
      learnedSummary:
        rec.mode === 'ON'
          ? {
              preferredGenres: topSorted(rec.genres),
              preferredCinemas: topSorted(rec.cinemas),
              preferredFormats: topSorted(rec.formats),
              signalCount: rec.signalCount,
            }
          : {
              preferredGenres: [],
              preferredCinemas: [],
              preferredFormats: [],
              signalCount: 0,
            },
      issues: [],
    };
  }

  async getState(
    leaseId?: string | null,
    now: Date = new Date(),
  ): Promise<PersonalizationState> {
    if (!leaseId) return this.toState(null);
    const raw = await this.kv.get(this.key(leaseId));
    if (!raw) return this.toState(null);

    const rec = JSON.parse(raw) as GuestLeaseRecord;
    if (this.isExpired(rec, now)) {
      await this.kv.del(this.key(leaseId));
      return this.toState(null, { expired: true });
    }
    return this.toState(rec);
  }

  async setMode(
    input: {
      leaseId?: string | null;
      mode: 'ON' | 'OFF';
      expectedRevision?: number;
      operationId?: string;
    },
    now: Date = new Date(),
  ): Promise<PersonalizationState & { leaseId?: string }> {
    let rec: GuestLeaseRecord | null = null;
    if (input.leaseId) {
      const raw = await this.kv.get(this.key(input.leaseId));
      if (raw) {
        const parsed = JSON.parse(raw) as GuestLeaseRecord;
        if (!this.isExpired(parsed, now)) {
          rec = parsed;
        } else {
          await this.kv.del(this.key(input.leaseId));
        }
      }
    }

    const digest = `mode:${input.mode}`;
    if (rec && input.operationId && rec.lastOperationId === input.operationId) {
      if (rec.lastOperationDigest === digest) {
        return { ...this.toState(rec), leaseId: rec.leaseId };
      }
      const conflict = new Error('IDEMPOTENCY_OPERATION_CONFLICT') as Error & {
        statusCode?: number;
        code?: string;
      };
      conflict.statusCode = 409;
      conflict.code = 'REVISION_CONFLICT';
      throw conflict;
    }

    const currentRev = rec?.stateRevision ?? 0;
    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRev) {
      const conflict = new Error('REVISION_CONFLICT') as Error & {
        statusCode?: number;
        code?: string;
      };
      conflict.statusCode = 409;
      conflict.code = 'REVISION_CONFLICT';
      throw conflict;
    }

    if (input.mode === 'OFF') {
      if (!rec) {
        return { ...this.toState(null) };
      }
      rec.mode = 'OFF';
      rec.status = 'OFF';
      rec.stateRevision += 1;
      if (input.operationId) {
        rec.lastOperationId = input.operationId;
        rec.lastOperationDigest = digest;
      }
      const ttlMs =
        Math.min(
          new Date(rec.idleExpiresAt).getTime(),
          new Date(rec.absoluteExpiresAt).getTime(),
        ) - now.getTime();
      const ttlSec = Math.ceil(ttlMs / 1000);
      if (ttlSec > 0) {
        await this.kv.set(this.key(rec.leaseId), JSON.stringify(rec), ttlSec);
      }
      return { ...this.toState(rec), leaseId: rec.leaseId };
    }

    if (!rec) {
      const leaseId = `lease_${randomUUID().replace(/-/g, '')}`;
      const absIso = new Date(now.getTime() + ABSOLUTE_TTL_MS).toISOString();
      const idleIso = this.computeIdleExpiry(now, absIso).toISOString();
      rec = {
        leaseId,
        mode: 'ON',
        status: 'ACTIVE',
        stateRevision: 1,
        firstEnabledAt: now.toISOString(),
        idleExpiresAt: idleIso,
        absoluteExpiresAt: absIso,
        genres: {},
        cinemas: {},
        formats: {},
        signalCount: 0,
        ...(input.operationId
          ? { lastOperationId: input.operationId, lastOperationDigest: digest }
          : {}),
      };
    } else {
      rec.mode = 'ON';
      rec.status = 'ACTIVE';
      rec.stateRevision += 1;
      if (input.operationId) {
        rec.lastOperationId = input.operationId;
        rec.lastOperationDigest = digest;
      }
      rec.idleExpiresAt = this.computeIdleExpiry(now, rec.absoluteExpiresAt).toISOString();
    }

    const ttlSec = Math.ceil(
      (new Date(rec.idleExpiresAt).getTime() - now.getTime()) / 1000,
    );
    await this.kv.set(this.key(rec.leaseId), JSON.stringify(rec), Math.max(1, ttlSec));
    return { ...this.toState(rec), leaseId: rec.leaseId };
  }

  async recordSignal(
    leaseId: string,
    signal: {
      signalType: string;
      movieId?: string;
      genre?: string;
      cinemaId?: string;
      format?: string;
      minimizedTopic?: string;
    },
    now: Date = new Date(),
  ): Promise<{ accepted: boolean; reason?: string }> {
    const raw = await this.kv.get(this.key(leaseId));
    if (!raw) return { accepted: false, reason: 'LEASE_NOT_FOUND' };
    const rec = JSON.parse(raw) as GuestLeaseRecord;
    if (rec.mode !== 'ON' || rec.status !== 'ACTIVE' || this.isExpired(rec, now)) {
      if (this.isExpired(rec, now)) await this.kv.del(this.key(leaseId));
      return { accepted: false, reason: 'LEASE_EXPIRED_OR_OFF' };
    }

    const hasMetadata = Boolean(
      signal.movieId || signal.genre || signal.cinemaId || signal.format || signal.minimizedTopic,
    );
    if (!hasMetadata) {
      return { accepted: false, reason: 'EMPTY_SIGNAL_METADATA' };
    }

    const bucket = Math.floor(now.getTime() / (5 * 60 * 1000));
    const dedupeKey = `${signal.signalType}:${signal.movieId ?? ''}:${signal.cinemaId ?? ''}:${signal.format ?? ''}:${signal.genre ?? ''}:${signal.minimizedTopic ?? ''}:${bucket}`;
    const seen = rec.recentSignalKeys ?? [];
    if (seen.includes(dedupeKey)) {
      return { accepted: false, reason: 'DUPLICATE_SIGNAL' };
    }

    if (signal.genre) rec.genres[signal.genre] = (rec.genres[signal.genre] ?? 0) + 1;
    if (signal.cinemaId) rec.cinemas[signal.cinemaId] = (rec.cinemas[signal.cinemaId] ?? 0) + 1;
    if (signal.format) rec.formats[signal.format] = (rec.formats[signal.format] ?? 0) + 1;
    rec.signalCount += 1;
    rec.recentSignalKeys = [...seen.slice(-63), dedupeKey];
    rec.idleExpiresAt = this.computeIdleExpiry(now, rec.absoluteExpiresAt).toISOString();

    const ttlSec = Math.ceil(
      (new Date(rec.idleExpiresAt).getTime() - now.getTime()) / 1000,
    );
    await this.kv.set(this.key(rec.leaseId), JSON.stringify(rec), Math.max(1, ttlSec));
    return { accepted: true };
  }

  async resetLease(
    leaseId: string,
    options: { expectedRevision?: number } = {},
  ): Promise<PersonalizationState> {
    if (options.expectedRevision !== undefined) {
      const raw = await this.kv.get(this.key(leaseId));
      if (raw) {
        const rec = JSON.parse(raw) as GuestLeaseRecord;
        if (rec.stateRevision !== options.expectedRevision) {
          const conflict = new Error('REVISION_CONFLICT') as Error & {
            statusCode?: number;
            code?: string;
          };
          conflict.statusCode = 409;
          conflict.code = 'REVISION_CONFLICT';
          throw conflict;
        }
      }
    }
    await this.kv.del(this.key(leaseId));
    return {
      scopeType: 'PUBLIC',
      scopeMarker: 'public:default',
      stateRevision: 0,
      mode: 'OFF',
      status: 'RESET',
      guestLease: null,
      learnedSummary: {
        preferredGenres: [],
        preferredCinemas: [],
        preferredFormats: [],
        signalCount: 0,
      },
      issues: [],
    };
  }
}
