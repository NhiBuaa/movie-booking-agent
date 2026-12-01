import React from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { SearchView } from '@/features/search/components/SearchView';
import { resolveDiscoveryScope } from '@/server/discovery-client';
import { loadSearchInitialData } from '@/server/discovery-public';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Tìm Kiếm Phim & Lọc Suất Chiếu | Cinora',
  description: 'Khám phá phim đang chiếu, tra cứu suất chiếu tại cụm rạp Cinora.',
};

export default async function SearchPage() {
  const h = await headers();
  const cookie = h.get('cookie');
  const host = h.get('host') ?? '127.0.0.1:3000';
  const proto = h.get('x-forwarded-proto') ?? 'http';
  const req = new Request(`${proto}://${host}/search`, {
    headers: cookie ? { cookie } : undefined,
  });

  const scope = await resolveDiscoveryScope(req);
  const data = await loadSearchInitialData(scope);

  return (
    <SearchView
      initialPage={data.initialPage}
      cinemas={data.cinemas}
      genres={data.genres}
      formats={data.formats}
      dates={data.dates}
    />
  );
}
