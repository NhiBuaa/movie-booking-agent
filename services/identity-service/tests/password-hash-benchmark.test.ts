import { describe, expect, it } from 'vitest';
import { runArgon2idBenchmark } from '../scripts/benchmark-argon2id.ts';

describe('T001 Argon2id production benchmark qualification (p=1 vs p=4)', () => {
  it('measures m=65536 KiB, t=3 for both p=1 and p=4 on Node >=24.19.0 <25 and self-verifies', async () => {
    const report = await runArgon2idBenchmark(4);

    expect(report.profiles).toHaveLength(2);
    const [p1, p4] = report.profiles;
    expect(p1.parallelism).toBe(1);
    expect(p1.memoryCostKiB).toBe(65536);
    expect(p1.timeCost).toBe(3);
    expect(p1.sampleHashPrefix).toBe('$argon2id$v=19$m=65536,t=3,p=1');
    expect(p1.hashMs.p50).toBeGreaterThan(0);
    expect(p1.verifyMs.p50).toBeGreaterThan(0);

    expect(p4.parallelism).toBe(4);
    expect(p4.memoryCostKiB).toBe(65536);
    expect(p4.timeCost).toBe(3);
    expect(p4.sampleHashPrefix).toBe('$argon2id$v=19$m=65536,t=3,p=4');
    expect(p4.hashMs.p50).toBeGreaterThan(0);
    expect(p4.verifyMs.p50).toBeGreaterThan(0);
  });
});
