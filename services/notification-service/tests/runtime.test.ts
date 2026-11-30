import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadNotificationConfig } from '../src/config/env.ts';
import { createNotificationRequestListener } from '../src/runtime.ts';

function makeConfig(nodeEnv: 'development' | 'production') {
  return loadNotificationConfig({
    NODE_ENV: nodeEnv,
    NOTIFICATION_DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/notification_test',
    IDENTITY_INTERNAL_BASE_URL: 'http://127.0.0.1:4010',
    NOTIFICATION_INTERNAL_SERVICE_KEY: 'notif_internal_key_min_24_chars_ok',
    NOTIFICATION_PAYLOAD_MAC_KEYS: 'mac-v1:notif_mac_secret_key_v1_at_least_32_chars',
    NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID: 'mac-v1',
    RESEND_WEBHOOK_SECRET: 'whsec_ZGV2X29ubHlfcmVzZW5kX3dlYmhvb2tfc2VjcmV0XzMy',
    ...(nodeEnv === 'production' ? { RESEND_API_KEY: 're_prod_dummy_test_key' } : {}),
  });
}

describe('notification-service HTTP runtime listener', () => {
  const ingestSpy = vi.fn(async () => ({ inserted: true, intentId: 'intent-1' }));
  let devServer: http.Server;
  let prodServer: http.Server;
  let devUrl: string;
  let prodUrl: string;

  beforeAll(async () => {
    devServer = http.createServer(
      createNotificationRequestListener({
        config: makeConfig('development'),
        reconcileUseCase: {} as never,
        ingestDispatchEvent: ingestSpy,
      })
    );
    prodServer = http.createServer(
      createNotificationRequestListener({
        config: makeConfig('production'),
        reconcileUseCase: {} as never,
        ingestDispatchEvent: ingestSpy,
      })
    );
    await new Promise<void>((resolve) => devServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => prodServer.listen(0, '127.0.0.1', resolve));
    devUrl = `http://127.0.0.1:${(devServer.address() as AddressInfo).port}`;
    prodUrl = `http://127.0.0.1:${(prodServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await Promise.all([
      devServer ? new Promise<void>((resolve) => devServer.close(() => resolve())) : Promise.resolve(),
      prodServer ? new Promise<void>((resolve) => prodServer.close(() => resolve())) : Promise.resolve(),
    ]);
  });

  it('serves /health, guards dev dispatch ingest by internal key, and disables dev ingest in production', async () => {
    const health = await fetch(`${devUrl}/health`);
    expect(health.status).toBe(200);

    const unauth = await fetch(`${devUrl}/internal/dev/dispatch-events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ test: true }),
    });
    expect(unauth.status).toBe(401);

    const ok = await fetch(`${devUrl}/internal/dev/dispatch-events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': 'notif_internal_key_min_24_chars_ok',
      },
      body: JSON.stringify({ eventId: 'evt-1' }),
    });
    expect(ok.status).toBe(202);
    expect(ingestSpy).toHaveBeenCalledWith({ eventId: 'evt-1' });

    const prodResp = await fetch(`${prodUrl}/internal/dev/dispatch-events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': 'notif_internal_key_min_24_chars_ok',
      },
      body: JSON.stringify({ eventId: 'evt-1' }),
    });
    expect(prodResp.status).toBe(404);
  });

  it('routes to https://api.resend.com when RESEND_API_KEY is set, and falls back to DEV_MAILBOX_URL only in non-prod when empty', () => {
    const liveDev = loadNotificationConfig({
      NODE_ENV: 'development',
      NOTIFICATION_DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/notification_test',
      IDENTITY_INTERNAL_BASE_URL: 'http://127.0.0.1:4010',
      NOTIFICATION_INTERNAL_SERVICE_KEY: 'notif_internal_key_min_24_chars_ok',
      NOTIFICATION_PAYLOAD_MAC_KEYS: 'mac-v1:notif_mac_secret_key_v1_at_least_32_chars',
      NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID: 'mac-v1',
      RESEND_WEBHOOK_SECRET: 'whsec_ZGV2X29ubHlfcmVzZW5kX3dlYmhvb2tfc2VjcmV0XzMy',
      RESEND_API_KEY: 're_live_example_key_123',
      RESEND_FROM_EMAIL: 'Cinora <onboarding@resend.dev>',
      RESEND_API_BASE_URL: '',
      DEV_MAILBOX_URL: 'http://dev-mailbox:4025',
    });
    expect(liveDev.resendApiBaseUrl).toBe('https://api.resend.com');
    expect(liveDev.emailFrom).toBe('Cinora <onboarding@resend.dev>');

    const mailboxFallback = loadNotificationConfig({
      NODE_ENV: 'development',
      NOTIFICATION_DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/notification_test',
      IDENTITY_INTERNAL_BASE_URL: 'http://127.0.0.1:4010',
      NOTIFICATION_INTERNAL_SERVICE_KEY: 'notif_internal_key_min_24_chars_ok',
      NOTIFICATION_PAYLOAD_MAC_KEYS: 'mac-v1:notif_mac_secret_key_v1_at_least_32_chars',
      NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID: 'mac-v1',
      RESEND_WEBHOOK_SECRET: 'whsec_ZGV2X29ubHlfcmVzZW5kX3dlYmhvb2tfc2VjcmV0XzMy',
      RESEND_API_KEY: '',
      DEV_MAILBOX_URL: 'http://dev-mailbox:4025',
    });
    expect(mailboxFallback.resendApiBaseUrl).toBe('http://dev-mailbox:4025');

    const prodConfig = loadNotificationConfig({
      NODE_ENV: 'production',
      NOTIFICATION_DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/notification_test',
      IDENTITY_INTERNAL_BASE_URL: 'https://identity.internal',
      NOTIFICATION_INTERNAL_SERVICE_KEY: 'notif_internal_key_min_24_chars_ok',
      NOTIFICATION_PAYLOAD_MAC_KEYS: 'mac-v1:notif_mac_secret_key_v1_at_least_32_chars',
      NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID: 'mac-v1',
      RESEND_WEBHOOK_SECRET: 'whsec_ZGV2X29ubHlfcmVzZW5kX3dlYmhvb2tfc2VjcmV0XzMy',
      RESEND_API_KEY: 're_prod_example_key_456',
      DEV_MAILBOX_URL: 'http://dev-mailbox:4025',
    });
    expect(prodConfig.resendApiBaseUrl).toBe('https://api.resend.com');
  });
});
