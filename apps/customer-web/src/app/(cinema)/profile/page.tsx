import React from 'react';
import type { Metadata } from 'next';
import { loadCustomerWebEnvConfig } from '@/config/env.ts';
import { ProfileView } from '@/features/profile/components/ProfileView.tsx';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Hồ sơ cá nhân & Tài khoản | CINORAGENT',
  description: 'Quản lý thông tin tài khoản, điểm thưởng Cinora Points và hạng thành viên tại Cinoragent.',
};

export default function ProfilePage() {
  const { emailChangeV2Enabled } = loadCustomerWebEnvConfig(process.env);
  return <ProfileView emailChangeEnabled={emailChangeV2Enabled} />;
}
