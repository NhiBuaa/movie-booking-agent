import { randomUUID } from 'node:crypto';
import {
  DiagnosticEventSchema,
  type DiagnosticEvent,
  type DiscoveryCompleteness,
  type DiscoveryExecutionMode,
  type PersonalizationScopeType,
} from '@platform/contracts';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export interface WebDiagnosticInput {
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
  // Never written:
  [extraKey: string]: unknown;
}

const edgeDiagnosticsBuffer: DiagnosticEvent[] = [];

export function emitEdgeDiscoveryDiagnostic(
  input: WebDiagnosticInput,
  now: Date = new Date(),
): DiagnosticEvent {
  const occurredAt = now.toISOString();
  const retentionExpiresAt = new Date(now.getTime() + SEVEN_DAYS_MS).toISOString();
  const sanitized = DiagnosticEventSchema.parse({
    eventId: `web_diag_${randomUUID()}`,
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
  });

  if (edgeDiagnosticsBuffer.length >= 500) {
    edgeDiagnosticsBuffer.shift();
  }
  edgeDiagnosticsBuffer.push(sanitized);
  return sanitized;
}

export function getEdgeDiagnosticsForTest(): readonly DiagnosticEvent[] {
  return edgeDiagnosticsBuffer;
}

export function clearEdgeDiagnosticsForTest(): void {
  edgeDiagnosticsBuffer.length = 0;
}
