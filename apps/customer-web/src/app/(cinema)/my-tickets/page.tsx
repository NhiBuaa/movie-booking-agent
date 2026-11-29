import React from 'react';
import type { Metadata } from 'next';
import { MyTicketsView } from '@/features/tickets/components/MyTicketsView.tsx';

export const metadata: Metadata = {
  title: 'Vé Của Tôi | CinoraAgent',
  description: 'Quản lý vé xem phim sắp chiếu, xuất trình mã QR soát vé và tra cứu lịch sử đặt vé tại CinoraAgent.',
};

export default function MyTicketsPage() {
  return <MyTicketsView tickets={[]} />;
}
