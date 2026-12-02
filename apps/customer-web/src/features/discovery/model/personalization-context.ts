import type { DiscoveryPage, DiscoverySignalRequest, PersonalizationState } from '@platform/contracts';

export type SignalPersonalizationSnapshot = Pick<
  PersonalizationState, 'scopeMarker' | 'stateRevision' | 'resetEpoch' | 'mode' | 'status'
>;

export interface ActivePersonalizationSnapshot {
  scopeMarker: string;
  stateRevision: number;
  mode: 'ON' | 'OFF';
}

/**
 * Late-response guard: drops any in-flight discovery/search response originating from
 * an older personalization revision, revoked scope, or enabled profile after opt-out/reset.
 */
export function shouldAcceptDiscoveryResponse(params: {
  active: ActivePersonalizationSnapshot;
  response: Pick<DiscoveryPage, 'scopeMarker' | 'stateRevision' | 'personalizationApplied'> &
    Partial<Pick<DiscoveryPage, 'executionMode'>>;
}): boolean {
  const { active, response } = params;
  if (response.scopeMarker !== active.scopeMarker) return false;
  if (response.executionMode === 'SOURCE_FALLBACK') {
    return !response.personalizationApplied;
  }
  if (active.mode === 'OFF' && response.personalizationApplied) {
    return false;
  }
  return response.stateRevision >= active.stateRevision;
}

export async function fetchPersonalizationState(): Promise<PersonalizationState | null> {
  try {
    const res = await fetch('/api/discovery/personalization', {
      method: 'GET',
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      success?: boolean;
      data?: PersonalizationState;
    };
    return json?.success && json.data ? json.data : null;
  } catch {
    return null;
  }
}

export async function sendDiscoverySignalIfActive(params: {
  personalization: SignalPersonalizationSnapshot | null | undefined;
  signalType: DiscoverySignalRequest['signalType'];
  movieId?: string;
  cinemaId?: string;
  genre?: string;
  format?: string;
}): Promise<void> {
  const state = params.personalization;
  if (!state || state.mode !== 'ON' || state.status !== 'ACTIVE') return;
  try {
    await fetch('/api/discovery/signals', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        snapshot: {
          scopeMarker: state.scopeMarker,
          stateRevision: state.stateRevision,
          resetEpoch: state.resetEpoch,
        },
        signalType: params.signalType,
        ...(params.movieId ? { movieId: params.movieId } : {}),
        ...(params.cinemaId ? { cinemaId: params.cinemaId } : {}),
        ...(params.genre ? { genre: params.genre } : {}),
        ...(params.format ? { format: params.format } : {}),
      }),
    });
  } catch {
    // Non-blocking best effort telemetry
  }
}
