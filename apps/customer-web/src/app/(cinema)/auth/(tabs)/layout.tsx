import type { ReactNode } from 'react';
import { AuthTabsShell } from '@/features/auth/components/AuthTabsShell';

export default function AuthTabsLayout({ children }: { children: ReactNode }) {
  return <AuthTabsShell>{children}</AuthTabsShell>;
}
