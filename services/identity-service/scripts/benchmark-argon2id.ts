import { pathToFileURL } from 'node:url';
import { ARGON2_POLICY_PARAMS, hashRawArgon2id, verifyCustomerPassword } from '../src/password-hash.ts';

export interface Argon2ProfileStats {
  parallelism: number;
  memoryCostKiB: number;
  timeCost: number;
  iterations: number;
  hashMs: { min: number; p50: number; p95: number; max: number; mean: number };
  verifyMs: { min: number; p50: number; p95: number; max: number; mean: number };
  sampleHashPrefix: string;
}

export interface Argon2BenchmarkReport {
  nodeVersion: string;
  platform: string;
  arch: string;
  profiles: [Argon2ProfileStats, Argon2ProfileStats];
}

function summarize(samples: number[]): { min: number; p50: number; p95: number; max: number; mean: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] ?? 0;
  const total = sorted.reduce((acc, v) => acc + v, 0);
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    min: round(sorted[0] ?? 0),
    p50: round(pct(0.5)),
    p95: round(pct(0.95)),
    max: round(sorted[sorted.length - 1] ?? 0),
    mean: round(total / Math.max(1, sorted.length)),
  };
}

async function benchmarkParallelism(parallelism: number, iterations: number): Promise<Argon2ProfileStats> {
  const samplePassword = 'Chuyến tàu hoàng hôn 2026 — kiểm thử hiệu năng'.normalize('NFC');
  // Warmup
  const warmupHash = await hashRawArgon2id(samplePassword, parallelism);
  await verifyCustomerPassword(warmupHash, samplePassword);

  const hashDurations: number[] = [];
  const verifyDurations: number[] = [];
  let lastHash = warmupHash;

  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    lastHash = await hashRawArgon2id(samplePassword, parallelism);
    hashDurations.push(performance.now() - t0);

    const t1 = performance.now();
    const verified = await verifyCustomerPassword(lastHash, samplePassword);
    verifyDurations.push(performance.now() - t1);
    if (!verified.verified) {
      throw new Error(`Argon2id p=${parallelism} failed self-verification during benchmark.`);
    }
  }

  return {
    parallelism,
    memoryCostKiB: ARGON2_POLICY_PARAMS.memoryCost,
    timeCost: ARGON2_POLICY_PARAMS.timeCost,
    iterations,
    hashMs: summarize(hashDurations),
    verifyMs: summarize(verifyDurations),
    sampleHashPrefix: lastHash.split('$').slice(0, 4).join('$'),
  };
}

export async function runArgon2idBenchmark(iterations = 10): Promise<Argon2BenchmarkReport> {
  const p1 = await benchmarkParallelism(1, iterations);
  const p4 = await benchmarkParallelism(4, iterations);
  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    profiles: [p1, p4],
  };
}

const isDirect = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirect) {
  const count = Number.parseInt(process.argv[2] ?? '10', 10);
  const report = await runArgon2idBenchmark(Number.isFinite(count) && count > 0 ? count : 10);
  console.info(JSON.stringify(report, null, 2));
}
