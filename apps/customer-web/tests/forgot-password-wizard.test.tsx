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
    render(<ForgotPasswordWizardView onSessionCacheFence={fenceSpy} />);

    // Step 1: Hotline 1900-CINORA present
    expect(screen.getByTestId('recovery-support-hotline-card')).toHaveTextContent('1900-CINORA');

    fireEvent.change(screen.getByTestId('recovery-email-input'), {
      target: { value: '  Alice.Cinora@EXAMPLE.COM ' },
    });
    fireEvent.click(screen.getByTestId('recovery-send-otp-btn'));

    // Step 2: Entered normalized email + Guest D-01 + aria-live
    await waitFor(() => expect(screen.getByTestId('recovery-entered-email')).toHaveTextContent('alice.cinora@example.com'));
    expect(screen.getByTestId('recovery-guest-discovery-btn')).toHaveAttribute('href', '/movies');
    expect(screen.getByTestId('recovery-otp-aria-live')).toHaveAttribute('aria-live', 'polite');

    // Paste formatted OTP preserving leading zero ('012-345')
    fireEvent.paste(screen.getByTestId('recovery-otp-box-0'), {
      clipboardData: { getData: () => '012-345' },
    } as unknown as ClipboardEvent);

    for (let i = 0; i < 6; i += 1) {
      expect((screen.getByTestId(`recovery-otp-box-${i}`) as HTMLInputElement).value).toBe('012345'[i]);
    }

    fireEvent.click(screen.getByTestId('recovery-verify-otp-btn'));

    // Step 3: Reached without storing resetGrantToken in Web Storage or URL
    await waitFor(() => expect(screen.getByTestId('recovery-new-password-input')).toBeInTheDocument());
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(window.location.href).not.toContain('rgt_ram_only_secret_token_001');

    // Verify Sakuga data attribute ONLY on Step 3 eye toggles (2 buttons)
    const sakugaButtons = document.querySelectorAll('[data-sakuga-button]');
    expect(sakugaButtons.length).toBe(2);

    const strongPwd = 'CinoraDarkCinemaStrongPassword#2026';
    fireEvent.change(screen.getByTestId('recovery-new-password-input'), { target: { value: strongPwd } });
    fireEvent.change(screen.getByTestId('recovery-confirm-password-input'), { target: { value: strongPwd } });
    fireEvent.click(screen.getByTestId('recovery-save-password-btn'));

    await waitFor(() => expect(screen.getByTestId('recovery-done-panel')).toBeInTheDocument());
    expect(fenceSpy).toHaveBeenCalledWith({ currentClientSessionInvalidated: true });
    expect(screen.getByTestId('recovery-go-login-btn')).toHaveAttribute('href', '/auth/login');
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
    expect(screen.getByTestId('recovery-resend-otp-btn')).toBeEnabled();

    // Launch slow verify-otp, then immediately click "Thay đổi địa chỉ email"
    fireEvent.paste(screen.getByTestId('recovery-otp-box-0'), {
      clipboardData: { getData: () => '123456' },
    } as unknown as ClipboardEvent);
    fireEvent.click(screen.getByTestId('recovery-verify-otp-btn'));
    expect(fetchMock).toHaveBeenCalledTimes(2);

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
});
