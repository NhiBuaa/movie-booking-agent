import React from 'react';
import type { Metadata } from 'next';
import { ProfileView } from '@/features/profile/components/ProfileView.tsx';
import { PersonalizationControls } from '@/features/discovery/components/PersonalizationControls.tsx';
import panelStyles from '@/features/discovery/styles/discovery-panels.module.css';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Hồ sơ cá nhân & Tài khoản | CINORAGENT',
  description: 'Quản lý thông tin tài khoản, điểm thưởng Cinora Points và hạng thành viên tại Cinoragent.',
};

export default function ProfilePage() {
  return (
    <>
      <ProfileView />
      <div className={panelStyles.pageContainerCompact}>
        <PersonalizationControls />
      </div>
    </>
  );
}
