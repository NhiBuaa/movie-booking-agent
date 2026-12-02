import { pathToFileURL } from 'node:url';
import pg from 'pg';

const MAX_SEEN_EVENT_IDS = 2000;
const DEFAULT_RELAY_PAGE_SIZE = 50;

export interface DevOutboxRelayCursor {
  createdAtPg: string;
  id: string;
}

export interface DevOutboxRelayCursorState {
  cursor: DevOutboxRelayCursor | null;
}

export async function runDevOutboxRelayCycle(params: {
  pool: pg.Pool;
  ingestUrl: string;
  internalServiceKey: string;
  seenIds: Set<string>;
  cursorState?: DevOutboxRelayCursorState;
  pageSize?: number;
  fetchImpl?: typeof fetch;
}): Promise<number> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const cursorState = params.cursorState ?? { cursor: null };
  const pageSize = Math.max(1, Math.min(params.pageSize ?? DEFAULT_RELAY_PAGE_SIZE, 200));

  const rows = await params.pool.query<{
    id: string;
    payload: unknown;
    created_at_cursor: string;
  }>(
    `SELECT id,
            payload,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
     FROM outbox_events
     WHERE topic = 'SECURITY_EMAIL_DISPATCH'
       AND event_type = 'SECURITY_EMAIL_DISPATCH_REQUESTED'
       AND created_at >= clock_timestamp() - interval '15 minutes'
       AND ($1::timestamptz IS NULL OR (created_at, id) > ($1::timestamptz, $2::uuid))
     ORDER BY created_at ASC, id ASC
     LIMIT $3::integer`,
    [cursorState.cursor?.createdAtPg ?? null, cursorState.cursor?.id ?? null, pageSize]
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
      // Transient retry on next wrap-around pass; Notification persists deduplication by source_event_id
    }
  }

  // Advance keyset cursor across all fetched rows (including un-acked/failed rows) so items beyond page 1 never starve;
  // wrap cursor back to null once the end of the current window is reached so failed items retry on the next pass.
  const lastRow = rows.rows.at(-1);
  if (!lastRow || rows.rows.length < pageSize) {
    cursorState.cursor = null;
  } else {
    cursorState.cursor = {
      createdAtPg: lastRow.created_at_cursor,
      id: lastRow.id,
    };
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
  const cursorState: DevOutboxRelayCursorState = { cursor: null };
  console.info(JSON.stringify({ component: 'dev-outbox-relay', step: 'startup', ingestUrl }));

  let active = true;
  const poll = async () => {
    while (active) {
      const relayed = await runDevOutboxRelayCycle({
        pool,
        ingestUrl,
        internalServiceKey,
        seenIds,
        cursorState,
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
