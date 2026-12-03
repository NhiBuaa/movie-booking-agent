import { generateKeyPairSync, sign } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { createTestIdentityCertificate } from '../../../services/identity-service/tests/helpers/tls-certificate.ts';

function derTag(tag: number, payload: Buffer): Buffer {
  if (payload.length < 128) {
    return Buffer.concat([Buffer.from([tag, payload.length]), payload]);
  }
  const sizeHex = payload.length.toString(16).padStart(Math.ceil(payload.length.toString(16).length / 2) * 2, '0');
  const lengthBytes = Buffer.from(sizeHex, 'hex');
  return Buffer.concat([Buffer.from([tag, 0x80 | lengthBytes.length]), lengthBytes, payload]);
}

function createCaSignedClientCert(caKeyPem: string, commonName: string, serialByte: number) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const sigAlg = Buffer.from('300a06082a8648ce3d040302', 'hex');
  const issuer = Buffer.from('30143112301006035504030c096c6f63616c686f7374', 'hex');
  const cnBuf = Buffer.from(commonName, 'utf8');
  const subject = derTag(0x30, derTag(0x31, derTag(0x30, Buffer.concat([Buffer.from('0603550403', 'hex'), derTag(0x0c, cnBuf)]))));
  const validity = derTag(0x30, Buffer.concat([derTag(0x17, Buffer.from('250101000000Z')), derTag(0x17, Buffer.from('350101000000Z'))]));
  const tbs = derTag(
    0x30,
    Buffer.concat([
      derTag(0xa0, Buffer.from('020102', 'hex')),
      Buffer.from([0x02, 0x01, serialByte]),
      sigAlg,
      issuer,
      validity,
      subject,
      publicKey.export({ format: 'der', type: 'spki' }),
    ])
  );
  const signature = sign('sha256', tbs, caKeyPem);
  const certDer = derTag(0x30, Buffer.concat([tbs, sigAlg, derTag(0x03, Buffer.concat([Buffer.from([0]), signature]))]));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(currentDir, '../../..');
const CUSTOMER_WEB_DIR = path.resolve(REPO_ROOT, 'apps/customer-web');
const CINEMA_CORE_DIR = path.resolve(REPO_ROOT, 'services/cinema-core');
const require = createRequire(import.meta.url);

interface ReadyCoreStackInfo {
  identityBaseUrl: string;
  coreBaseUrl: string;
  controlUrl: string;
  webBffKey: string;
  showtimeActive64: string;
}

async function allocateFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttpReady(url: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // retry shortly
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for HTTP readiness at ${url}`);
}

async function startIsolatedCoreE2ERunner(options: {
  webBaseUrl: string;
  certFile: string;
  keyFile: string;
  coreClientCertFile: string;
  coreClientKeyFile: string;
}): Promise<{
  info: ReadyCoreStackInfo;
  close: () => Promise<void>;
}> {
  const tsxCli = path.join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
  const runnerScript = path.join(CINEMA_CORE_DIR, 'tests/helpers/e2e-core-runner.ts');

  const runnerProc: ChildProcess = spawn(process.execPath, [tsxCli, runnerScript], {
    cwd: CINEMA_CORE_DIR,
    env: {
      ...process.env,
      E2E_WEB_ORIGIN: options.webBaseUrl,
      E2E_TLS_CERT_FILE: options.certFile,
      E2E_TLS_KEY_FILE: options.keyFile,
      NODE_EXTRA_CA_CERTS: options.certFile,
      CINEMA_CORE_MTLS_CERT_FILE: options.coreClientCertFile,
      CINEMA_CORE_MTLS_KEY_FILE: options.coreClientKeyFile,
      CINEMA_CORE_MTLS_CA_FILE: options.certFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const info = await new Promise<ReadyCoreStackInfo>((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Core E2E runner timeout.\nSTDERR:\n${stderrBuf}\nSTDOUT:\n${stdoutBuf}`));
    }, 150_000);

    runnerProc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      for (const line of stdoutBuf.split(/\r?\n/)) {
        if (line.startsWith('READY:')) {
          clearTimeout(timer);
          resolve(JSON.parse(line.slice('READY:'.length)) as ReadyCoreStackInfo);
          return;
        }
      }
    });
    runnerProc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    runnerProc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Core E2E runner exited early (${code}):\n${stderrBuf}`));
    });
  }).catch((err) => {
    runnerProc.kill('SIGKILL');
    throw err;
  });

  return {
    info,
    async close() {
      await fetch(`${info.controlUrl}/control/shutdown`, { method: 'POST' }).catch(() => undefined);
      await new Promise<void>((resolve) => {
        if (runnerProc.exitCode !== null || runnerProc.killed) {
          resolve();
          return;
        }
        const t = setTimeout(() => {
          runnerProc.kill('SIGKILL');
          resolve();
        }, 5000);
        runnerProc.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

test.describe('T022 [US1] — Customer Web Ticket-Only Order E2E Against Isolated Cinema Core', () => {
  test('anonymous -> A-02 login -> Sweetbox & single seat -> Core conflict re-confirm -> pending Core order -> B-08 release & never routes to checkout fixture', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const nextPort = await allocateFreePort();
    const edgePort = await allocateFreePort();
    const webBaseUrl = `http://127.0.0.1:${edgePort}`;
    const edgeSecret = 'test_edge_proxy_hmac_secret_at_least_32_chars_ok';

    const tlsDir = mkdtempSync(path.join(tmpdir(), 'cinora-core-e2e-'));
    const certFile = path.join(tlsDir, 'identity.pem');
    const keyFile = path.join(tlsDir, 'identity-key.pem');
    const webBffCertFile = path.join(tlsDir, 'web-bff.pem');
    const webBffKeyFile = path.join(tlsDir, 'web-bff-key.pem');
    const coreCertFile = path.join(tlsDir, 'cinema-core.pem');
    const coreKeyFile = path.join(tlsDir, 'cinema-core-key.pem');
    const certificate = createTestIdentityCertificate();
    const webBffCert = createCaSignedClientCert(certificate.key, 'web-bff', 2);
    const coreCert = createCaSignedClientCert(certificate.key, 'cinema-core', 3);
    writeFileSync(certFile, certificate.cert, { mode: 0o600 });
    writeFileSync(keyFile, certificate.key, { mode: 0o600 });
    writeFileSync(webBffCertFile, webBffCert.cert, { mode: 0o600 });
    writeFileSync(webBffKeyFile, webBffCert.key, { mode: 0o600 });
    writeFileSync(coreCertFile, coreCert.cert, { mode: 0o600 });
    writeFileSync(coreKeyFile, coreCert.key, { mode: 0o600 });

    const coreRunner = await startIsolatedCoreE2ERunner({
      webBaseUrl,
      certFile,
      keyFile,
      coreClientCertFile: coreCertFile,
      coreClientKeyFile: coreKeyFile,
    });
    const { info } = coreRunner;

    const nextCli = require.resolve('next/dist/bin/next');
    const edgeSignerScript = path.join(REPO_ROOT, 'services/edge-signer/src/proxy-server.ts');

    const nextProc: ChildProcess = spawn(
      process.execPath,
      [nextCli, 'start', '-p', String(nextPort), '-H', '127.0.0.1'],
      {
        cwd: CUSTOMER_WEB_DIR,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          DISCOVERY_STRICT_OWNERS: 'false',
          CATALOG_SERVICE_URL: '',
          CINEMA_CORE_URL: '',
          NODE_EXTRA_CA_CERTS: certFile,
          IDENTITY_SERVICE_URL: info.identityBaseUrl,
          IDENTITY_MTLS_REQUIRED: 'true',
          IDENTITY_MTLS_CERT_FILE: webBffCertFile,
          IDENTITY_MTLS_KEY_FILE: webBffKeyFile,
          IDENTITY_MTLS_CA_FILE: certFile,
          CINEMA_CORE_BASE_URL: info.coreBaseUrl,
          CINEMA_CORE_BOOKING_ENABLED: 'true',
          WEB_ALLOWED_ORIGINS: webBaseUrl,
          IDENTITY_TRUSTED_WEB_ORIGINS: webBaseUrl,
          TRUST_PROXY: 'false',
          EDGE_SIGNER_REQUIRED: 'true',
          EDGE_PROXY_HMAC_SECRET: edgeSecret,
          WEB_BFF_INTERNAL_SERVICE_KEY: info.webBffKey,
          INTERNAL_SERVICE_KEY: info.webBffKey,
          CINEMA_CORE_WEBHOOK_SECRET: 'e2e_test_webhook_secret_min_32_characters',
          CINEMA_CORE_TICKET_SECRET: 'e2e_test_ticket_secret_min_32_characters',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    const edgeProc: ChildProcess = spawn(process.execPath, [edgeSignerScript], {
      cwd: path.join(REPO_ROOT, 'services/edge-signer'),
      env: {
        ...process.env,
        NODE_ENV: 'development',
        EDGE_SIGNER_PORT: String(edgePort),
        EDGE_SIGNER_BIND_HOST: '127.0.0.1',
        EDGE_SIGNER_UPSTREAM_URL: `http://127.0.0.1:${nextPort}`,
        EDGE_SIGNER_TRUST_CADDY_HEADER: 'false',
        EDGE_PROXY_HMAC_SECRET: edgeSecret,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      await waitForHttpReady(`http://127.0.0.1:${nextPort}/auth/login`, 30_000);
      await waitForHttpReady(`${webBaseUrl}/_edge-signer/health`, 15_000);

      // Seed verified Alice directly via isolated Identity control endpoint, then test real Web UI login
      const aliceEmail = `alice-${Date.now()}@cinora.vn`;
      const alicePassword = 'StrongPassword2026!';
      const seedRes = await fetch(`${info.controlUrl}/control/seed-verified-user`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Alice Booking',
          email: aliceEmail,
          password: alicePassword,
        }),
      });
      expect(seedRes.status).toBe(201);

      const t5Showtime = `st-e2e-cutoff-${Date.now()}`;
      await fetch(`${info.controlUrl}/control/seed-cutoff-showtime`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ showtimeId: t5Showtime }),
      });

      // 1. Anonymous visitor opens Core showtime seat map
      await page.goto(`${webBaseUrl}/booking/dune-part-two/seats?showtimeId=${info.showtimeActive64}`);
      await expect(page.getByText('T18')).toBeVisible();
      await expect(page.getByText('300 giây (5 phút)')).toBeVisible();

      // Select B1 and Sweetbox H7 (auto-couples H7+H8 -> 350.000 đ)
      await page.getByRole('button', { name: /B1/ }).click();
      await page.getByRole('button', { name: /H7/ }).click();
      await expect(page.getByText(/350\.000\s*đ/)).toBeVisible();

      // Trigger A-02 login redirect while preserving seat draft
      await page.getByRole('button', { name: /Đăng nhập để giữ ghế/i }).click();
      await page.waitForURL(/\/auth\/login/);

      await page.locator('#login-identifier').fill(aliceEmail);
      await page.locator('#login-password').fill(alicePassword);
      await page.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }).click();
      await page.waitForURL(new RegExp(`/booking/dune-part-two/seats.*${info.showtimeActive64}`));

      // Draft preserved after A-02 login return
      await expect(page.getByText(/B1 \(100\.000 đ\) · Cặp H7\+H8 \(250\.000 đ\)/)).toBeVisible();

      // Bob steals B1 directly in Core before Alice requests quote
      const stealRes = await fetch(`${info.controlUrl}/control/bob-hold-seat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ showtimeId: info.showtimeActive64, seatId: 'B1' }),
      });
      const stealText = await stealRes.text();
      expect(stealRes.status, stealText).toBe(201);

      // Real-time SSE invalidation (or fallback quote request) detects B1 taken, refreshes snapshot & alerts Alice
      await expect(page.getByTestId('core-booking-alert')).toContainText(/có người|không còn|làm mới/i);

      const screenshotDir = process.env.E2E_SCREENSHOT_DIR || path.join(tmpdir(), 'cinora-booking-e2e-shots');
      mkdirSync(screenshotDir, { recursive: true });

      await page.getByRole('button', { name: /\bC1\b/ }).click();
      await expect(page.getByText(/350\.000\s*đ/)).toBeVisible();
      await page.getByRole('button', { name: /Tính báo giá giữ vé/i }).click();
      await expect(page.getByTestId('core-quote-card')).toBeVisible();

      const seatAxe = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      expect(seatAxe.violations, 'WCAG violations on Core seat selection & quote card').toEqual([]);

      await page.screenshot({
        path: path.join(screenshotDir, 'us1-core-quote-desktop.png'),
        fullPage: true,
      });
      await page.getByRole('checkbox').check();
      await page.getByRole('button', { name: /Xác nhận đặt đơn chờ mua/i }).click();

      // Lands on Core pending order route (NEVER /checkout/!)
      await page.waitForURL(/\/booking\/orders\/.+/);
      expect(page.url()).not.toContain('/checkout/');
      await expect(page.getByTestId('core-pending-order-view')).toBeVisible();
      await expect(page.getByText(/350\.000\s*đ/)).toBeVisible();

      const orderAxe = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      expect(orderAxe.violations, 'WCAG violations on Core pending order page').toEqual([]);

      await page.screenshot({
        path: path.join(screenshotDir, 'us1-pending-order-desktop.png'),
        fullPage: true,
      });

      await page.setViewportSize({ width: 390, height: 844 });
      const overflow390 = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(overflow390, 'Horizontal overflow on 390px mobile pending order view').toBeLessThanOrEqual(2);
      await page.screenshot({
        path: path.join(screenshotDir, 'us1-pending-order-mobile.png'),
        fullPage: true,
      });

      await page.setViewportSize({ width: 320, height: 640 });
      const overflow320 = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(overflow320, 'Horizontal overflow on 320px narrow mobile pending order view').toBeLessThanOrEqual(2);
      await page.setViewportSize({ width: 1280, height: 800 });

      // Reload pending order page -> recovers cleanly from Core
      await page.reload();
      await expect(page.getByTestId('core-pending-order-view')).toBeVisible();

      // Release via B-08
      await page.getByRole('button', { name: /Hủy giữ chỗ/i }).click();
      await expect(page.getByText(/Đã hủy giữ chỗ/i)).toBeVisible();

      // T-5 cutoff showtime displays stopped-sale banner cleanly
      await page.goto(`${webBaseUrl}/booking/dune-part-two/seats?showtimeId=${t5Showtime}`);
      await expect(page.getByTestId('showtime-stopped-banner')).toBeVisible();
    } finally {
      edgeProc.kill('SIGTERM');
      nextProc.kill('SIGTERM');
      await coreRunner.close();
      rmSync(tlsDir, { recursive: true, force: true });
    }
  });
});
