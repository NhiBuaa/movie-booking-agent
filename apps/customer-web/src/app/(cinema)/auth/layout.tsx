import type { ReactNode } from 'react';
import { VerificationEmailHandoffProvider } from '@/features/auth/model/verification-email-handoff';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <VerificationEmailHandoffProvider>
      <div data-auth-motion-page>{children}</div>
    </VerificationEmailHandoffProvider>
  );
}
