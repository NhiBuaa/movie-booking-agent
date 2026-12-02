import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForgotPasswordWizardView } from '../src/features/auth/components/ForgotPasswordWizardView.tsx';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: React.ReactNode;
    [k: string]: unknown;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

describe('T039 — ForgotPasswordWizardView 3-Step Flow, Stale Guard & Zero-Auto-Resend', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('completes 3-step recovery with leading-zero OTP paste, RAM-only resetGrantToken, Hotline 1900-CINORA, Guest D-01, and cache fence', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            message: 'Accepted',
            cooldownSeconds: 60,
            estimatedExpiryMinutes: 15,
          }),
          { status: 202, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            verified: true,
            resetGrantToken: 'rgt_ram_only_secret_token_001',
            grantExpiresAt: '2026-11-30T19:30:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            message: 'Updated',
            identityPasswordUpdated: true,
            identitySessionsRevoked: true,
            coreSyncStatus: 'PENDING_PROPAGATION',
            nextStep: 'SIGN_IN_REQUIRED',
            revokedClientSessionMatched: true,
            currentClientSessionInvalidated: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );

    const fenceSpy = vi.fn(async () => undefined);
    const { container } = render(<ForgotPasswordWizardView onSessionCacheFence={fenceSpy} />);

    // Persistent Sakuga scope + single wedges & FX canvas live at the wizard wrapper across all steps
    expect(container.firstElementChild?.className).toContain('scope');
    expect(document.querySelectorAll('[data-sakuga-wedges]').length).toBe(1);
    expect(document.querySelectorAll('[data-sakuga-fx-canvas]').length).toBe(1);

    // Step 1: Hotline 1900-CINORA present, Input + Primary CTA have Sakuga, 0 Secondary buttons, exit link plain
    expect(screen.getByTestId('recovery-support-hotline-card')).toHaveTextContent('1900-CINORA');
    expect(document.querySelectorAll('[data-sakuga-button]').length).toBe(0);
    expect(Array.from(document.querySelectorAll('[data-sakuga-input]')).map((el) => el.getAttribute('data-testid'))).toEqual([
      'recovery-email-input',
    ]);
    expect(
      Array.from(document.querySelectorAll('[data-sakuga-primary-button]')).map((el) => el.getAttribute('data-testid'))
    ).toEqual(['recovery-send-otp-btn']);
    expect(screen.getByTestId('recovery-back-to-login-link')).not.toHaveAttribute('data-sakuga-button');
    expect(screen.getByTestId('recovery-back-to-login-link')).not.toHaveAttribute('data-sakuga-primary-button');

    fireEvent.change(screen.getByTestId('recovery-email-input'), {
      target: { value: '  Alice.Cinora@EXAMPLE.COM ' },
    });
    fireEvent.click(screen.getByTestId('recovery-send-otp-btn'));

    // Step 2: Entered normalized email + Guest D-01 + aria-live
    await waitFor(() => expect(screen.getByTestId('recovery-entered-email')).toHaveTextContent('alice.cinora@example.com'));
    expect(screen.getByTestId('recovery-guest-discovery-btn')).toHaveAttribute('href', '/movies');
    expect(screen.getByTestId('recovery-otp-aria-live')).toHaveAttribute('aria-live', 'polite');
    expect(document.querySelectorAll('[data-sakuga-wedges]').length).toBe(1);
    expect(document.querySelectorAll('[data-sakuga-fx-canvas]').length).toBe(1);

    // During cooldown: Step 2 uses Secondary on "Thay đổi địa chỉ email", Input on 6 OTP boxes, Primary on "Xác thực OTP", Guest link plain
    const step2CooldownSakuga = Array.from(document.querySelectorAll('[data-sakuga-button]')).map((el) =>
      el.getAttribute('data-testid')
    );
    expect(step2CooldownSakuga).toEqual(['recovery-change-email-btn']);
    expect(document.querySelectorAll('[data-sakuga-input]').length).toBe(6);
    expect(
      Array.from(document.querySelectorAll('[data-sakuga-primary-button]')).map((el) => el.getAttribute('data-testid'))
    ).toEqual(['recovery-verify-otp-btn']);
    expect(screen.getByTestId('recovery-guest-discovery-btn')).not.toHaveAttribute('data-sakuga-button');
    expect(screen.getByTestId('recovery-guest-discovery-btn')).not.toHaveAttribute('data-sakuga-primary-button');

    // Paste formatted OTP preserving leading zero ('012-345')
    fireEvent.paste(screen.getByTestId('recovery-otp-box-0'), {
      clipboardData: { getData: () => '012-345' },
    } as unknown as ClipboardEvent);

    for (let i = 0; i < 6; i += 1) {
      expect((screen.getByTestId(`recovery-otp-box-${i}`) as HTMLInputElement).value).toBe('012345'[i]);
    }


    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/auth/forgot-password/verify-otp');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      email: 'alice.cinora@example.com',
      otpCode: '012345',
    });

    // Step 3: Reached without storing resetGrantToken in Web Storage or URL
    await waitFor(() => expect(screen.getByTestId('recovery-new-password-input')).toBeInTheDocument());
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(window.location.href).not.toContain('rgt_ram_only_secret_token_001');
    expect(document.querySelectorAll('[data-sakuga-wedges]').length).toBe(1);
    expect(document.querySelectorAll('[data-sakuga-fx-canvas]').length).toBe(1);

    // Verify Sakuga controls in Step 3: Secondary on eye toggles, Input on both passwords, Primary on save CTA
    const step3Sakuga = Array.from(document.querySelectorAll('[data-sakuga-button]')).map((el) =>
      el.getAttribute('data-testid')
    );
    expect(step3Sakuga).toEqual(['recovery-toggle-new-password', 'recovery-toggle-confirm-password']);
    expect(Array.from(document.querySelectorAll('[data-sakuga-input]')).map((el) => el.getAttribute('data-testid'))).toEqual([
      'recovery-new-password-input',
      'recovery-confirm-password-input',
    ]);
    expect(
      Array.from(document.querySelectorAll('[data-sakuga-primary-button]')).map((el) => el.getAttribute('data-testid'))
    ).toEqual(['recovery-save-password-btn']);

    const strongPwd = 'CinoraDarkCinemaStrongPassword#2026';
    fireEvent.change(screen.getByTestId('recovery-new-password-input'), { target: { value: strongPwd } });
    fireEvent.change(screen.getByTestId('recovery-confirm-password-input'), { target: { value: strongPwd } });
    fireEvent.click(screen.getByTestId('recovery-save-password-btn'));

    await waitFor(() => expect(screen.getByTestId('recovery-done-panel')).toBeInTheDocument());
    expect(fenceSpy).toHaveBeenCalledWith({ currentClientSessionInvalidated: true });
    expect(screen.getByTestId('recovery-go-login-btn')).toHaveAttribute('href', '/auth/login');
    expect(document.querySelectorAll('[data-sakuga-button]').length).toBe(0);
    expect(document.querySelectorAll('[data-sakuga-primary-button]').length).toBe(0);
    expect(document.querySelectorAll('[data-sakuga-input]').length).toBe(0);
    expect(document.querySelectorAll('[data-sakuga-wedges]').length).toBe(1);
    expect(document.querySelectorAll('[data-sakuga-fx-canvas]').length).toBe(1);
  });

  it('verifies on the sixth typed digit once and waits for user action after a rejection', async () => {
    let finishVerification!: (response: Response) => void;
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishVerification = resolve; }))
      .mockResolvedValueOnce(Response.json({
        success: true,
        verified: true,
        resetGrantToken: 'rgt_ram_only_secret_token_002',
        grantExpiresAt: '2026-11-30T19:30:00.000Z',
      }));
    vi.stubGlobal('fetch', fetchMock);

    render(<ForgotPasswordWizardView />);
    fireEvent.change(screen.getByTestId('recovery-email-input'), { target: { value: 'customer@example.test' } });
    fireEvent.click(screen.getByTestId('recovery-send-otp-btn'));
    const firstDigit = await screen.findByTestId('recovery-otp-box-0');
    for (const malformed of ['0123457', '01234x5']) {
      fireEvent.paste(firstDigit, { clipboardData: { getData: () => malformed } });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    for (const [index, digit] of [...'01234'].entries()) {
      fireEvent.change(screen.getByTestId(`recovery-otp-box-${index}`), { target: { value: digit } });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const lastDigit = screen.getByTestId('recovery-otp-box-5');
    fireEvent.change(lastDigit, { target: { value: '5' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lastDigit).toHaveAttribute('readonly');
    fireEvent.submit(lastDigit.closest('form')!);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => finishVerification(Response.json({ message: 'Mã OTP không hợp lệ.' }, { status: 400 })));
    expect(screen.getByRole('alert')).toHaveTextContent('Mã OTP không hợp lệ.');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId('recovery-verify-otp-btn'));
    const heading = await screen.findByRole('heading', { name: 'Thiết Lập Mật Khẩu Mới' });
    expect(heading).toHaveFocus();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('discards stale in-flight response via recoveryFlowSeqRef when user changes email and never auto-resends after cooldown', async () => {
    vi.useFakeTimers();
    let resolveSlowRequest!: (res: Response) => void;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveSlowRequest = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<ForgotPasswordWizardView />);

    fireEvent.change(screen.getByTestId('recovery-email-input'), {
      target: { value: 'first@example.com' },
    });
    fireEvent.click(screen.getByTestId('recovery-send-otp-btn'));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Trigger valid quick sequence: resolve first -> Step 2 -> verify slow -> click "Thay đổi địa chỉ email"
    await act(async () => {
      resolveSlowRequest(
        new Response(JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      );
    });
    expect(screen.getByTestId('recovery-entered-email')).toBeInTheDocument();

    // Advance 61s to verify cooldown hits 0 WITHOUT any automatic resend fetch call!
    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const resendBtn = screen.getByTestId('recovery-resend-otp-btn');
    expect(resendBtn).toBeEnabled();
    expect(resendBtn).toHaveAttribute('data-sakuga-button');

    // Launch in-flight resend -> disabled button drops Sakuga until cooldown resets
    fireEvent.click(resendBtn);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('recovery-resend-otp-btn')).toBeDisabled();
    expect(screen.getByTestId('recovery-resend-otp-btn')).not.toHaveAttribute('data-sakuga-button');

    await act(async () => {
      resolveSlowRequest(
        new Response(JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      );
    });

    // Launch slow verify-otp, then immediately click "Thay đổi địa chỉ email"
    fireEvent.paste(screen.getByTestId('recovery-otp-box-0'), {
      clipboardData: { getData: () => '123456' },
    } as unknown as ClipboardEvent);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByTestId('recovery-change-email-btn'));
    expect(screen.getByTestId('recovery-email-input')).toBeInTheDocument();

    // Stale verify-otp 200 response resolves late -> MUST be discarded by recoveryFlowSeqRef!
    await act(async () => {
      resolveSlowRequest(
        new Response(
          JSON.stringify({
            success: true,
            verified: true,
            resetGrantToken: 'rgt_stale_should_be_ignored',
            grantExpiresAt: '2026-11-30T19:30:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
    });
    expect(screen.getByTestId('recovery-email-input')).toBeInTheDocument();
    expect(screen.queryByTestId('recovery-new-password-input')).not.toBeInTheDocument();
  });

  it('Finding 8: coordinates verify/resend, discards old verify resolving AFTER resend without clearing active busy state', async () => {
    vi.useFakeTimers();
    const pendingFetches: Array<{ url: string; resolve: (r: Response) => void }> = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      (input) =>
        new Promise<Response>((resolve) => {
          pendingFetches.push({ url: String(input), resolve });
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<ForgotPasswordWizardView />);
    fireEvent.change(screen.getByTestId('recovery-email-input'), {
      target: { value: 'race@example.com' },
    });
    fireEvent.click(screen.getByTestId('recovery-send-otp-btn'));

    // Resolve Step 1 request -> Step 2 (60s cooldown)
    await act(async () => {
      pendingFetches[0]!.resolve(
        new Response(JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      );
    });

    // Advance cooldown to 0
    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });
    expect(screen.getByTestId('recovery-resend-otp-btn')).toBeEnabled();

    // Start slow Verify (request #1), then click Resend (#2) while Verify is still pending
    fireEvent.paste(screen.getByTestId('recovery-otp-box-0'), {
      clipboardData: { getData: () => '111111' },
    } as unknown as ClipboardEvent);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId('recovery-resend-otp-btn'));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // While resending=true, both resend AND verify buttons are disabled in UI + handler blocks verify
    expect(screen.getByTestId('recovery-resend-otp-btn')).toBeDisabled();
    expect(screen.getByTestId('recovery-verify-otp-btn')).toBeDisabled();

    // Old Verify resolves 200 LATE -> MUST be discarded & its finally MUST NOT clear resending=true!
    await act(async () => {
      pendingFetches[1]!.resolve(
        new Response(
          JSON.stringify({
            success: true,
            verified: true,
            resetGrantToken: 'rgt_old_cycle_should_be_dropped',
            grantExpiresAt: '2026-12-01T12:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
    });

    expect(screen.queryByTestId('recovery-new-password-input')).not.toBeInTheDocument();
    expect(screen.getByTestId('recovery-resend-otp-btn')).toBeDisabled();

    // Now Resend #2 completes -> stays on Step 2 with refreshed cooldown
    await act(async () => {
      pendingFetches[2]!.resolve(
        new Response(JSON.stringify({ success: true, message: 'Resent', cooldownSeconds: 60 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      );
    });
    expect(screen.getByTestId('recovery-resend-cooldown')).toBeInTheDocument();
  });

  it('Finding 8: handles INVALID_OR_EXPIRED_RESET_GRANT by wiping grant/passwords and returning to Step 2 keeping email & cooldown', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            verified: true,
            resetGrantToken: 'rgt_expired_token_001',
            grantExpiresAt: '2026-12-01T12:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            code: 'INVALID_OR_EXPIRED_RESET_GRANT',
            message: 'Phiên đặt lại mật khẩu đã hết hạn.',
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            verified: true,
            resetGrantToken: 'rgt_fresh_token_002',
            grantExpiresAt: '2026-12-01T12:05:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    render(<ForgotPasswordWizardView />);
    fireEvent.change(screen.getByTestId('recovery-email-input'), {
      target: { value: 'expired.grant@example.com' },
    });
    fireEvent.click(screen.getByTestId('recovery-send-otp-btn'));
    await waitFor(() => expect(screen.getByTestId('recovery-entered-email')).toBeInTheDocument());

    fireEvent.paste(screen.getByTestId('recovery-otp-box-0'), {
      clipboardData: { getData: () => '012345' },
    } as unknown as ClipboardEvent);
    await waitFor(() => expect(screen.getByTestId('recovery-new-password-input')).toBeInTheDocument());

    const strongPwd = 'BrandNewStrongPassphrase2026!';
    fireEvent.change(screen.getByTestId('recovery-new-password-input'), { target: { value: strongPwd } });
    fireEvent.change(screen.getByTestId('recovery-confirm-password-input'), { target: { value: strongPwd } });
    fireEvent.click(screen.getByTestId('recovery-save-password-btn'));

    // Returns to Step 2 (OTP), keeping email & cooldown, showing clear OTP/error & clearing Step 3 state
    await waitFor(() => expect(screen.getByTestId('recovery-step2-error')).toBeInTheDocument());
    expect(screen.getByTestId('recovery-entered-email')).toHaveTextContent('expired.grant@example.com');
    expect(screen.getByTestId('recovery-resend-cooldown')).toBeInTheDocument();
    expect(screen.queryByTestId('recovery-new-password-input')).not.toBeInTheDocument();

    // If user verifies a fresh OTP, Step 3 inputs start cleanly empty
    fireEvent.paste(screen.getByTestId('recovery-otp-box-0'), {
      clipboardData: { getData: () => '654321' },
    } as unknown as ClipboardEvent);
    await waitFor(() => expect(screen.getByTestId('recovery-new-password-input')).toHaveValue(''));
    expect(screen.getByTestId('recovery-confirm-password-input')).toHaveValue('');
  });

  it('Finding 8: handles confirm ACK loss -> neutral notice + login link (no auto-resend) -> retry INVALID_OR_EXPIRED_RESET_GRANT; and isolates post-200 cache errors', async () => {
    // Part A: Confirm loses ACK, user retries and receives INVALID_OR_EXPIRED_RESET_GRANT
    const fetchMockA = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            verified: true,
            resetGrantToken: 'rgt_ack_loss_001',
            grantExpiresAt: '2026-12-01T12:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockRejectedValueOnce(new Error('NETWORK_TIMEOUT_LOST_ACK'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            code: 'INVALID_OR_EXPIRED_RESET_GRANT',
            message: 'Grant already consumed',
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )
      );
    vi.stubGlobal('fetch', fetchMockA);

    const viewA = render(<ForgotPasswordWizardView />);
    fireEvent.change(screen.getByTestId('recovery-email-input'), {
      target: { value: 'ack.loss@example.com' },
    });
    fireEvent.click(screen.getByTestId('recovery-send-otp-btn'));
    await waitFor(() => expect(screen.getByTestId('recovery-entered-email')).toBeInTheDocument());

    fireEvent.paste(screen.getByTestId('recovery-otp-box-0'), {
      clipboardData: { getData: () => '012345' },
    } as unknown as ClipboardEvent);
    await waitFor(() => expect(screen.getByTestId('recovery-new-password-input')).toBeInTheDocument());

    const pwd = 'AckLossStrongPassword2026!';
    fireEvent.change(screen.getByTestId('recovery-new-password-input'), { target: { value: pwd } });
    fireEvent.change(screen.getByTestId('recovery-confirm-password-input'), { target: { value: pwd } });
    fireEvent.click(screen.getByTestId('recovery-save-password-btn'));

    // Neutral uncertain notice + "Thử đăng nhập" link; ZERO automatic resend call
    await waitFor(() => expect(screen.getByTestId('recovery-step3-error')).toBeInTheDocument());
    expect(screen.getByTestId('recovery-try-login-link')).toHaveAttribute('href', '/auth/login');
    expect(fetchMockA).toHaveBeenCalledTimes(3);

    // Retry confirm -> Identity consumed grant on the lost-ACK attempt -> 400 INVALID_OR_EXPIRED_RESET_GRANT -> Step 2 keeping Try Login link
    fireEvent.click(screen.getByTestId('recovery-save-password-btn'));
    await waitFor(() => expect(screen.getByTestId('recovery-step2-error')).toBeInTheDocument());
    expect(screen.getByTestId('recovery-try-login-link')).toHaveAttribute('href', '/auth/login');
    expect(fetchMockA).toHaveBeenCalledTimes(4);
    viewA.unmount();

    // Part B: Identity returns 200 OK, but client storage/cache cleanup throws -> STILL reaches DONE with separate cache warning!
    const fetchMockB = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            verified: true,
            resetGrantToken: 'rgt_cache_fail_002',
            grantExpiresAt: '2026-12-01T12:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            message: 'Updated',
            identityPasswordUpdated: true,
            identitySessionsRevoked: true,
            coreSyncStatus: 'PENDING_PROPAGATION',
            nextStep: 'SIGN_IN_REQUIRED',
            revokedClientSessionMatched: true,
            currentClientSessionInvalidated: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
    vi.stubGlobal('fetch', fetchMockB);

    render(
      <ForgotPasswordWizardView
        onSessionCacheFence={async () => {
          throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
        }}
      />
    );
    fireEvent.change(screen.getByTestId('recovery-email-input'), {
      target: { value: 'cache.err@example.com' },
    });
    fireEvent.click(screen.getByTestId('recovery-send-otp-btn'));
    await waitFor(() => expect(screen.getByTestId('recovery-entered-email')).toBeInTheDocument());

    fireEvent.paste(screen.getByTestId('recovery-otp-box-0'), {
      clipboardData: { getData: () => '012345' },
    } as unknown as ClipboardEvent);
    await waitFor(() => expect(screen.getByTestId('recovery-new-password-input')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('recovery-new-password-input'), { target: { value: pwd } });
    fireEvent.change(screen.getByTestId('recovery-confirm-password-input'), { target: { value: pwd } });
    fireEvent.click(screen.getByTestId('recovery-save-password-btn'));

    await waitFor(() => expect(screen.getByTestId('recovery-done-panel')).toBeInTheDocument());
    expect(screen.getByTestId('recovery-cache-cleanup-warning')).toBeInTheDocument();
    expect(screen.getByTestId('recovery-go-login-btn')).toHaveAttribute('href', '/auth/login');
  });
});
