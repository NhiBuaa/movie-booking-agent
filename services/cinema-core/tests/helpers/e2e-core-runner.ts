import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { hashNewCustomerPassword } from '../../../identity-service/src/password-hash.ts';
import { generateUUIDv7 } from '../../../identity-service/src/utils/uuid.ts';
import { BookingRevocationTopology } from '../fixtures/booking-revocation-topology.ts';
import { createTestUuidV7, TEST_IDS } from '../fixtures/booking.ts';
import { startCinemaCoreHttpRuntime } from '../../src/booking/booking.module.ts';
import { createQuoteForShowtime } from '../../src/booking/quote-service.ts';
import { createOrder } from '../../src/booking/order-service.ts';

async function main() {
  const webOrigin = process.env.E2E_WEB_ORIGIN ?? 'http://127.0.0.1:3000';
  const certFile = process.env.E2E_TLS_CERT_FILE;
  const keyFile = process.env.E2E_TLS_KEY_FILE;
  const httpsOpts =
    certFile && keyFile
      ? {
          cert: readFileSync(certFile, 'utf8'),
          key: readFileSync(keyFile, 'utf8'),
        }
      : undefined;

  console.error('[e2e-core-runner] starting BookingRevocationTopology...');
  const topo = await BookingRevocationTopology.start({
    replicaIds: ['core-e2e-1'],
    tls: certFile && keyFile ? { certFile, keyFile } : undefined,
    trustedWebOrigin: webOrigin,
  });
  console.error('[e2e-core-runner] topology started, syncing heartbeat...');
  const initialSync = await topo.emitHeartbeatAndSyncAll();
  console.error('[e2e-core-runner] initial sync:', JSON.stringify(initialSync));

  const hbTimer = setInterval(() => {
    void topo.emitHeartbeatAndSyncAll().catch(() => undefined);
  }, 5_000);
  hbTimer.unref();

  const replica = topo.getReplica('core-e2e-1');
  console.error('[e2e-core-runner] starting NestJS Fastify runtime...');
  const coreRuntime = await startCinemaCoreHttpRuntime({
    config: replica.config,
    pool: topo.stack.cinemaCorePg.pool,
    redis: topo.stack.redis,
    guard: replica.guard,
    syncWorker: replica.syncWorker,
    consumer: replica.consumer,
    bindHost: '127.0.0.1',
    port: 0,
    https: httpsOpts,
  });
  console.error(`[e2e-core-runner] core runtime ready at ${coreRuntime.baseUrl}`);

  const controlSrv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const rawBody = Buffer.concat(chunks).toString('utf8') || '{}';
        const body = JSON.parse(rawBody) as Record<string, unknown>;

        if (req.url === '/control/verify-user' && req.method === 'POST') {
          await topo.stack.identityPg.pool.query(
            `UPDATE users SET email_verified = true WHERE lower(email) = lower($1)`,
            [String(body.email ?? '')]
          );
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
          return;
        }

        if (req.url === '/control/seed-verified-user' && req.method === 'POST') {
          const email = String(body.email ?? '').trim().toLowerCase();
          const password = String(body.password ?? 'StrongPassword2026!');
          const name = String(body.name ?? 'Alice Booking');
          const userId = generateUUIDv7();
          await topo.stack.identityPg.pool.query(
            `INSERT INTO users (id, name, email, email_verified, status, session_epoch)
             VALUES ($1::uuid, $2, $3, true, 'ACTIVE', 1)`,
            [userId, name, email]
          );
          await topo.stack.identityPg.pool.query(
            `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
             VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
            [generateUUIDv7(), userId, await hashNewCustomerPassword(password)]
          );
          res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ userId, email }));
          return;
        }

        if (req.url === '/control/seed-cutoff-showtime' && req.method === 'POST') {
          const showtimeId = String(body.showtimeId);
          await topo.stack.cinemaCorePg.pool.query(
            `INSERT INTO booking_showtimes (
               showtime_id, layout_id, layout_version, cinema_id, auditorium_id,
               starts_at_utc, sale_cutoff_at_utc, sale_status,
               pricing_version, combo_menu_version, admission_policy_version,
               admission_age_rating, admission_child_curfew_notice, admission_id_requirement_notice
             ) VALUES (
               $1, $2, 1, $3, $4,
               clock_timestamp() + interval '4 minutes',
               clock_timestamp() - interval '1 minute',
               'ACTIVE', $5, $6, 1, 'T18', 'Hạn chế dưới 18', 'Kiểm tra CCCD'
             )`,
            [
              showtimeId,
              TEST_IDS.layout64v1,
              TEST_IDS.cinemaDongKhoi,
              TEST_IDS.auditorium64,
              TEST_IDS.pricingVersionV1,
              TEST_IDS.comboMenuVersionV1,
            ]
          );
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
          return;
        }

        if (req.url === '/control/bob-hold-seat' && req.method === 'POST') {
          const seatId = String(body.seatId ?? 'B1');
          const showtimeId = String(body.showtimeId ?? TEST_IDS.showtimeActive64);
          const bob = await topo.seedVerifiedCustomerWithSessions(1);
          const bobJwt = bob.signAssertion(bob.sessionIds[0]!, 1);
          const quoteRes = await createQuoteForShowtime({
            pool: topo.stack.cinemaCorePg.pool,
            guard: replica.guard,
            assertionJwt: bobJwt,
            showtimeId,
            request: { seatIds: [seatId], combos: [] },
          });
          if (!quoteRes.ok) {
            const syncRow = await topo.stack.cinemaCorePg.pool.query(
              `SELECT *, (last_stream_heartbeat_at >= clock_timestamp() - interval '15 seconds') AS hb_fresh, (last_applied_source_seq >= target_source_watermark) AS caught_up FROM core_revocation_sync_state WHERE singleton_id = 1`
            );
            res.writeHead(quoteRes.httpStatus, { 'content-type': 'application/json' }).end(
              JSON.stringify({
                error: quoteRes.error,
                syncState: syncRow.rows[0],
                startupSynced: replica.syncWorker.isStartupSynced,
                pendingReseed: replica.syncWorker.hasPendingReseedAfter410,
              })
            );
            return;
          }
          const orderRes = await createOrder({
            pool: topo.stack.cinemaCorePg.pool,
            guard: replica.guard,
            redis: topo.stack.redis,
            eventBus: coreRuntime.eventBus,
            ownerInstanceId: replica.config.instanceId,
            assertionJwt: bobJwt,
            command: {
              operationId: createTestUuidV7(),
              confirmationId: createTestUuidV7(),
              quoteId: quoteRes.data.quoteId,
              quoteVersion: quoteRes.data.quoteVersion,
              admissionAck: {
                policyVersion: quoteRes.data.admissionPolicy.version,
                acknowledgedGroupEligibility: true,
              },
            },
          });
          if (!orderRes.ok) {
            const syncRow = await topo.stack.cinemaCorePg.pool.query(
              `SELECT *, (last_stream_heartbeat_at >= clock_timestamp() - interval '15 seconds') AS hb_fresh, (last_applied_source_seq >= target_source_watermark) AS caught_up FROM core_revocation_sync_state WHERE singleton_id = 1`
            );
            let directAuthz: unknown = null;
            try {
              const r = await fetch(`${topo.identityRuntime.baseUrl}/api/v1/internal/auth/authorize-core-action`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-internal-service-key': topo.coreServiceKey,
                  'x-service-principal': 'cinema-core',
                },
                body: JSON.stringify({
                  sub: bob.userId,
                  sid: bob.sessionIds[0]!,
                  sessionEpoch: 1,
                  action: 'CREATE_HOLD',
                }),
              });
              directAuthz = { status: r.status, body: await r.text() };
            } catch (e) {
              directAuthz = { threw: e instanceof Error ? e.message : String(e) };
            }
            res.writeHead(orderRes.httpStatus, { 'content-type': 'application/json' }).end(
              JSON.stringify({
                error: orderRes.error,
                syncState: syncRow.rows[0],
                startupSynced: replica.syncWorker.isStartupSynced,
                pendingReseed: replica.syncWorker.hasPendingReseedAfter410,
                directAuthz,
              })
            );
            return;
          }
          res.writeHead(orderRes.httpStatus, { 'content-type': 'application/json' }).end(
            JSON.stringify(orderRes.data)
          );
          return;
        }

        if (req.url === '/control/shutdown' && req.method === 'POST') {
          clearInterval(hbTimer);
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
          controlSrv.close();
          await coreRuntime.close();
          await topo.stop();
          process.exit(0);
        }

        res.writeHead(404).end('{"error":"not_found"}');
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' }).end(
          JSON.stringify({ error: err instanceof Error ? err.message : String(err) })
        );
      }
    });
  });

  await new Promise<void>((resolve) => controlSrv.listen(0, '127.0.0.1', resolve));
  const controlPort = (controlSrv.address() as AddressInfo).port;
  const controlUrl = `http://127.0.0.1:${controlPort}`;

  // Match TEST_IDS + web-bff key configured inside BookingRevocationTopology
  process.stdout.write(
    `READY:${JSON.stringify({
      identityBaseUrl: topo.identityRuntime.baseUrl,
      coreBaseUrl: coreRuntime.baseUrl,
      controlUrl,
      webBffKey: 'test_web_bff_service_key_min_24_chars',
      showtimeActive64: TEST_IDS.showtimeActive64,
    })}\n`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
