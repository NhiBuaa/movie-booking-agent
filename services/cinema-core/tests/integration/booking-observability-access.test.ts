import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCinemaCoreMigrations } from '../../src/infrastructure/migrate.ts';
import {
  loadObservabilityAccessPort,
  type ObservabilityAccessPort,
} from '../fixtures/booking-ports.ts';
import {
  seedIsolatedBookingDatabase,
  startIsolatedCorePgAndRedis,
  TEST_IDS,
  type EphemeralCoreTestStores,
} from '../fixtures/booking.ts';

describe('T007 — Audit vs Diagnostics Store Isolation, RBAC & AUD-02 Export Recording', () => {
  let stores: EphemeralCoreTestStores;
  let obsPort: ObservabilityAccessPort;

  beforeAll(async () => {
    stores = await startIsolatedCorePgAndRedis('core_obs_access_test');
    await runCinemaCoreMigrations(stores.databaseUrl);
    await seedIsolatedBookingDatabase(stores.pool);
    obsPort = await loadObservabilityAccessPort();
  }, 60_000);

  afterAll(async () => {
    await stores?.cleanup();
  }, 30_000);

  it('enforces store-specific permissions and separates 7-day diagnostics from 30-day audit', async () => {
    const unauth = await obsPort.readAuditEvents(stores.pool, {
      authenticated: false,
      actorId: null,
      role: 'ANONYMOUS',
      grantedScopes: [],
    });
    expect(unauth.httpStatus).toBe(401);
    expect(unauth.events).toEqual([]);

    const wrongScopeDiagOnly = await obsPort.exportAuditEvents(stores.pool, {
      authenticated: true,
      actorId: TEST_IDS.subjectAlice,
      role: 'OPERATOR_DIAGNOSTICS',
      grantedScopes: ['DIAGNOSTICS_READ', 'DIAGNOSTICS_EXPORT'],
    });
    expect(wrongScopeDiagOnly.httpStatus).toBe(403);
    expect(wrongScopeDiagOnly.events).toEqual([]);

    const wrongScopeAuditOnly = await obsPort.readDiagnostics(stores.pool, {
      authenticated: true,
      actorId: TEST_IDS.subjectBob,
      role: 'AUDITOR',
      grantedScopes: ['AUDIT_READ'],
    });
    expect(wrongScopeAuditOnly.httpStatus).toBe(403);
    expect(wrongScopeAuditOnly.entries).toEqual([]);

    const validDiag = await obsPort.readDiagnostics(stores.pool, {
      authenticated: true,
      actorId: TEST_IDS.subjectAlice,
      role: 'OPERATOR_DIAGNOSTICS',
      grantedScopes: ['DIAGNOSTICS_READ'],
    });
    expect(validDiag.httpStatus).toBe(200);
    expect(validDiag.maxRetentionDays).toBe(7);

    const validExport = await obsPort.exportAuditEvents(stores.pool, {
      authenticated: true,
      actorId: TEST_IDS.subjectBob,
      role: 'SEC_AUDITOR',
      grantedScopes: ['AUDIT_READ', 'AUDIT_EXPORT'],
    });
    expect(validExport.httpStatus).toBe(200);
    expect(validExport.exportAuditEventId).toBeTruthy();
  });
});
