import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PasswordBlocklistService,
  PasswordBlocklistUnavailableError,
} from '../src/infrastructure/security/password-blocklist.ts';

describe('T012 — PasswordBlocklistService (fail-secure 503 + SHA-256 verification)', () => {
  it('loads pinned NCSC 100k + Vietnamese blocklists and detects NFC-lowercased weak passwords', async () => {
    const svc = await PasswordBlocklistService.loadAndVerify();
    expect(svc.entryCount).toBeGreaterThan(95_000);
    expect(svc.isBlocked('password123')).toBe(true);
    expect(svc.isBlocked('matkhau1234')).toBe(true);
    expect(svc.isBlocked('mâ\u0323tkhâ\u0309u123'.normalize('NFC').toLowerCase())).toBe(true);
    expect(svc.isBlocked('tau-dem-cinora-2026-khong-bi-lo!')).toBe(false);
  });

  it('fails closed with 503 SERVICE_UNAVAILABLE when manifest SHA-256 mismatches or file is missing', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'blocklist-tamper-'));
    try {
      await fs.writeFile(path.join(tmp, 'weak.txt'), 'password123456\n', 'utf8');
      await fs.writeFile(
        path.join(tmp, 'manifest.json'),
        JSON.stringify({
          version: 'test',
          files: [{ filename: 'weak.txt', sha256: '0'.repeat(64), lineCount: 1 }],
        }),
        'utf8'
      );

      await expect(PasswordBlocklistService.loadAndVerify(tmp)).rejects.toBeInstanceOf(
        PasswordBlocklistUnavailableError
      );

      const unavailable = PasswordBlocklistService.createUnavailable('corrupt dataset');
      expect(() => unavailable.isBlocked('any-candidate-password-15')).toThrowError(
        PasswordBlocklistUnavailableError
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
