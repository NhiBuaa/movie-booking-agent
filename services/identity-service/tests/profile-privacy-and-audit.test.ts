import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OutboxNotificationClaimCheckV2NoticeEventSchema,
  OutboxNotificationClaimCheckV2OtpEventSchema,
} from '@platform/contracts';
import { sealClaimCheckPayload } from '../src/claim-check-internal.ts';
import { loadIdentityConfig } from '../src/config.ts';
import {
  areQueryParamsAllowedForRoute,
  createRedactedLogger,
  getBodyLimitForRoute,
  sanitizeAuthLogEntry,
  type SafeAuthLogEntry,
} from '../src/http-boundary.ts';
import {
  MAX_DIAGNOSTIC_LOG_RETENTION_DAYS,
  sanitizeDiagnosticLogMessage,
} from '../src/security-rate-limiter.ts';
import { maskEmailForView } from '../src/profile-account.ts';

describe('T033 Identity Privacy, Log/Outbox/Audit Redaction, <=7d Retention & BR-34 Boundary', () => {
  it('strips PII, passwords, OTPs, cookies and IPs from structured logs and enforces <=7d diagnostic log retention', () => {
    const logged: SafeAuthLogEntry[] = [];
    const logger = createRedactedLogger((entry) => logged.push(entry));

    logger.record({
      component: 'identity-service',
      step: 'email_change_initiate',
      durationMs: 12.345,
      code: 'INITIATED',
      outcome: 'ok',
    });
    expect(logged).toHaveLength(1);
    const entry = logged[0]!;
    expect(Object.keys(entry).sort()).toEqual(['code', 'component', 'durationMs', 'outcome', 'step', 'ts']);

    const polluted = sanitizeAuthLogEntry({
      ts: new Date().toISOString(),
      component: 'identity-service',
      step: 'verify_otp',
      durationMs: 4.2,
      code: 'OK',
      outcome: 'ok',
      email: 'alice@example.com',
      phoneNumber: '+84908123456',
      otpCode: '123456',
      currentPassword: 'SuperSecret#Password2026',
      mfaRecoveryProof: 'secret-proof-value',
      clientIp: '203.0.113.45',
    });
    const serialized = JSON.stringify(polluted);
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('0908123456');
    expect(serialized).not.toContain('123456');
    expect(serialized).not.toContain('SuperSecret');
    expect(serialized).not.toContain('secret-proof-value');
    expect(serialized).not.toContain('203.0.113.45');

    // Diagnostic log sanitizer redacts PII/secrets and clamps retention <= 7 days (FR-015)
    expect(MAX_DIAGNOSTIC_LOG_RETENTION_DAYS).toBe(7);
    const diag = sanitizeDiagnosticLogMessage(
      'Failed delivery to bob@example.com ip=192.168.1.99 phone=+84908123456 token=abcdef1234567890',
      { retentionDays: 30 }
    );
    expect(diag.maxRetentionDays).toBe(7);
    expect(diag.message).not.toContain('bob@example.com');
    expect(diag.message).not.toContain('192.168.1.99');
    expect(diag.message).not.toContain('908123456');
  });

  it('rejects sensitive query parameters on A-04 routes, protects Claim Check & Outbox v2 payloads from OTP/PII leaks', () => {
    const config = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/identity_test',
      IDENTITY_REDIS_URL: 'redis://127.0.0.1:6379',
      BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
    });

    // No query parameters permitted on A-04 endpoints or verify-mfa (prevents URL/referer secret leaks)
    for (const routeId of [
      'profile_get',
      'profile_patch',
      'profile_password',
      'profile_email_change_current',
      'profile_email_change_initiate',
      'profile_email_change_verify_otp',
      'profile_email_change_cancel',
      'profile_email_change_commit',
      'verify_mfa',
    ] as const) {
      expect(areQueryParamsAllowedForRoute(routeId, new URLSearchParams('otp=123456'))).toBe(false);
    }

    expect(getBodyLimitForRoute('profile_patch', config)).toBe(327_680);
    expect(getBodyLimitForRoute('profile_password', config)).toBe(327_680);
    expect(getBodyLimitForRoute('verify_mfa', config)).toBe(16_384);

    // Outbox Claim Check v2 envelopes strictly forbid plaintext OTP / email / password fields
    expect(() =>
      OutboxNotificationClaimCheckV2OtpEventSchema.parse({
        schemaVersion: 2,
        eventId: '01955000-0000-7000-8000-000000000001',
        claimId: '01955000-0000-7000-8000-000000000002',
        requestId: '01955000-0000-7000-8000-000000000003',
        purpose: 'EMAIL_CHANGE_OLD',
        emailVersion: 1,
        issuedAt: '2026-12-01T10:00:00.000Z',
        expiresAt: '2026-12-01T10:15:00.000Z',
        otp: '123456',
      })
    ).toThrow();

    expect(() =>
      OutboxNotificationClaimCheckV2NoticeEventSchema.parse({
        schemaVersion: 2,
        eventId: '01955000-0000-7000-8000-000000000001',
        claimId: '01955000-0000-7000-8000-000000000002',
        requestId: '01955000-0000-7000-8000-000000000003',
        purpose: 'EMAIL_CHANGE_CONFIRMED_NOTICE',
        emailVersion: 2,
        issuedAt: '2026-12-01T10:00:00.000Z',
        expiresAt: '2026-12-02T10:00:00.000Z',
        newEmail: 'secret@example.com',
      })
    ).toThrow();

    // Sealed Claim Check AES-256-GCM payload hides plaintext OTP & email completely
    const sealed = sealClaimCheckPayload({
      encryptionKeySecret: config.emailChangeClaimCheckEncryptionKey!,
      claimId: '01955000-0000-7000-8000-000000000010',
      purpose: 'EMAIL_CHANGE_NEW',
      payload: {
        toEmail: 'secret.target@example.com',
        otp: '654321',
        expiresAt: '2026-12-01T10:15:00.000Z',
      },
    });
    expect(sealed.startsWith('v2gcm:')).toBe(true);
    expect(sealed).not.toContain('654321');
    expect(sealed).not.toContain('secret.target@example.com');
    expect(maskEmailForView('secret.target@example.com')).not.toContain('secret.target@example.com');
  });

  it('verifies BR-34 across services/agent-service and audit retention constants', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const agentServiceDir = path.join(repoRoot, 'services/agent-service');
    if (fs.existsSync(agentServiceDir)) {
      for (const file of fs.readdirSync(agentServiceDir, { recursive: true })) {
        const full = path.join(agentServiceDir, String(file));
        if (fs.statSync(full).isFile() && /\.(ts|js|py|md)$/.test(full)) {
          const text = fs.readFileSync(full, 'utf8');
          expect(text).not.toContain('/api/v1/identity/profile');
          expect(text).not.toContain('/api/profile/password');
          expect(text).not.toContain('/api/profile/email-change');
        }
      }
    }

    // Verify 30d audit retention constant in audit-relay.ts source
    const auditRelaySrc = fs.readFileSync(path.join(repoRoot, 'services/identity-service/src/audit-relay.ts'), 'utf8');
    expect(auditRelaySrc).toContain("INTERVAL '30 days'");
  });
});
