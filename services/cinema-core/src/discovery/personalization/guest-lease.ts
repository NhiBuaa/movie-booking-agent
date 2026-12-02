import { createHash, randomUUID } from 'node:crypto';
import type { PersonalizationState } from '@platform/contracts';
import type { Redis } from 'ioredis';

const IDLE_TTL_MS = 30 * 60 * 1000;
const ABSOLUTE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_UPDATE_ATTEMPTS = 8;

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
  compareAndSwap(
    key: string, expected: string | null, value: string | null, ttlMs?: number,
  ): Promise<boolean>;
}

export class InMemoryLeaseKv implements LeaseKvAdapter {
  private readonly store = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async compareAndSwap(key: string, expected: string | null, value: string | null): Promise<boolean> {
    if ((this.store.get(key) ?? null) !== expected) return false;
    if (value === null) this.store.delete(key);
    else this.store.set(key, value);
    return true;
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
  async compareAndSwap(
    key: string, expected: string | null, value: string | null, ttlMs = 0,
  ): Promise<boolean> {
    const changed = await this.redis.eval(
      `local current = redis.call('GET', KEYS[1])
       if (current or '') ~= ARGV[1] then return 0 end
       if ARGV[2] == '' then
         redis.call('DEL', KEYS[1])
       else
         redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
       end
       return 1`,
      1, key, expected ?? '', value ?? '', ttlMs,
    );
    return changed === 1;
  }
}

function revisionConflict() {
  return Object.assign(new Error('REVISION_CONFLICT'), {
    statusCode: 409,
    code: 'REVISION_CONFLICT',
  });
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
    const key = this.key(leaseId);
    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      const raw = await this.kv.get(key);
      if (!raw) return this.toState(null);
      const record = JSON.parse(raw) as GuestLeaseRecord;
      if (!this.isExpired(record, now)) return this.toState(record);
      if (await this.kv.compareAndSwap(key, raw, null)) {
        return this.toState(null, { expired: true });
      }
    }
    throw revisionConflict();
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
    const started = performance.now();
    const key = input.leaseId ? this.key(input.leaseId) : null;
    const digest = `mode:${input.mode}`;
    let expectedRevision = input.expectedRevision;

    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      const raw = key ? await this.kv.get(key) : null;
      const record = raw ? JSON.parse(raw) as GuestLeaseRecord : null;
      if (record && this.isExpired(record, now)) {
        if (!(await this.kv.compareAndSwap(key!, raw, null))) continue;
      }
      const current = record && !this.isExpired(record, now) ? record : null;
      if (current && input.operationId && current.lastOperationId === input.operationId) {
        if (current.lastOperationDigest !== digest) throw revisionConflict();
        return { ...this.toState(current), leaseId: current.leaseId };
      }

      expectedRevision ??= current?.stateRevision ?? 0;
      if (expectedRevision !== (current?.stateRevision ?? 0)) throw revisionConflict();
      if (!current && input.mode === 'OFF') return this.toState(null);

      const leaseId = current?.leaseId ?? `lease_${randomUUID().replace(/-/g, '')}`;
      const absoluteExpiresAt = current?.absoluteExpiresAt ??
        new Date(now.getTime() + ABSOLUTE_TTL_MS).toISOString();
      const next: GuestLeaseRecord = {
        ...current,
        leaseId,
        mode: input.mode,
        status: input.mode === 'ON' ? 'ACTIVE' : 'OFF',
        stateRevision: expectedRevision + 1,
        firstEnabledAt: current?.firstEnabledAt ?? now.toISOString(),
        idleExpiresAt: input.mode === 'ON'
          ? this.extendIdleExpiry(now, absoluteExpiresAt, current?.idleExpiresAt)
          : current!.idleExpiresAt,
        absoluteExpiresAt,
        genres: current?.genres ?? {},
        cinemas: current?.cinemas ?? {},
        formats: current?.formats ?? {},
        signalCount: current?.signalCount ?? 0,
        ...(input.operationId ? { lastOperationId: input.operationId, lastOperationDigest: digest } : {}),
      };
      const ttlMs = this.remainingTtl(next, now, started);
      if (ttlMs <= 0) throw revisionConflict();
      if (await this.kv.compareAndSwap(this.key(leaseId), current ? raw : null, JSON.stringify(next), ttlMs)) {
        return { ...this.toState(next), leaseId };
      }
    }
    throw revisionConflict();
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
    expectedRevision?: number,
  ): Promise<{ accepted: boolean; reason?: string }> {
    const started = performance.now();
    const key = this.key(leaseId);
    const bucket = Math.floor(now.getTime() / (5 * 60 * 1000));
    const dedupeKey = `${signal.signalType}:${signal.movieId ?? ''}:${signal.cinemaId ?? ''}:${signal.format ?? ''}:${signal.genre ?? ''}:${signal.minimizedTopic ?? ''}:${bucket}`;
    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      const raw = await this.kv.get(key);
      if (!raw) return { accepted: false, reason: 'LEASE_NOT_FOUND' };
      const record = JSON.parse(raw) as GuestLeaseRecord;
      if (this.isExpired(record, now)) {
        if (!(await this.kv.compareAndSwap(key, raw, null))) continue;
        return { accepted: false, reason: 'LEASE_EXPIRED_OR_OFF' };
      }
      expectedRevision ??= record.stateRevision;
      if (record.stateRevision !== expectedRevision || record.mode !== 'ON' || record.status !== 'ACTIVE') {
        return { accepted: false, reason: 'LEASE_EXPIRED_OR_OFF' };
      }
      if (!(signal.movieId || signal.genre || signal.cinemaId || signal.format || signal.minimizedTopic)) {
        return { accepted: false, reason: 'EMPTY_SIGNAL_METADATA' };
      }
      const seen = record.recentSignalKeys ?? [];
      if (seen.includes(dedupeKey)) return { accepted: false, reason: 'DUPLICATE_SIGNAL' };

      if (signal.genre) record.genres[signal.genre] = (record.genres[signal.genre] ?? 0) + 1;
      if (signal.cinemaId) record.cinemas[signal.cinemaId] = (record.cinemas[signal.cinemaId] ?? 0) + 1;
      if (signal.format) record.formats[signal.format] = (record.formats[signal.format] ?? 0) + 1;
      record.signalCount++;
      record.recentSignalKeys = [...seen.slice(-63), dedupeKey];
      record.idleExpiresAt = this.extendIdleExpiry(now, record.absoluteExpiresAt, record.idleExpiresAt);
      const ttlMs = this.remainingTtl(record, now, started);
      if (ttlMs <= 0) return { accepted: false, reason: 'LEASE_EXPIRED_OR_OFF' };
      if (await this.kv.compareAndSwap(key, raw, JSON.stringify(record), ttlMs)) return { accepted: true };
    }
    return { accepted: false, reason: 'REVISION_CONFLICT' };
  }

  private extendIdleExpiry(now: Date, absoluteExpiresAt: string, currentIdle?: string): string {
    const next = this.computeIdleExpiry(now, absoluteExpiresAt).toISOString();
    return currentIdle && currentIdle > next ? currentIdle : next;
  }

  private remainingTtl(record: GuestLeaseRecord, now: Date, started: number): number {
    return Date.parse(record.idleExpiresAt) - now.getTime() - Math.floor(performance.now() - started);
  }

  async resetLease(
    leaseId: string,
    options: { expectedRevision?: number } = {},
  ): Promise<PersonalizationState> {
    const key = this.key(leaseId);
    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      const raw = await this.kv.get(key);
      if (raw && options.expectedRevision !== undefined &&
          (JSON.parse(raw) as GuestLeaseRecord).stateRevision !== options.expectedRevision) {
        throw revisionConflict();
      }
      if (!raw || await this.kv.compareAndSwap(key, raw, null)) {
        return { ...this.toState(null), status: 'RESET' };
      }
    }
    throw revisionConflict();
  }
}
