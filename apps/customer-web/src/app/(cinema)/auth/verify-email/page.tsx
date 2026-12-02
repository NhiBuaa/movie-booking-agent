import type { Metadata } from 'next';
import { sanitizeInternalReturnPath } from '@platform/contracts';
import { VerifyEmailView } from '@/features/auth/components/VerifyEmailView';

export const metadata: Metadata = {
  title: 'Xác minh email | CinoraAgent',
  description: 'Nhập mã OTP 6 chữ số để xác minh địa chỉ email tài khoản hội viên CineMember.',
};

interface VerifyEmailPageProps {
  searchParams?: Promise<{ returnTo?: string | string[] }>;
}

export default async function VerifyEmailPage({ searchParams }: VerifyEmailPageProps) {
  const resolved = searchParams ? await searchParams : undefined;
  const rawReturnTo = Array.isArray(resolved?.returnTo)
    ? resolved?.returnTo[0]
    : resolved?.returnTo;
  const safeReturnTo = sanitizeInternalReturnPath(rawReturnTo);

  return <VerifyEmailView initialReturnTo={safeReturnTo} />;
}
