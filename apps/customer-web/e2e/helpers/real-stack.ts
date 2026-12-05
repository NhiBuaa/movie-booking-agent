import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestIdentityCertificate } from '../../../../services/identity-service/tests/helpers/tls-certificate.ts';
import { resolveIdentityTransportFetch } from '../../src/server/identity-mtls-fetch.ts';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export const REPO_ROOT = path.resolve(currentDir, '../../../..');
export const CUSTOMER_WEB_DIR = path.resolve(REPO_ROOT, 'apps/customer-web');
export const SCREENSHOT_DIR =
  'C:/Users/NhiBuaa/.gemini/antigravity/brain/242c5c0b-106c-48b6-834a-05a9bfa401fc/scratch';

export interface RealE2EStack {
  webBaseUrl: string;
  identityBaseUrl: string;
  controlUrl: string;
  requestIdentity(pathname: string, init: Omit<RequestInit, 'body'> & { body?: string }): Promise<Response>;
  advanceClockMs(ms: number): Promise<string>;
  getClockNow(): Promise<string>;
  setLogoutFault(failLogoutDelete: boolean): Promise<void>;
  stopIdentity(): Promise<void>;
  startIdentity(): Promise<void>;
  clearRateLimits(): Promise<void>;
  countActiveSessions(email: string): Promise<number>;
  getLatestSession(email: string): Promise<{
    id: string;
    mode: string;
    last_activity_at: string;
    idle_expires_at: string;
    absolute_expires_at: string;
  } | null>;
  getLatestVerificationOtp(email: string): Promise<{
    otp: string | null;
    status: string | null;
    claimId: string | null;
  }>;
  close(): Promise<void>;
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

async function waitForHttpReady(url: string, timeoutMs = 20_000): Promise<void> {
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

export interface RealAuthE2EStackOptions {
  enableEmailChangeV2Harness?: boolean;
}

export async function startRealAuthE2EStack(options: RealAuthE2EStackOptions = {}): Promise<RealE2EStack> {
  const emailChangeV2Enabled = options.enableEmailChangeV2Harness === true;
  const nextPort = await allocateFreePort();
  const edgePort = await allocateFreePort();
  const webBaseUrl = `http://127.0.0.1:${edgePort}`;
  const e2eEdgeSecret = 'e2e_test_edge_proxy_hmac_secret_32_characters_ok';
  const e2eInternalKey = 'e2e_test_web_bff_internal_service_key_32_chars_ok';

  const tsxCli = path.join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
  const nextCli = require.resolve('next/dist/bin/next');
  const edgeSignerScript = path.join(REPO_ROOT, 'services/edge-signer/src/proxy-server.ts');
  const runnerScript = path.join(
    REPO_ROOT,
    'services/identity-service/tests/helpers/e2e-identity-runner.ts'
  );
  const tlsDir = mkdtempSync(path.join(tmpdir(), 'cinora-e2e-tls-'));
  const certFile = path.join(tlsDir, 'identity.pem');
  const keyFile = path.join(tlsDir, 'identity-key.pem');
  const certificate = createTestIdentityCertificate();
  writeFileSync(certFile, certificate.cert, { mode: 0o600 });
  writeFileSync(keyFile, certificate.key, { mode: 0o600 });
  const removeFixture = () => {
    rmSync(keyFile, { force: true });
    rmSync(certFile, { force: true });
    rmdirSync(tlsDir);
  };

  const identityProc: ChildProcess = spawn(process.execPath, [tsxCli, runnerScript], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      E2E_WEB_ORIGIN: webBaseUrl,
      INTERNAL_SERVICE_KEY: e2eInternalKey,
      IDENTITY_TLS_CERT_PEM: '',
      IDENTITY_TLS_KEY_PEM: '',
      IDENTITY_TLS_CERT_FILE: certFile,
      IDENTITY_TLS_KEY_FILE: keyFile,
      IDENTITY_TLS_CA_PEM: '',
      IDENTITY_TLS_CA_FILE: certFile,
      IDENTITY_REQUIRE_MTLS: 'false',
      IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED: emailChangeV2Enabled ? 'true' : 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const readyInfo = await new Promise<{ identityBaseUrl: string; controlUrl: string }>(
    (resolve, reject) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(new Error(`Identity E2E runner timeout.\nSTDERR:\n${stderrBuf}\nSTDOUT:\n${stdoutBuf}`));
      }, 90_000);

      identityProc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        for (const line of lines) {
          if (line.startsWith('READY:')) {
            clearTimeout(timer);
            resolve(JSON.parse(line.slice('READY:'.length)) as { identityBaseUrl: string; controlUrl: string });
            return;
          }
        }
      });
      identityProc.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });
      identityProc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Identity E2E runner exited early (${code}):\n${stderrBuf}`));
      });
    }
  ).catch((error: unknown) => {
    identityProc.kill('SIGTERM');
    removeFixture();
    throw error;
  });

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
        IDENTITY_SERVICE_URL: readyInfo.identityBaseUrl,
        IDENTITY_MTLS_REQUIRED: 'true',
        IDENTITY_MTLS_CERT_PEM: '',
        IDENTITY_MTLS_KEY_PEM: '',
        IDENTITY_MTLS_CA_PEM: '',
        IDENTITY_MTLS_CERT_FILE: certFile,
        IDENTITY_MTLS_KEY_FILE: keyFile,
        IDENTITY_MTLS_CA_FILE: certFile,
        WEB_ALLOWED_ORIGINS: webBaseUrl,
        IDENTITY_TRUSTED_WEB_ORIGINS: webBaseUrl,
        // This isolated fixture calls Edge Signer directly, without Caddy.
        TRUST_PROXY: 'false',
        EDGE_SIGNER_REQUIRED: 'true',
        EDGE_PROXY_HMAC_SECRET: e2eEdgeSecret,
        WEB_BFF_INTERNAL_SERVICE_KEY: e2eInternalKey,
        INTERNAL_SERVICE_KEY: e2eInternalKey,
        CINEMA_CORE_WEBHOOK_SECRET: 'e2e_test_webhook_secret_min_32_characters',
        CINEMA_CORE_TICKET_SECRET: 'e2e_test_ticket_secret_min_32_characters',
        WEB_ENABLE_EMAIL_CHANGE_V2: emailChangeV2Enabled ? 'true' : 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  try {
    await waitForHttpReady(`http://127.0.0.1:${nextPort}/auth/login`, 25_000);
  } catch (err) {
    nextProc.kill('SIGKILL');
    await fetch(`${readyInfo.controlUrl}/shutdown`, { method: 'POST' }).catch(() => undefined);
    removeFixture();
    throw err;
  }

  const edgeProc: ChildProcess = spawn(process.execPath, [edgeSignerScript], {
    cwd: path.join(REPO_ROOT, 'services/edge-signer'),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      EDGE_SIGNER_PORT: String(edgePort),
      EDGE_SIGNER_BIND_HOST: '127.0.0.1',
      EDGE_SIGNER_UPSTREAM_URL: `http://127.0.0.1:${nextPort}`,
      EDGE_SIGNER_TRUST_CADDY_HEADER: 'false',
      EDGE_PROXY_HMAC_SECRET: e2eEdgeSecret,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHttpReady(`${webBaseUrl}/_edge-signer/health`, 15_000);
  } catch (err) {
    edgeProc.kill('SIGKILL');
    nextProc.kill('SIGKILL');
    await fetch(`${readyInfo.controlUrl}/shutdown`, { method: 'POST' }).catch(() => undefined);
    removeFixture();
    throw err;
  }

  async function postControl<T>(endpoint: string, payload: unknown = {}): Promise<T> {
    const res = await fetch(`${readyInfo.controlUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`Control request ${endpoint} failed with ${res.status}`);
    }
    return (await res.json()) as T;
  }

  const fetchIdentity = resolveIdentityTransportFetch({
    identityBaseUrl: readyInfo.identityBaseUrl,
    tls: { ...certificate, ca: certificate.cert },
  });

  return {
    webBaseUrl,
    identityBaseUrl: readyInfo.identityBaseUrl,
    controlUrl: readyInfo.controlUrl,
    requestIdentity(pathname, init) {
      return fetchIdentity(`${readyInfo.identityBaseUrl}${pathname}`, init);
    },
    async advanceClockMs(ms: number) {
      const r = await postControl<{ nowIso: string }>('/clock/advance', { ms });
      return r.nowIso;
    },
    async getClockNow() {
      const res = await fetch(`${readyInfo.controlUrl}/clock/now`);
      const r = (await res.json()) as { nowIso: string };
      return r.nowIso;
    },
    async setLogoutFault(failLogoutDelete: boolean) {
      await postControl('/fault', { failLogoutDelete });
    },
    async stopIdentity() {
      await postControl('/identity/stop');
    },
    async startIdentity() {
      await postControl('/identity/start');
    },
    async clearRateLimits() {
      await postControl('/redis/clear-rate-limits');
    },
    async countActiveSessions(email: string) {
      const r = await postControl<{ count: number }>('/db/count-sessions', { email });
      return r.count;
    },
    async getLatestSession(email: string) {
      const r = await postControl<{
        session: {
          id: string;
          mode: string;
          last_activity_at: string;
          idle_expires_at: string;
          absolute_expires_at: string;
        } | null;
      }>('/db/get-latest-session', { email });
      return r.session;
    },
    async getLatestVerificationOtp(email: string) {
      return postControl<{ otp: string | null; status: string | null; claimId: string | null }>(
        '/db/latest-verification-otp',
        { email }
      );
    },
    async close() {
      const stopProc = (proc: ChildProcess) =>
        new Promise<void>((resolve) => {
          if (proc.killed || proc.exitCode !== null) {
            resolve();
            return;
          }
          proc.kill('SIGTERM');
          const timer = setTimeout(() => {
            proc.kill('SIGKILL');
            resolve();
          }, 3000);
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      await Promise.all([stopProc(edgeProc), stopProc(nextProc)]);
      await fetch(`${readyInfo.controlUrl}/shutdown`, { method: 'POST' }).catch(() => undefined);
      removeFixture();
    },
  };
}
