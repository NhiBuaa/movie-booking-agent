import { describe, expect, it } from 'vitest';
import {
  AuthenticatedSendVerificationRequestSchema,
  AuthenticatedSendVerificationResponseSchema,
  EMAIL_VERIFICATION_MAX_ATTEMPTS,
  EMAIL_VERIFICATION_OTP_REGEX,
  EMAIL_VERIFICATION_OTP_TTL_MINUTES,
  InternalClaimCheckConsumeResponseSchema,
  OutboxNotificationClaimCheckEventSchema,
  PublicVerificationRequestResponseSchema,
  PublicVerificationRequestSchema,
  UNIFIED_VERIFICATION_RESEND_MESSAGE,
  VerifyEmailOtpRequestSchema,
  VerifyEmailOtpSuccessResponseSchema,
  isValidVerificationEmail,
  normalizeVerificationEmailInput,
  normalizeVerificationOtpInput,
  sanitizeInternalReturnPath,
} from '../src/auth/email-verification.ts';

describe('A-02 Email Verification contracts & normalizers', () => {
  it('enforces 15-minute TTL and 5 max attempts constants', () => {
    expect(EMAIL_VERIFICATION_OTP_TTL_MINUTES).toBe(15);
    expect(EMAIL_VERIFICATION_MAX_ATTEMPTS).toBe(5);
    expect(EMAIL_VERIFICATION_OTP_REGEX.test('012345')).toBe(true);
    expect(EMAIL_VERIFICATION_OTP_REGEX.test('12345')).toBe(false);
    expect(EMAIL_VERIFICATION_OTP_REGEX.test('12345a')).toBe(false);
  });

  it('normalizes email and rejects phone strings or malformed addresses', () => {
    expect(normalizeVerificationEmailInput('  An.Nguyen+VIP@Example.COM  ')).toBe('an.nguyen+vip@example.com');
    expect(isValidVerificationEmail('an.nguyen@example.com')).toBe(true);
    expect(isValidVerificationEmail('0912345678')).toBe(false);
    expect(isValidVerificationEmail('invalid-email@')).toBe(false);

    const parsed = PublicVerificationRequestSchema.parse({ email: '  Test.User@Cinora.vn ' });
    expect(parsed.email).toBe('test.user@cinora.vn');
  });

  it.each(['\u0000', '\u001f', '\u007f', '\u0085', '\u009f', '\ud800'])(
    'rejects embedded controls and malformed Unicode in both email verification requests',
    (invalidCharacter) => {
      const email = `first${invalidCharacter}last@example.com`;
      expect(isValidVerificationEmail(email)).toBe(false);
      expect(PublicVerificationRequestSchema.safeParse({ email }).success).toBe(false);
      expect(VerifyEmailOtpRequestSchema.safeParse({ email, otp: '012345' }).success).toBe(false);
    }
  );

  it('normalizes pasted 6-digit OTP preserving leading zeros and stripping spaces/hyphens', () => {
    expect(normalizeVerificationOtpInput(' 042 819 ')).toBe('042819');
    expect(normalizeVerificationOtpInput('000-123')).toBe('000123');
    const parsed = VerifyEmailOtpRequestSchema.parse({
      email: 'USER@Example.COM',
      otp: '042-819',
    });
    expect(parsed.email).toBe('user@example.com');
    expect(parsed.otp).toBe('042819');
  });

  it('preserves the opt-in requirement for an authenticated verify request', () => {
    const input = { email: ' USER@Example.COM ', otp: '042-819' };
    expect(VerifyEmailOtpRequestSchema.parse({ ...input, sessionMode: 'authenticated' })).toEqual({
      email: 'user@example.com',
      otp: '042819',
      sessionMode: 'authenticated',
    });
    expect(VerifyEmailOtpRequestSchema.parse(input)).not.toHaveProperty('sessionMode');
    expect(VerifyEmailOtpRequestSchema.safeParse({ ...input, sessionMode: 'unknown' }).success).toBe(false);
  });

  it('validates the optional displayed email for authenticated resend and preserves empty clients', () => {
    expect(AuthenticatedSendVerificationRequestSchema.parse({})).toEqual({});
    expect(AuthenticatedSendVerificationRequestSchema.parse({ email: ' USER@Example.COM ' })).toEqual({
      email: 'user@example.com',
    });
    for (const invalid of [[], null, { email: 'invalid' }, { email: 123 }, { recipient: 'user@example.com' }]) {
      expect(AuthenticatedSendVerificationRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('validates unified public responses and dual session verify outcomes', () => {
    const reqRes = PublicVerificationRequestResponseSchema.parse({
      accepted: true,
      message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
      cooldownSeconds: 60,
    });
    expect(reqRes.accepted).toBe(true);

    const authSend = AuthenticatedSendVerificationResponseSchema.parse({
      sent: false,
      alreadyVerified: true,
      message: 'Already verified',
      cooldownSeconds: 0,
    });
    expect(authSend.alreadyVerified).toBe(true);

    const guestSuccess = VerifyEmailOtpSuccessResponseSchema.parse({
      verified: true,
      sessionMode: 'unauthenticated',
      nextAction: 'login',
      message: 'OK',
    });
    expect(guestSuccess.user).toBeUndefined();

    const claimOk = InternalClaimCheckConsumeResponseSchema.parse({
      deliver: true,
      toEmail: 'customer@example.com',
      otp: '007420',
      expiresAt: '2026-11-30T10:15:00.000Z',
    });
    expect(claimOk.deliver).toBe(true);

    const eventOk = OutboxNotificationClaimCheckEventSchema.parse({
      schemaVersion: 1,
      eventId: '01945000-0000-7000-8000-000000000001',
      claimId: '01945000-0000-7000-8000-000000000002',
      purpose: 'EMAIL_VERIFICATION',
      emailVersion: 1,
      issuedAt: '2026-11-30T10:00:00.000Z',
      expiresAt: '2026-11-30T10:15:00.000Z',
    });
    expect(eventOk.purpose).toBe('EMAIL_VERIFICATION');
    expect(OutboxNotificationClaimCheckEventSchema.safeParse({
      ...eventOk,
      email: 'customer@example.com',
    }).success).toBe(false);
  });

  it('sanitizes returnTo paths against open redirects and sensitive param leaks (#13)', () => {
    expect(sanitizeInternalReturnPath('/booking/dune-2/seats?showtimeId=s1')).toBe(
      '/booking/dune-2/seats?showtimeId=s1'
    );
    expect(sanitizeInternalReturnPath('/booking/dune-2/seats?showtimeId=s1&token=leak&otp=001234&email=a@b.c#frag')).toBe(
      '/booking/dune-2/seats?showtimeId=s1'
    );
    expect(sanitizeInternalReturnPath('/showtimes/st-2/seats')).toBe('/showtimes/st-2/seats');
    expect(sanitizeInternalReturnPath('/showtimes/st-2/seats?movie=dune-2&cinema=cgv-vincom&time=21%3A00&showtimeId=ignored')).toBe(
      '/showtimes/st-2/seats?movie=dune-2&cinema=cgv-vincom&time=21%3A00'
    );
    expect(sanitizeInternalReturnPath('/showtimes/st-2/seats?movieId=dune-2&cinemaId=cgv-vincom&token=discarded')).toBe(
      '/showtimes/st-2/seats?movieId=dune-2&cinemaId=cgv-vincom'
    );
    expect(sanitizeInternalReturnPath('/showtimes/st-2/seats?movieId=a&movieId=b&cinemaId=invalid%20value')).toBe(
      '/showtimes/st-2/seats'
    );
    expect(sanitizeInternalReturnPath('/booking/dune-2/seats?showtimeId=s1&showtimeId=s2&time=99:99&cinema=bad%20value&note=private')).toBe(
      '/booking/dune-2/seats'
    );
    expect(sanitizeInternalReturnPath('/other/%2e%2e/profile')).toBeNull();
    expect(sanitizeInternalReturnPath('/profile')).toBe('/profile');
    expect(sanitizeInternalReturnPath('/profile?showtimeId=s1&unexpected=private#section')).toBe('/profile');
    expect(sanitizeInternalReturnPath('//evil.com')).toBeNull();
    expect(sanitizeInternalReturnPath('/%2f%2fevil.com')).toBeNull();
    expect(sanitizeInternalReturnPath('/%252f%252fevil.com')).toBeNull();
    expect(sanitizeInternalReturnPath('/booking/dune-2/../admin/seats')).toBeNull();
    expect(sanitizeInternalReturnPath('/auth/login')).toBeNull();
    expect(sanitizeInternalReturnPath('/profile\r\nSet-Cookie: bad=1')).toBeNull();
    expect(sanitizeInternalReturnPath('https://evil.com')).toBeNull();
    expect(sanitizeInternalReturnPath('javascript:alert(1)')).toBeNull();
    expect(sanitizeInternalReturnPath('/\\evil.com')).toBeNull();
  });
});
