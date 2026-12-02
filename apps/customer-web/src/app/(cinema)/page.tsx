import React from 'react';
import { headers } from 'next/headers';
import { DiscoveryView } from '@/features/discovery/components/DiscoveryView';
import { resolveDiscoveryScope } from '@/server/discovery-client';
import { loadHomeDiscoveryData } from '@/server/discovery-public';

export const dynamic = 'force-dynamic';

export default async function DiscoveryHomePage() {
  const h = await headers();
  const cookie = h.get('cookie');
  const host = h.get('host') ?? '127.0.0.1:3000';
  const proto = h.get('x-forwarded-proto') ?? 'http';
  const req = new Request(`${proto}://${host}/`, {
    headers: cookie ? { cookie } : undefined,
  });

  const scope = await resolveDiscoveryScope(req);
  const data = await loadHomeDiscoveryData(scope);

  return <DiscoveryView data={data} />;
}
