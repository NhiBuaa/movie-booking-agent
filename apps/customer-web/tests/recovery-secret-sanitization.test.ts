import { describe, expect, it, vi } from 'vitest';
import {
  emitSafeBffDiagnostic,
  sanitizeWebTelemetryPayload,
  sanitizeWebTelemetryText,
} from '../src/server/telemetry-sanitizer.ts';

describe('T038 — Customer Web BFF Telemetry & Error Secret Sanitization', () => {
  it('redacts emails, OTPs, resetGrantTokens, passwords, internal keys, cookies, and IPs', () => {
    const rawText =
      'Failed confirm for alice@cinora.vn with Bearer top-secret-jwt-123 and {"otpCode":"012345","resetGrantToken":"rgt_abc123xyz"}';
    const cleanText = sanitizeWebTelemetryText(rawText);

    expect(cleanText).not.toContain('alice@cinora.vn');
    expect(cleanText).not.toContain('top-secret-jwt-123');
    expect(cleanText).not.toContain('012345');
    expect(cleanText).not.toContain('rgt_abc123xyz');

    const payload = sanitizeWebTelemetryPayload({
      requestId: 'req-123456',
      email: 'alice@cinora.vn',
      otpCode: '012345',
      resetGrantToken: 'rgt_secret_grant',
      newPassword: 'MyUltraSecretPassword2026!',
      confirmPassword: 'MyUltraSecretPassword2026!',
      cookie: 'better-auth.session_token=secret.cookie.val',
      'x-internal-service-key': 'test_web_bff_service_key',
      'x-original-client-ip': '203.0.113.5',
      nested: {
        error: new Error('Rejected Bearer token_val for alice@cinora.vn'),
      },
    });

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('alice@cinora.vn');
    expect(serialized).not.toContain('012345');
    expect(serialized).not.toContain('rgt_secret_grant');
    expect(serialized).not.toContain('MyUltraSecretPassword2026!');
    expect(serialized).not.toContain('secret.cookie.val');
    expect(serialized).not.toContain('test_web_bff_service_key');
    expect(serialized).not.toContain('203.0.113.5');
    expect(serialized).toContain('req-123456');

    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      emitSafeBffDiagnostic('error', 'bff_confirm_failed for bob@cinora.vn', {
        password: 'VerySecretPassword!',
        otp: '654321',
      });
      const logged = spy.mock.calls[0]?.[0] as string;
      expect(logged).toBeTruthy();
      expect(logged).not.toContain('bob@cinora.vn');
      expect(logged).not.toContain('VerySecretPassword!');
      expect(logged).not.toContain('654321');
    } finally {
      spy.mockRestore();
    }
  });
});
