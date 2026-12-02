import { describe, expect, it } from 'vitest';
import { buildCanonicalNotificationDispatchString } from '@platform/contracts';
import { renderPasswordResetOtpEmail } from '../src/infrastructure/resend-mailer.ts';

describe('renderPasswordResetOtpEmail — Ferrari Dark Cinema & Security Invariants', () => {
  const defaultSender = {
    profile: 'SECURITY_AUTH_NOREPLY' as const,
    from: 'Cinoragent <no-reply@cinora.vn>',
    replyTo: 'hotro@cinora.vn',
    brandName: 'CINORAGENT',
  };

  it('produces identical deterministic HTML and text output across repeated calls for H2 payload_mac stability', () => {
    const first = renderPasswordResetOtpEmail({
      senderIdentity: defaultSender,
      userName: 'Nguyễn Minh Anh',
      otpCode: '048291',
      issuedAt: '2026-12-01T01:45:00.000Z',
      expiresAt: '2026-12-01T02:00:00.000Z',
    });
    const second = renderPasswordResetOtpEmail({
      senderIdentity: defaultSender,
      userName: 'Nguyễn Minh Anh',
      otpCode: '048291',
      issuedAt: '2026-12-01T01:45:00.000Z',
      expiresAt: '2026-12-01T02:00:00.000Z',
    });

    expect(first).toEqual(second);

    const macInputA = buildCanonicalNotificationDispatchString({
      purpose: 'PASSWORD_RESET',
      templateVersion: 'v1',
      idempotencyKey: 'idem-001',
      intentRefTag: 'tag-001',
      senderIdentity: defaultSender,
      to: 'minhanh@example.com',
      userName: 'Nguyễn Minh Anh',
      otpCode: '048291',
      issuedAt: '2026-12-01T01:45:00.000Z',
      expiresAt: '2026-12-01T02:00:00.000Z',
      rendered: first,
    });
    const macInputB = buildCanonicalNotificationDispatchString({
      purpose: 'PASSWORD_RESET',
      templateVersion: 'v1',
      idempotencyKey: 'idem-001',
      intentRefTag: 'tag-001',
      senderIdentity: defaultSender,
      to: 'minhanh@example.com',
      userName: 'Nguyễn Minh Anh',
      otpCode: '048291',
      issuedAt: '2026-12-01T01:45:00.000Z',
      expiresAt: '2026-12-01T02:00:00.000Z',
      rendered: second,
    });

    expect(macInputA).toBe(macInputB);
    expect(first.html).toContain('09:00 (01/12/2026, UTC+7)');
    expect(first.text).toContain('09:00 (01/12/2026, UTC+7)');
  });

  it('preserves contiguous OTP node for dev-mailbox extraction, Ferrari palette, sharp 0px corners, reduced-motion, and zero reset links', () => {
    const rendered = renderPasswordResetOtpEmail({
      senderIdentity: defaultSender,
      userName: 'Khách',
      otpCode: '012345',
    });

    expect(rendered.subject).toBe('[CINORAGENT] Mã xác thực OTP khôi phục mật khẩu');
    // Matches dev-mailbox extractOtpCode regexes /\b(\d{6})\b/ and />(\d{6})</
    expect(rendered.html).toMatch(/>012345</);
    expect(rendered.text).toMatch(/\b012345\b/);

    // Brand tokens + sharp 0px geometry + motion accessibility
    expect(rendered.html).toContain('#000000');
    expect(rendered.html).toContain('#181818');
    expect(rendered.html).toContain('#da291c');
    expect(rendered.html).toContain('border-radius:0px');
    expect(rendered.html).toContain('@media (prefers-reduced-motion: reduce)');
    expect(rendered.html).toContain('1900-CINORA');

    // Tokenless 008 invariant: ZERO clickable HTTP links or reset tokens anywhere
    expect(rendered.html).not.toMatch(/https?:\/\//i);
    expect(rendered.html).not.toMatch(/reset-password|token=/i);
    expect(rendered.text).not.toMatch(/https?:\/\//i);
  });

  it('escapes HTML injection payloads in userName, brandName, and replyTo while falling back cleanly for blank names', () => {
    const rendered = renderPasswordResetOtpEmail({
      senderIdentity: {
        ...defaultSender,
        brandName: 'CINORA<script>',
        replyTo: 'sec&support@cinora.vn',
      },
      userName: '<img src=x onerror="alert(1)"> & "Anh"',
      otpCode: '654321',
    });

    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).not.toContain('<img src=x');
    expect(rendered.html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &quot;Anh&quot;');
    expect(rendered.html).toContain('CINORA&lt;script&gt;');
    expect(rendered.html).toContain('sec&amp;support@cinora.vn');

    const blankName = renderPasswordResetOtpEmail({
      senderIdentity: { ...defaultSender, replyTo: null },
      userName: '   ',
      otpCode: '777888',
    });
    expect(blankName.html).toContain('Quý khách');
    expect(blankName.html).not.toContain('mailto:');
  });
});
