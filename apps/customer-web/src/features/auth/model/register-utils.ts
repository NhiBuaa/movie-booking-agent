import {
  CANONICAL_EMAIL_REGEX,
  CustomerRegistrationErrorCode,
  VIETNAMESE_PHONE_REGEX,
  validateCustomerPasswordClient,
} from '@platform/contracts';
import { RegistrationClientError } from '../../../lib/auth-client.ts';

export interface RegistrationFormValues {
  fullName: string;
  phone: string;
  email: string;
  password: string;
  confirmPassword: string;
  acceptedTerms: boolean;
}

export type RegistrationFieldKey =
  | 'fullName'
  | 'phone'
  | 'email'
  | 'password'
  | 'confirmPassword'
  | 'terms';

export type RegistrationFieldErrors = Partial<Record<RegistrationFieldKey, string>>;

export function compactOptionalPhone(rawPhone: string): string | undefined {
  const compacted = rawPhone.replace(/[\s.-]/g, '').trim();
  return compacted.length > 0 ? compacted : undefined;
}

export function validateRegistrationFormClient(values: RegistrationFormValues): {
  valid: boolean;
  fieldErrors: RegistrationFieldErrors;
  summaryMessage?: string;
  compactedPhone?: string;
} {
  const fieldErrors: RegistrationFieldErrors = {};

  const trimmedName = values.fullName.trim();
  if (trimmedName.length === 0) {
    fieldErrors.fullName = 'Vui lòng nhập họ và tên đầy đủ.';
  } else if (trimmedName.length > 100) {
    fieldErrors.fullName = 'Họ và tên không được vượt quá 100 ký tự.';
  }

  const compactedPhone = compactOptionalPhone(values.phone);
  if (compactedPhone !== undefined && !VIETNAMESE_PHONE_REGEX.test(compactedPhone)) {
    fieldErrors.phone =
      'Số điện thoại không đúng định dạng số di động Việt Nam (ví dụ: 0912345678 hoặc +84912345678).';
  }

  const trimmedEmail = values.email.trim().toLowerCase();
  if (trimmedEmail.length === 0) {
    fieldErrors.email = 'Vui lòng nhập địa chỉ email.';
  } else if (trimmedEmail.length > 254 || !CANONICAL_EMAIL_REGEX.test(trimmedEmail)) {
    fieldErrors.email = 'Địa chỉ email không đúng định dạng hợp lệ.';
  }

  const pwdCheck = validateCustomerPasswordClient(values.password);
  if (!pwdCheck.valid) {
    fieldErrors.password =
      pwdCheck.message ?? 'Mật khẩu phải có độ dài từ 15 đến 128 ký tự.';
  }

  if (values.confirmPassword.length === 0) {
    fieldErrors.confirmPassword = 'Vui lòng nhập lại mật khẩu để xác nhận.';
  } else if (values.confirmPassword.normalize('NFC') !== values.password.normalize('NFC')) {
    fieldErrors.confirmPassword = 'Mật khẩu xác nhận không khớp với mật khẩu khởi tạo.';
  }

  if (!values.acceptedTerms) {
    fieldErrors.terms =
      'Bạn cần đồng ý với Điều khoản dịch vụ và Chính sách bảo mật trước khi tạo tài khoản.';
  }

  const firstMessage =
    fieldErrors.fullName ??
    fieldErrors.phone ??
    fieldErrors.email ??
    fieldErrors.password ??
    fieldErrors.confirmPassword ??
    fieldErrors.terms;

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    summaryMessage: firstMessage,
    compactedPhone,
  };
}

export function mapRegistrationErrorToUi(error: unknown): {
  summaryMessage: string;
  fieldErrors: RegistrationFieldErrors;
} {
  if (error instanceof RegistrationClientError) {
    const mappedFields: RegistrationFieldErrors = {};
    if (error.fieldErrors) {
      if (error.fieldErrors.fullName) mappedFields.fullName = error.fieldErrors.fullName;
      if (error.fieldErrors.phone) mappedFields.phone = error.fieldErrors.phone;
      if (error.fieldErrors.email) mappedFields.email = error.fieldErrors.email;
      if (error.fieldErrors.password) mappedFields.password = error.fieldErrors.password;
    }

    if (error.code === CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED) {
      if (error.retryAfterSeconds && error.retryAfterSeconds > 0) {
        const waitText =
          error.retryAfterSeconds >= 60
            ? `${Math.ceil(error.retryAfterSeconds / 60)} phút`
            : `${error.retryAfterSeconds} giây`;
        return {
          summaryMessage: `Bạn đã gửi yêu cầu đăng ký quá nhiều lần. Vui lòng thử lại sau ${waitText}.`,
          fieldErrors: mappedFields,
        };
      }
      return {
        summaryMessage: error.message,
        fieldErrors: mappedFields,
      };
    }

    if (error.code === CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE) {
      return {
        summaryMessage:
          'Dịch vụ đăng ký hiện tạm thời không khả dụng. Vui lòng thử lại sau ít phút.',
        fieldErrors: mappedFields,
      };
    }

    return {
      summaryMessage: error.message,
      fieldErrors: mappedFields,
    };
  }

  return {
    summaryMessage: 'Không thể kết nối tới hệ thống đăng ký. Vui lòng thử lại sau.',
    fieldErrors: {},
  };
}
