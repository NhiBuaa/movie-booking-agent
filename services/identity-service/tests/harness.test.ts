import { hash, parseOptions, verify } from '@node-rs/argon2';
import type { ApiResponse } from '@platform/contracts';
import { describe, expect, it } from 'vitest';

const ARGON2ID_ALGORITHM = 2;

describe('identity-service vitest harness qualification', () => {
  it('verifies native @node-rs/argon2 Argon2id parameters and @platform/contracts workspace import', async () => {
    const sampleHash = await hash('correct horse battery staple', {
      algorithm: ARGON2ID_ALGORITHM,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
      outputLen: 32,
    });

    const parsed = parseOptions(sampleHash);
    expect(parsed.algorithm).toBe(ARGON2ID_ALGORITHM);
    expect(parsed.memoryCost).toBe(65536);
    expect(parsed.timeCost).toBe(3);
    expect(parsed.parallelism).toBe(1);
    expect(parsed.outputLen).toBe(32);
    expect(parsed.saltLen).toBe(16);

    expect(await verify(sampleHash, 'correct horse battery staple')).toBe(true);
    expect(await verify(sampleHash, 'wrong-password')).toBe(false);

    const envelope: ApiResponse<{ ready: boolean }> = {
      success: true,
      data: { ready: true },
      timestamp: new Date().toISOString(),
    };
    expect(envelope.success).toBe(true);
  });
});
