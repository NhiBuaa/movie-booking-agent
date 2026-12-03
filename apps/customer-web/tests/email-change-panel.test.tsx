import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  AccountStatus,
  SessionMode,
  type AuthSnapshot,
  type CustomerProfileView,
  type GetCurrentEmailChangeResponse,
  type PendingEmailChangeView,
} from '@platform/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authClient } from '../src/lib/auth-client.ts';
import { profileClient } from '../src/lib/profile-client.ts';
import { EmailChangePanel } from '../src/features/profile/components/EmailChangePanel.tsx';
import { ProfileView } from '../src/features/profile/components/ProfileView.tsx';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => '/profile',
}));

const USER_A = '01955000-0000-7000-8000-000000000701';
const USER_B = '01955000-0000-7000-8000-000000000702';
const SESS_A = '01955000-0000-7000-8000-000000000801';
const SESS_B = '01955000-0000-7000-8000-000000000802';
const REQ_Y = '01955000-0000-7000-8000-000000000901';

function makePending(overrides: Partial<PendingEmailChangeView> = {}): PendingEmailChangeView {
  return {
    requestId: REQ_Y,
    stateVersion: 1,
    maskedCurrentEmail: 'al***@example.com',
    maskedNewEmail: 'ne***@example.com',
    status: 'PENDING_VERIFICATION',
    oldVerified: false,
    newVerified: false,
    readyToCommit: false,
    expiresAt: '2026-12-01T12:15:00.000Z',
    resendAvailableAt: '2026-12-01T12:01:00.000Z',
    belongsToCurrentSession: true,
    ...overrides,
  };
}

function makeProfile(overrides: Partial<CustomerProfileView> = {}): CustomerProfileView {
  return {
    userId: USER_A,
    email: 'alice@example.com',
    emailVerified: true,
    name: 'Alice Nguyen',
    phoneNumber: null,
    dateOfBirth: null,
    gender: null,
    accountStatus: AccountStatus.ACTIVE,
    version: 1,
    passwordUpdatedAt: '2026-12-01T09:00:00.000Z',
    passwordCompromised: false,
    observedAt: '2026-12-01T12:00:00.000Z',
    emailChangeRevision: 1,
    session: {
      id: SESS_A,
      mode: SessionMode.STANDARD,
      expiresAt: '2026-12-02T12:00:00.000Z',
      absoluteExpiresAt: '2026-12-02T18:00:00.000Z',
    },
    pendingEmailChange: null,
    ...overrides,
  };
}

describe('T028 & T032: EmailChangePanel R4a/R4b, OTP Paste, Q163, Cancel & Commit Flow', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('PR-30-R02: renders truthful unavailable notice by default without OTP promises or email-change inputs', () => {
    const mockGetCurrent = vi.spyOn(profileClient, 'getCurrentEmailChange');
    render(
      <EmailChangePanel
        profile={makeProfile({
          emailChangeRevision: 1,
          observedAt: new Date().toISOString(),
          pendingEmailChange: null,
        })}
        isReadOnly={false}
        onEmailCommitted={vi.fn()}
      />
    );
    const unavailable = screen.getByTestId('email-change-unavailable-notice');
    expect(unavailable).toHaveTextContent(/Tạm thời chưa khả dụng/i);
    expect(unavailable).toHaveTextContent(/không phát hành mã OTP đổi email/i);
    expect(screen.queryByTestId('toggle-email-change-btn')).toBeNull();
    expect(screen.queryByTestId('refresh-email-change-btn')).toBeNull();
    expect(screen.queryByTestId('email-change-initiate-form')).toBeNull();
    expect(screen.queryByTestId('email-change-pending-card')).toBeNull();
    expect(mockGetCurrent).not.toHaveBeenCalled();
  });

  it('PR-30-R02: hides stale pending email-change prompts when ProfileView defaults to emailChangeEnabled=false', async () => {
    const snapshot: AuthSnapshot = {
      user: {
        id: USER_A,
        email: 'alice@example.com',
        name: 'Alice Nguyen',
        emailVerified: true,
        accountStatus: AccountStatus.ACTIVE,
      },
      session: {
        id: SESS_A,
        mode: SessionMode.STANDARD,
        expiresAt: '2026-12-02T12:00:00.000Z',
        absoluteAt: undefined as never,
        absoluteExpiresAt: '2026-12-02T18:00:00.000Z',
      } as AuthSnapshot['session'],
    };
    vi.spyOn(authClient, 'getSession').mockResolvedValue(snapshot);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(
      makeProfile({
        emailChangeRevision: 2,
        pendingEmailChange: makePending(),
      })
    );
    render(<ProfileView />);
    await waitFor(() => {
      expect(screen.getByTestId('profile-email-display')).toHaveTextContent('alice@example.com');
    });
    expect(screen.getByTestId('email-change-unavailable-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('toggle-email-change-btn')).toBeNull();
    expect(screen.queryByTestId('email-change-pending-card')).toBeNull();
  });

  it('R4a probe (a) & (b): enforces expiresAt -1/0/+1ms, blocks expired higher-rev Y and stale backward local clock re-open', async () => {
    const expiresMs = Date.parse('2026-12-01T12:15:00.000Z');
    let nowMs = expiresMs - 1; // expiresAt - 1ms

    // 1. expiresAt - 1ms opens cleanly
    const { rerender } = render(
      <EmailChangePanel
        profile={makeProfile({
          emailChangeRevision: 1,
          observedAt: new Date(expiresMs - 10_000).toISOString(),
          pendingEmailChange: makePending(),
        })}
        isReadOnly={false}
        emailChangeEnabled
        onEmailCommitted={vi.fn()}
        getNowMs={() => nowMs}
      />
    );
    expect(screen.getByTestId('email-change-pending-card')).toBeInTheDocument();
    cleanup();

    // 2. Probe (a): at exact expiresAt (0ms) or +1ms, even a HIGHER revision snapshot Y MUST NOT open panel
    nowMs = expiresMs; // expiresAt + 0ms
    render(
      <EmailChangePanel
        profile={makeProfile({
          emailChangeRevision: 5,
          observedAt: new Date(expiresMs).toISOString(),
          pendingEmailChange: makePending(),
        })}
        isReadOnly={false}
        emailChangeEnabled
        onEmailCommitted={vi.fn()}
        getNowMs={() => nowMs}
      />
    );
    expect(screen.queryByTestId('email-change-pending-card')).toBeNull();
    cleanup();

    // 3. Probe (b): after applying post-expiry null at rev 1, a stale cached Y snapshot at rev 1
    //    cannot reopen panel even if local clock jumps backwards (`nowMs < expiresMs`), AND both orders work!
    nowMs = expiresMs + 1; // expiresAt + 1ms
    vi.spyOn(profileClient, 'getCurrentEmailChange')
      .mockResolvedValueOnce({
        userId: USER_A,
        sessionId: SESS_A,
        emailChangeRevision: 1,
        observedAt: new Date(expiresMs + 1).toISOString(),
        pendingRequest: null,
      } satisfies GetCurrentEmailChangeResponse)
      .mockResolvedValueOnce({
        userId: USER_A,
        sessionId: SESS_A,
        emailChangeRevision: 1,
        observedAt: new Date(expiresMs - 60_000).toISOString(),
        pendingRequest: makePending(),
      } satisfies GetCurrentEmailChangeResponse);

    const view = render(
      <EmailChangePanel
        profile={makeProfile({
          emailChangeRevision: 0,
          observedAt: new Date(expiresMs - 120_000).toISOString(),
          pendingEmailChange: null,
        })}
        isReadOnly={false}
        emailChangeEnabled
        onEmailCommitted={vi.fn()}
        getNowMs={() => nowMs}
      />
    );

    fireEvent.click(screen.getByTestId('refresh-email-change-btn'));
    await waitFor(() => {
      expect(profileClient.getCurrentEmailChange).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('email-change-pending-card')).toBeNull();

    // Move local clock backwards before expiresMs, then replay stale cached Y with same revision=1 -> MUST stay closed!
    nowMs = expiresMs - 30_000;
    fireEvent.click(screen.getByTestId('refresh-email-change-btn'));
    await waitFor(() => {
      expect(profileClient.getCurrentEmailChange).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByTestId('email-change-pending-card')).toBeNull();

    // Also test stale older /profile rerender after higher rev applied -> still stays closed
    view.rerender(
      <EmailChangePanel
        profile={makeProfile({
          emailChangeRevision: 0,
          observedAt: new Date(expiresMs - 120_000).toISOString(),
          pendingEmailChange: makePending(),
        })}
        isReadOnly={false}
        emailChangeEnabled
        onEmailCommitted={vi.fn()}
        getNowMs={() => nowMs}
      />
    );
    expect(screen.queryByTestId('email-change-pending-card')).toBeNull();
  });

  it('R4b isolates session B (sees null) & clears state cleanly when switching account A -> B', async () => {
    const profileA = makeProfile({ pendingEmailChange: makePending() });
    const { rerender } = render(
      <EmailChangePanel
        profile={profileA}
        isReadOnly={false}
        emailChangeEnabled
        onEmailCommitted={vi.fn()}
        getNowMs={() => Date.parse('2026-12-01T12:05:00.000Z')}
      />
    );
    expect(screen.getByTestId('email-change-pending-card')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('old-otp-input'), { target: { value: '123456' } });
    expect((screen.getByTestId('old-otp-input') as HTMLInputElement).value).toBe('123456');

    // Session B on same account sees null (SP-03 = A / R4b)
    rerender(
      <EmailChangePanel
        profile={makeProfile({
          session: { ...profileA.session, id: SESS_B },
          pendingEmailChange: null,
          emailChangeRevision: 2,
        })}
        isReadOnly={false}
        emailChangeEnabled
        onEmailCommitted={vi.fn()}
        getNowMs={() => Date.parse('2026-12-01T12:05:00.000Z')}
      />
    );
    expect(screen.queryByTestId('email-change-pending-card')).toBeNull();

    // Account B also starts fresh with empty form/panel
    rerender(
      <EmailChangePanel
        profile={makeProfile({
          userId: USER_B,
          email: 'bob@example.com',
          session: { ...profileA.session, id: '01955000-0000-7000-8000-000000000899' },
          pendingEmailChange: null,
          emailChangeRevision: 1,
        })}
        isReadOnly={false}
        emailChangeEnabled
        onEmailCommitted={vi.fn()}
        getNowMs={() => Date.parse('2026-12-01T12:05:00.000Z')}
      />
    );
    expect(screen.queryByTestId('email-change-pending-card')).toBeNull();
  });

  it('supports initiate -> 6-digit paste OLD & NEW OTPs -> cancel -> re-initiate -> commit preserving session A + Q163 link inside ProfileView', async () => {
    let nowMs = Date.parse('2026-12-01T12:05:00.000Z');
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const snapshot: AuthSnapshot = {
      user: {
        id: USER_A,
        email: 'alice@example.com',
        name: 'Alice Nguyen',
        emailVerified: true,
        accountStatus: AccountStatus.ACTIVE,
      },
      session: {
        id: SESS_A,
        mode: SessionMode.STANDARD,
        expiresAt: '2026-12-02T12:00:00.000Z',
        absoluteAt: undefined as never,
        absoluteExpiresAt: '2026-12-02T18:00:00.000Z',
      } as AuthSnapshot['session'],
    };

    vi.spyOn(authClient, 'getSession').mockResolvedValue(snapshot);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValue(makeProfile());

    const req1Id = '01955000-0000-7000-8000-000000000911';
    const req2Id = '01955000-0000-7000-8000-000000000912';

    const initiateSpy = vi
      .spyOn(profileClient, 'initiateEmailChange')
      .mockResolvedValueOnce({
        userId: USER_A,
        sessionId: SESS_A,
        emailChangeRevision: 2,
        observedAt: new Date(nowMs).toISOString(),
        request: makePending({ requestId: req1Id, stateVersion: 1 }),
        message: 'Nếu email mới hợp lệ, mã OTP 6 chữ số đã gửi tới 2 hộp thư.',
      })
      .mockResolvedValueOnce({
        userId: USER_A,
        sessionId: SESS_A,
        emailChangeRevision: 4,
        observedAt: new Date(nowMs + 5000).toISOString(),
        request: makePending({ requestId: req2Id, stateVersion: 1, maskedNewEmail: 'al***@cinora.vn' }),
        message: 'Nếu email mới hợp lệ, mã OTP 6 chữ số đã gửi tới 2 hộp thư.',
      });

    const cancelSpy = vi.spyOn(profileClient, 'cancelEmailChange').mockResolvedValueOnce({
      userId: USER_A,
      sessionId: SESS_A,
      requestId: req1Id,
      cancelled: true,
      status: 'CANCELLED',
      emailChangeRevision: 3,
      observedAt: new Date(nowMs + 2000).toISOString(),
    });

    const verifySpy = vi
      .spyOn(profileClient, 'verifyEmailChangeOtp')
      .mockResolvedValueOnce({
        userId: USER_A,
        sessionId: SESS_A,
        requestId: req2Id,
        emailChangeRevision: 5,
        observedAt: new Date(nowMs + 6000).toISOString(),
        verifiedSide: 'NEW',
        idempotentSideReplay: false,
        request: makePending({
          requestId: req2Id,
          stateVersion: 2,
          newVerified: true,
          oldVerified: false,
          readyToCommit: false,
          maskedNewEmail: 'al***@cinora.vn',
        }),
      })
      .mockResolvedValueOnce({
        userId: USER_A,
        sessionId: SESS_A,
        requestId: req2Id,
        emailChangeRevision: 6,
        observedAt: new Date(nowMs + 7000).toISOString(),
        verifiedSide: 'OLD',
        idempotentSideReplay: false,
        request: makePending({
          requestId: req2Id,
          stateVersion: 3,
          newVerified: true,
          oldVerified: true,
          readyToCommit: true,
          maskedNewEmail: 'al***@cinora.vn',
        }),
      });

    const commitSpy = vi.spyOn(profileClient, 'commitEmailChange').mockResolvedValueOnce({
      userId: USER_A,
      sessionId: SESS_A,
      requestId: req2Id,
      completed: true,
      newEmail: 'alice.new@cinora.vn',
      emailVerified: true,
      currentSessionPreserved: true,
      otherSessionsRevoked: true,
      idempotentReplay: false,
      emailChangeRevision: 7,
      observedAt: new Date(nowMs + 8000).toISOString(),
    });

    render(<ProfileView emailChangeEnabled />);
    await waitFor(() => {
      expect(screen.getByTestId('profile-email-display')).toHaveTextContent('alice@example.com');
    });

    // Open composer, submit initiate
    fireEvent.click(screen.getByTestId('toggle-email-change-btn'));
    expect(screen.getByTestId('email-change-neutral-policy-note')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Địa chỉ email mới'), { target: { value: 'alice.cancel@cinora.vn' } });
    fireEvent.change(screen.getByLabelText('Mật khẩu hiện tại'), { target: { value: 'Strong#Pass2026!' } });
    fireEvent.click(screen.getByTestId('submit-email-initiate-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('email-change-pending-card')).toBeInTheDocument();
    });
    expect(initiateSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('q163-help-link')).toHaveAttribute('href', '/help');
    expect(screen.getByTestId('q163-lost-mailbox-callout')).toHaveTextContent(/khôi phục hộp thư qua nhà cung cấp email/i);
    expect(screen.getByTestId('q163-lost-mailbox-callout')).toHaveTextContent(
      /không đổi tay email bằng mã QR, mã đơn hàng hay bằng chứng thanh toán/i
    );

    // Cancel req1 cleanly
    fireEvent.click(screen.getByTestId('cancel-email-change-btn'));
    await waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledWith({ requestId: req1Id });
    });
    expect(screen.queryByTestId('email-change-pending-card')).toBeNull();

    // Re-initiate req2
    nowMs += 5000;
    fireEvent.click(screen.getByTestId('toggle-email-change-btn'));
    fireEvent.change(screen.getByLabelText('Địa chỉ email mới'), { target: { value: 'alice.new@cinora.vn' } });
    fireEvent.change(screen.getByLabelText('Mật khẩu hiện tại'), { target: { value: 'Strong#Pass2026!' } });
    fireEvent.click(screen.getByTestId('submit-email-initiate-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('email-change-pending-card')).toBeInTheDocument();
    });

    // Paste full 6-digit OTP into NEW side first (`NEW -> OLD`) with formatted separators
    const newInput = screen.getByTestId('new-otp-input');
    fireEvent.paste(newInput, { clipboardData: { getData: () => ' 90-81 72 ' } });
    expect((newInput as HTMLInputElement).value).toBe('908172');
    fireEvent.click(screen.getByTestId('submit-new-otp-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('new-otp-status-badge')).toHaveTextContent(/Đã xác minh hộp thư mới/i);
    });
    expect(verifySpy).toHaveBeenCalledWith({ requestId: req2Id, side: 'NEW', otpCode: '908172' });

    // Paste 6-digit OTP into OLD side
    const oldInput = screen.getByTestId('old-otp-input');
    fireEvent.paste(oldInput, { clipboardData: { getData: () => '123456' } });
    fireEvent.click(screen.getByTestId('submit-old-otp-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('commit-email-change-btn')).toBeInTheDocument();
    });

    // Commit email change -> updates displayed email while keeping user signed in on Session A
    fireEvent.click(screen.getByTestId('commit-email-change-btn'));
    await waitFor(() => {
      expect(commitSpy).toHaveBeenCalledWith({ requestId: req2Id });
      expect(screen.getByTestId('profile-email-display')).toHaveTextContent('alice.new@cinora.vn');
    });
    expect(screen.queryByTestId('profile-error')).toBeNull();
    dateNowSpy.mockRestore();
  });
});
