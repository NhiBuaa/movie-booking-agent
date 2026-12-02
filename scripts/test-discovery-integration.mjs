import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);

function readArg(prefix) {
  const match = args.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

const hasFlag = (flag) => args.includes(flag);

const ISOLATED_TARGET_RE = /(test|qa|ephemeral|d01_dev|d01_test|localhost:(5441|5442|6391|8118)|127\.0\.0\.1:(5441|5442|6391|8118)|d01-postgres|d01-fence-postgres|d01-redis)/i;
const PRODUCTION_GUARD_URLS = [
  process.env.CATALOG_DATABASE_URL,
  process.env.CINEMA_CORE_DATABASE_URL,
  process.env.RECOVERY_FENCE_DATABASE_URL,
  process.env.COMMUNITY_DATABASE_URL,
  process.env.DISCOVERY_REDIS_URL,
].filter(Boolean);

for (const url of PRODUCTION_GUARD_URLS) {
  if (!ISOLATED_TARGET_RE.test(url)) {
    console.error(
      `[test:discovery:integration] Refusing to run against non-isolated datastore URL: ${url.replace(/:[^:@]+@/, ':***@')}`,
    );
    process.exit(1);
  }
}

const clockIso = readArg('--clock-iso=') ?? process.env.D01_TEST_CLOCK_ISO;
const faultInject = readArg('--fault=') ?? process.env.D01_FAULT_INJECT;
const checkLive = hasFlag('--live-endpoints') || Boolean(process.env.CATALOG_SERVICE_URL);

const childEnv = {
  ...process.env,
  NODE_ENV: process.env.NODE_ENV ?? 'test',
  ...(clockIso ? { D01_TEST_CLOCK_ISO: clockIso } : {}),
  ...(faultInject ? { D01_FAULT_INJECT: faultInject } : {}),
};

async function verifyLiveEndpoint(name, baseUrl) {
  if (!baseUrl) {
    throw new Error(`Missing required owner URL for live check: ${name}`);
  }
  const healthUrl = new URL('/healthz', baseUrl).toString();
  const readyUrl = new URL('/readyz', baseUrl).toString();
  const healthRes = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
  if (!healthRes.ok) {
    throw new Error(`${name} healthcheck failed (${healthRes.status}) at ${healthUrl}`);
  }
  const readyRes = await fetch(readyUrl, { signal: AbortSignal.timeout(3000) });
  if (!readyRes.ok) {
    throw new Error(`${name} readiness failed (${readyRes.status}) at ${readyUrl}`);
  }

  const key = (process.env.INTERNAL_SERVICE_KEY ?? '').trim();
  const headers = {
    accept: 'application/json',
    ...(key ? { 'x-internal-service-key': key } : {}),
  };
  if (name === 'catalog-service') {
    const res = await fetch(new URL('/internal/public/movies', baseUrl), {
      headers,
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      throw new Error(`catalog-service public movies read failed (${res.status})`);
    }
  } else if (name === 'cinema-core') {
    const res = await fetch(new URL('/internal/discovery/search', baseUrl), {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ limit: 5 }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      throw new Error(`cinema-core discovery search probe failed (${res.status})`);
    }
  } else if (name === 'community-service') {
    const res = await fetch(
      new URL('/internal/public/ratings/summary?movieIds=mov_chuyen_tau_cuoi_he', baseUrl),
      { headers, signal: AbortSignal.timeout(4000) },
    );
    if (!res.ok) {
      throw new Error(`community-service rating summary probe failed (${res.status})`);
    }
  }
  console.log(`[test:discovery:integration] Owner ready & functional probe ok: ${name} (${baseUrl})`);
}

async function runWorkspaceIntegration(workspace) {
  console.log(`[test:discovery:integration] Running ${workspace} integration suite...`);
  const cmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const cmdArgs =
    process.platform === 'win32'
      ? ['/c', 'npm', 'run', 'test:integration', `--workspace=${workspace}`]
      : ['run', 'test:integration', `--workspace=${workspace}`];
  const res = spawnSync(cmd, cmdArgs, {
    stdio: 'inherit',
    env: childEnv,
    shell: false,
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

async function main() {
  if (checkLive) {
    await verifyLiveEndpoint('catalog-service', process.env.CATALOG_SERVICE_URL);
    await verifyLiveEndpoint('cinema-core', process.env.CINEMA_CORE_URL);
    await verifyLiveEndpoint('community-service', process.env.COMMUNITY_SERVICE_URL);
  }

  await runWorkspaceIntegration('@platform/catalog-service');
  await runWorkspaceIntegration('@platform/cinema-core');
  await runWorkspaceIntegration('@platform/community-service');

  console.log('[test:discovery:integration] All D-01 owner integration checks passed.');
}

main().catch((err) => {
  console.error('[test:discovery:integration] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
