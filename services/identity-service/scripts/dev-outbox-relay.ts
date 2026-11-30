import { pathToFileURL } from 'node:url';
import pg from 'pg';

const MAX_SEEN_EVENT_IDS = 2000;

export async function runDevOutboxRelayCycle(params: {
  pool: pg.Pool;
  ingestUrl: string;
  internalServiceKey: string;
  seenIds: Set<string>;
  fetchImpl?: typeof fetch;
}): Promise<number> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const rows = await params.pool.query<{ id: string; payload: unknown }>(
    `SELECT id, payload
     FROM outbox_events
     WHERE topic = 'SECURITY_EMAIL_DISPATCH'
       AND event_type = 'SECURITY_EMAIL_DISPATCH_REQUESTED'
       AND created_at >= clock_timestamp() - interval '15 minutes'
     ORDER BY created_at ASC, id ASC
     LIMIT 50`
  );

  let relayedCount = 0;
  for (const row of rows.rows) {
    if (params.seenIds.has(row.id)) continue;
    try {
      const response = await fetchImpl(params.ingestUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-service-key': params.internalServiceKey,
        },
        body: JSON.stringify(row.payload),
      });
      if (response.ok) {
        params.seenIds.add(row.id);
        if (params.seenIds.size > MAX_SEEN_EVENT_IDS) {
          const oldest = params.seenIds.values().next().value;
          if (oldest) params.seenIds.delete(oldest);
        }
        relayedCount += 1;
      }
    } catch {
      // Transient retry on next poll interval; Notification persists deduplication by source_event_id
    }
  }
  return relayedCount;
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('dev-outbox-relay cannot run when NODE_ENV=production; use Debezium/Kafka CDC instead.');
  }

  const databaseUrl = process.env.IDENTITY_DATABASE_URL ?? '';
  const ingestUrl =
    process.env.NOTIFICATION_DISPATCH_INGEST_URL ??
    'http://notification-service:4020/internal/dev/dispatch-events';
  const internalServiceKey = process.env.NOTIFICATION_INTERNAL_SERVICE_KEY ?? '';

  if (!databaseUrl || internalServiceKey.length < 24) {
    throw new Error('IDENTITY_DATABASE_URL and NOTIFICATION_INTERNAL_SERVICE_KEY (>=24 chars) are required.');
  }

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
  const seenIds = new Set<string>();
  console.info(JSON.stringify({ component: 'dev-outbox-relay', step: 'startup', ingestUrl }));

  let active = true;
  const poll = async () => {
    while (active) {
      const relayed = await runDevOutboxRelayCycle({
        pool,
        ingestUrl,
        internalServiceKey,
        seenIds,
      }).catch(() => 0);
      if (relayed > 0) {
        console.info(JSON.stringify({ component: 'dev-outbox-relay', step: 'relayed', count: relayed }));
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  };

  process.on('SIGTERM', () => {
    active = false;
    void pool.end().finally(() => process.exit(0));
  });

  await poll();
}
