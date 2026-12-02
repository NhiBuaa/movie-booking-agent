import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  DiagnosticEventSchema,
  type DiagnosticEvent,
  type DiscoveryCompleteness,
  type DiscoveryExecutionMode,
  type PersonalizationScopeType,
} from '@platform/contracts';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export type DiagnosticActorRole =
  | 'PROJECT_OWNER'
  | 'ORGANIZER_ADMIN'
  | 'CINEMA_STAFF'
  | 'CUSTOMER'
  | 'GUEST';

export interface DiagnosticReadActor {
  role: DiagnosticActorRole;
  token?: string;
}

export interface RawDiagnosticCandidate {
  eventId?: string;
  correlationId?: string;
  routeTemplate?: string;
  service: DiagnosticEvent['service'];
  occurredAt?: string | Date;
  retentionDays?: number;
  scopeType: PersonalizationScopeType;
  executionMode: DiagnosticEvent['executionMode'];
  completeness: DiscoveryCompleteness;
  outcome: DiagnosticEvent['outcome'];
  issueCode: DiagnosticEvent['issueCode'];
  httpStatus: number;
  durationMs: number;
  resultCount: number;
  pageIndex?: number;
  cursorReset?: boolean;
  generation?: number;
  catalogVersion?: number;
  numUpdated?: number;
  modelName?: string;
  preprocessVersion?: string;
  buildSha?: string;
  environment?: string;
  // Intentionally accepted at call site only to guarantee allowlist stripping (never stored):
  [extraKey: string]: unknown;
}

function safeTokenMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function sanitizeToDiagnosticEvent(
  candidate: RawDiagnosticCandidate,
  now: Date = new Date(),
): DiagnosticEvent {
  const occurred =
    candidate.occurredAt instanceof Date
      ? candidate.occurredAt
      : candidate.occurredAt
        ? new Date(candidate.occurredAt)
        : now;
  const boundedDays = Math.min(Math.max(candidate.retentionDays ?? 7, 1), 7);
  const expiresAt = new Date(occurred.getTime() + boundedDays * 24 * 60 * 60 * 1000);
  const maxAllowedExpiry = new Date(occurred.getTime() + SEVEN_DAYS_MS);
  const effectiveExpiry = expiresAt > maxAllowedExpiry ? maxAllowedExpiry : expiresAt;
  const cleanRouteTemplate = candidate.routeTemplate
    ? candidate.routeTemplate.split('?')[0]?.slice(0, 160)
    : undefined;

  // Strict allowlist construction — never spreads candidate keys.
  const allowlisted: DiagnosticEvent = {
    eventId: candidate.eventId ?? `diag_${randomUUID()}`,
    ...(candidate.correlationId ? { correlationId: candidate.correlationId } : {}),
    ...(cleanRouteTemplate ? { routeTemplate: cleanRouteTemplate } : {}),
    service: candidate.service,
    occurredAt: occurred.toISOString(),
    retentionExpiresAt: effectiveExpiry.toISOString(),
    scopeType: candidate.scopeType,
    executionMode: candidate.executionMode as
      | DiscoveryExecutionMode
      | 'SELECTION_CHECK'
      | 'INDEX_WRITE'
      | 'PERSONALIZATION_CONTROL',
    completeness: candidate.completeness,
    outcome: candidate.outcome,
    issueCode: candidate.issueCode,
    httpStatus: candidate.httpStatus,
    durationMs: Math.max(0, Math.round(candidate.durationMs)),
    resultCount: Math.max(0, Math.trunc(candidate.resultCount)),
    ...(candidate.pageIndex !== undefined ? { pageIndex: candidate.pageIndex } : {}),
    ...(candidate.cursorReset !== undefined ? { cursorReset: candidate.cursorReset } : {}),
    ...(candidate.generation !== undefined ? { generation: candidate.generation } : {}),
    ...(candidate.catalogVersion !== undefined
      ? { catalogVersion: candidate.catalogVersion }
      : {}),
    ...(candidate.numUpdated !== undefined ? { numUpdated: candidate.numUpdated } : {}),
    ...(candidate.modelName ? { modelName: candidate.modelName } : {}),
    ...(candidate.preprocessVersion
      ? { preprocessVersion: candidate.preprocessVersion }
      : {}),
    ...(candidate.buildSha ? { buildSha: candidate.buildSha } : {}),
    ...(candidate.environment ? { environment: candidate.environment } : {}),
  };

  return DiagnosticEventSchema.parse(allowlisted);
}

export function assertStrictDiagnosticEvent(payload: unknown): DiagnosticEvent {
  return DiagnosticEventSchema.parse(payload);
}

export function verifyProjectOwnerDiagnosticAccess(
  actor: DiagnosticReadActor | null | undefined,
  expectedExportToken?: string,
): { authorized: true } | { authorized: false; status: 401 | 403; code: string } {
  if (!actor || actor.role === 'GUEST') {
    return {
      authorized: false,
      status: 401,
      code: 'AUTHENTICATION_REQUIRED',
    };
  }
  if (actor.role !== 'PROJECT_OWNER') {
    return {
      authorized: false,
      status: 403,
      code: 'FORBIDDEN_DIAGNOSTIC_ACCESS',
    };
  }
  const effectiveToken = expectedExportToken?.trim();
  if (process.env.NODE_ENV === 'production' && !effectiveToken) {
    return {
      authorized: false,
      status: 403,
      code: 'DIAGNOSTIC_TOKEN_NOT_CONFIGURED',
    };
  }
  if (effectiveToken && !safeTokenMatch(actor.token, effectiveToken)) {
    return {
      authorized: false,
      status: 403,
      code: 'INVALID_DIAGNOSTIC_TOKEN',
    };
  }
  return { authorized: true };
}

export class DiscoveryDiagnosticsStore {
  private events: DiagnosticEvent[] = [];
  private readonly expectedExportToken?: string;
  private readonly maxEvents: number;
  private purgeTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: { expectedExportToken?: string; maxEvents?: number }) {
    this.expectedExportToken = options?.expectedExportToken;
    this.maxEvents = options?.maxEvents ?? 2000;
  }

  record(candidate: RawDiagnosticCandidate, now: Date = new Date()): DiagnosticEvent {
    this.purgeExpired(now);
    const sanitized = sanitizeToDiagnosticEvent(candidate, now);
    this.events.push(sanitized);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    return sanitized;
  }

  purgeExpired(now: Date = new Date()): number {
    const before = this.events.length;
    const nowMs = now.getTime();
    this.events = this.events.filter(
      (evt) => new Date(evt.retentionExpiresAt).getTime() > nowMs,
    );
    return before - this.events.length;
  }

  startAutoPurge(intervalMs = 60 * 60 * 1000): void {
    if (this.purgeTimer) return;
    this.purgeTimer = setInterval(() => {
      this.purgeExpired(new Date());
    }, intervalMs);
    this.purgeTimer.unref?.();
  }

  stopAutoPurge(): void {
    if (this.purgeTimer) {
      clearInterval(this.purgeTimer);
      this.purgeTimer = null;
    }
  }

  queryEvents(
    actor: DiagnosticReadActor | null | undefined,
    now: Date = new Date(),
  ): DiagnosticEvent[] {
    const authz = verifyProjectOwnerDiagnosticAccess(actor, this.expectedExportToken);
    if (!authz.authorized) {
      const error = new Error(authz.code) as Error & { statusCode?: number; code?: string };
      error.statusCode = authz.status;
      error.code = authz.code;
      throw error;
    }
    this.purgeExpired(now);
    return this.events.map((evt) => ({ ...evt }));
  }

  exportEventsNdjson(
    actor: DiagnosticReadActor | null | undefined,
    now: Date = new Date(),
  ): string {
    const rows = this.queryEvents(actor, now);
    return rows.map((r) => JSON.stringify(r)).join('\n');
  }
}
