import React from 'react';
import type { Metadata } from 'next';
import { PendingOrderView } from '@/features/booking/components/PendingOrderView';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Đơn chờ mua vé | CINORAGENT',
  description: 'Theo dõi thời hạn giữ ghế 300 giây, chi tiết đơn chờ mua và hủy giữ chỗ (B-08) từ Cinema Core.',
};

interface CorePendingOrderPageProps {
  params: Promise<{
    orderId: string;
  }>;
}

export default async function CorePendingOrderPage({ params }: CorePendingOrderPageProps) {
  const { orderId } = await params;
  return <PendingOrderView orderId={decodeURIComponent(orderId)} />;
}
