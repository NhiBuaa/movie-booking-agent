import { AuthErrorCode } from '@platform/contracts';
import { AuthClientError } from '../../../lib/auth-client.ts';

/**
 * Validates post-login redirect targets per A-03 FR-015.
 * Accepts only same-app relative routes and avoids looping back into `/auth/*`.
 */
export function resolveSafePostLoginPath(nextParam: string | null | undefined, fallback = '/'): string {
  if (!nextParam || typeof nextParam !== 'string') {
    return fallback;
  }

  const trimmed = nextParam.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return fallback;
  }
  if (trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return fallback;
  }

  let candidate: string;
  try {
    // Decode once to inspect encoded open-redirect attempts such as `/%2f/evil.example`
    const decoded = decodeURIComponent(trimmed);
    if (!decoded.startsWith('/') || decoded.startsWith('//') || decoded.includes('\\')) {
      return fallback;
    }
    const parsed = new URL(trimmed, 'http://local.cinora');
    if (parsed.origin !== 'http://local.cinora') {
      return fallback;
    }
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) {
      return fallback;
    }
    if (parsed.pathname === '/auth' || parsed.pathname.startsWith('/auth/')) {
      return fallback;
    }
    candidate = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }

  return candidate;
}

export function mapLoginErrorToVietnamese(error: unknown, options: { isMfaStep?: boolean } = {}): string {
  if (error instanceof AuthClientError) {
    switch (error.code) {
      case AuthErrorCode.INVALID_CREDENTIALS:
        return options.isMfaStep
          ? 'Mã xác thực hai lớp không đúng hoặc phiên thử thách đã hết hạn.'
          : 'Email, số điện thoại hoặc mật khẩu không đúng.';
      case AuthErrorCode.AUTH_RATE_LIMITED: {
        if (error.retryAfterSeconds && error.retryAfterSeconds > 0) {
          const waitText =
            error.retryAfterSeconds >= 60
              ? `${Math.ceil(error.retryAfterSeconds / 60)} phút`
              : `${error.retryAfterSeconds} giây`;
          return `Bạn đã thử đăng nhập quá nhiều lần. Vui lòng thử lại sau ${waitText}.`;
        }
        return 'Bạn đã thử đăng nhập quá nhiều lần. Vui lòng thử lại sau ít phút.';
      }
      case AuthErrorCode.AUTH_BUSY:
        return 'Hệ thống xác thực đang tiếp nhận nhiều yêu cầu. Vui lòng thử lại sau giây lát.';
      case AuthErrorCode.AUTH_UNAVAILABLE:
        return 'Dịch vụ đăng nhập hiện tạm thời gián đoạn. Vui lòng thử lại sau.';
      case AuthErrorCode.BAD_REQUEST:
        return 'Vui lòng nhập email hoặc số điện thoại hợp lệ và mật khẩu để đăng nhập.';
      case AuthErrorCode.FORBIDDEN:
        return 'Yêu cầu đăng nhập bị từ chối bởi chính sách bảo mật nguồn.';
      case AuthErrorCode.ACCOUNT_ACTION_RESTRICTED:
        return 'Tài khoản thuộc diện yêu cầu xác thực hai yếu tố (MFA), hiện chưa khả dụng trong phiên bản này.';
      case AuthErrorCode.PAYLOAD_TOO_LARGE:
        return 'Dữ liệu gửi lên vượt quá giới hạn cho phép.';
      default:
        return 'Không thể đăng nhập lúc này. Vui lòng thử lại sau.';
    }
  }

  return 'Không thể kết nối tới dịch vụ đăng nhập. Vui lòng thử lại sau.';
}
