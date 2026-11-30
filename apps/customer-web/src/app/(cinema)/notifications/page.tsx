import React from 'react';
import type { Metadata } from 'next';
import { NotificationsView } from '@/features/notifications/components/NotificationsView.tsx';

export const metadata: Metadata = {
  title: 'Trung tâm thông báo & Cảnh báo vé | Cinoragent',
  description: 'Cập nhật cảnh báo giờ vào phòng chiếu, biến động hoàn tiền và thông báo tài khoản tại Cinoragent.',
};

export default function NotificationsPage() {
  return <NotificationsView initialNotifications={[]} />;
}
