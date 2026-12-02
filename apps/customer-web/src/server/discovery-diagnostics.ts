import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  DiagnosticEventSchema,
  type DiagnosticEvent,
  type DiscoveryCompleteness,
  type DiscoveryExecutionMode,
  type PersonalizationScopeType,
} from '@platform/contracts';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export type EdgeDiagnosticActorRole =
  | 'PROJECT_OWNER'
  | 'ORGANIZER_ADMIN'
  | 'CINEMA_STAFF'
  | 'CUSTOMER'
  | 'GUEST';

export interface EdgeDiagnosticActor {
  role: EdgeDiagnosticActorRole;
  token?: string;
}

export interface WebDiagnosticInput {
  correlationId?: string;
  routeTemplate?: string;
  scopeType: PersonalizationScopeType;
  executionMode:
    | DiscoveryExecutionMode
    | 'SELECTION_CHECK'
    | 'PERSONALIZATION_CONTROL';
  completeness: DiscoveryCompleteness;
  outcome: DiagnosticEvent['outcome'];
  issueCode: DiagnosticEvent['issueCode'];
  httpStatus: number;
  durationMs: number;
  resultCount: number;
  pageIndex?: number;
  cursorReset?: boolean;
  modelName?: string;
  preprocessVersion?: string;
  buildSha?: string;
  environment?: string;
  // Never written:
  [extraKey: string]: unknown;
}

const edgeDiagnosticsBuffer: DiagnosticEvent[] = [];
let autoPurgeTimer: ReturnType<typeof setInterval> | null = null;

function ensureAutoPurgeStarted(): void {
  if (autoPurgeTimer) return;
  autoPurgeTimer = setInterval(() => {
    purgeExpiredEdgeDiagnostics(new Date());
  }, HOUR_MS);
  autoPurgeTimer.unref?.();
}

export function purgeExpiredEdgeDiagnostics(now: Date = new Date()): number {
  const before = edgeDiagnosticsBuffer.length;
  const nowMs = now.getTime();
  for (let i = edgeDiagnosticsBuffer.length - 1; i >= 0; i -= 1) {
    const exp = new Date(edgeDiagnosticsBuffer[i]!.retentionExpiresAt).getTime();
    if (!Number.isFinite(exp) || exp <= nowMs) {
      edgeDiagnosticsBuffer.splice(i, 1);
    }
  }
  return before - edgeDiagnosticsBuffer.length;
}

function safeTokenMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function verifyEdgeDiagnosticAccess(
  actor: EdgeDiagnosticActor | null | undefined,
  expectedToken: string | undefined = process.env.DISCOVERY_DIAGNOSTIC_EXPORT_TOKEN ??
    process.env.INTERNAL_SERVICE_KEY,
): { authorized: true } | { authorized: false; status: 401 | 403; code: string } {
  if (!actor || actor.role === 'GUEST') {
    return { authorized: false, status: 401, code: 'AUTHENTICATION_REQUIRED' };
  }
  if (actor.role !== 'PROJECT_OWNER') {
    return { authorized: false, status: 403, code: 'FORBIDDEN_DIAGNOSTIC_ACCESS' };
  }
  const expected = expectedToken?.trim();
  if (process.env.NODE_ENV === 'production' && !expected) {
    return { authorized: false, status: 403, code: 'DIAGNOSTIC_TOKEN_NOT_CONFIGURED' };
  }
  if (expected && !safeTokenMatch(actor.token, expected)) {
    return { authorized: false, status: 403, code: 'INVALID_DIAGNOSTIC_TOKEN' };
  }
  return { authorized: true };
}

export function emitEdgeDiscoveryDiagnostic(
  input: WebDiagnosticInput,
  now: Date = new Date(),
): DiagnosticEvent {
  ensureAutoPurgeStarted();
  purgeExpiredEdgeDiagnostics(now);
  const occurredAt = now.toISOString();
  const retentionExpiresAt = new Date(now.getTime() + SEVEN_DAYS_MS).toISOString();
  const cleanRoute = input.routeTemplate
    ? input.routeTemplate.split('?')[0]?.slice(0, 160)
    : undefined;
  const buildSha =
    input.buildSha ??
    (process.env.NEXT_PUBLIC_BUILD_SHA || process.env.GIT_SHA || undefined);
  const environment =
    input.environment ?? (process.env.APP_ENV || process.env.NODE_ENV || undefined);

  const sanitized = DiagnosticEventSchema.parse({
    eventId: `web_diag_${randomUUID()}`,
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    ...(cleanRoute ? { routeTemplate: cleanRoute } : {}),
    service: 'customer-web',
    occurredAt,
    retentionExpiresAt,
    scopeType: input.scopeType,
    executionMode: input.executionMode,
    completeness: input.completeness,
    outcome: input.outcome,
    issueCode: input.issueCode,
    httpStatus: input.httpStatus,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    resultCount: Math.max(0, Math.trunc(input.resultCount)),
    ...(input.pageIndex !== undefined ? { pageIndex: input.pageIndex } : {}),
    ...(input.cursorReset !== undefined ? { cursorReset: input.cursorReset } : {}),
    ...(input.modelName ? { modelName: input.modelName } : {}),
    ...(input.preprocessVersion ? { preprocessVersion: input.preprocessVersion } : {}),
    ...(buildSha ? { buildSha: buildSha.slice(0, 64) } : {}),
    ...(environment ? { environment: environment.slice(0, 32) } : {}),
  });

  if (edgeDiagnosticsBuffer.length >= 500) {
    edgeDiagnosticsBuffer.shift();
  }
  edgeDiagnosticsBuffer.push(sanitized);
  return sanitized;
}

export function queryEdgeDiagnostics(
  actor: EdgeDiagnosticActor | null | undefined,
  now: Date = new Date(),
  expectedToken?: string,
): { ok: true; events: DiagnosticEvent[] } | { ok: false; status: 401 | 403; code: string } {
  const authz = verifyEdgeDiagnosticAccess(actor, expectedToken);
  if (!authz.authorized) {
    return { ok: false, status: authz.status, code: authz.code };
  }
  purgeExpiredEdgeDiagnostics(now);
  return { ok: true, events: edgeDiagnosticsBuffer.map((evt) => ({ ...evt })) };
}

export function getEdgeDiagnosticsForTest(now: Date = new Date()): readonly DiagnosticEvent[] {
  purgeExpiredEdgeDiagnostics(now);
  return edgeDiagnosticsBuffer;
}

export function clearEdgeDiagnosticsForTest(): void {
  edgeDiagnosticsBuffer.length = 0;
}
