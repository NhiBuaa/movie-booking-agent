import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadIdentityConfig } from '../src/config.ts';
import { PasswordBlocklistUnavailableError, createPasswordBlocklistService } from '../src/password-blocklist.ts';

describe('T001 A-04 config loading and key separation', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    IDENTITY_TEST_MODE: 'true',
    IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
    IDENTITY_DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/identity_test',
    IDENTITY_REDIS_URL: 'redis://127.0.0.1:6379/0',
    BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
    IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
    IDENTITY_TRUSTED_WEB_ORIGINS: 'http://localhost:3000',
  };

  it('provides isolated defaults in test mode and parses A-04 limits', () => {
    const cfg = loadIdentityConfig(baseEnv);
    expect(cfg.a03MaxLoginBodyBytes).toBe(16_384);
    expect(cfg.a04MaxMutationBodyBytes).toBe(327_680);
    expect(cfg.claimCheckRetentionAfterExpiryMinutes).toBe(60);
    expect(cfg.claimCheckInternalKey).not.toBe(cfg.betterAuthSecret);
    expect(cfg.claimCheckInternalKey).not.toBe(cfg.internalServiceKey);
    expect(cfg.emailChangeWriterV2Enabled).toBe(false);
    expect(cfg.emailChangeClaimCheckEncryptionKey).not.toBe(cfg.claimCheckEncryptionKey);
  });

  it('keeps A-02 CLAIM_CHECK_ENCRYPTION_KEY ownership strictly separate from A-04 IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY and defaults writer v2 off', () => {
    const a02Key = 'a02_claim_check_encryption_key_32_chars_min_ok';
    const a04Key = 'a04_email_change_encryption_key_32_chars_min_ok';
    const cfg = loadIdentityConfig({
      ...baseEnv,
      NODE_ENV: 'development',
      IDENTITY_TEST_MODE: 'false',
      OTP_HMAC_SECRET: 'dev_otp_hmac_secret_min_32_characters_ok',
      CLAIM_CHECK_ENCRYPTION_KEY: a02Key,
      IDENTITY_EMAIL_QUOTA_HMAC_KEY: 'dev_email_quota_hmac_key_32_chars_ok',
      IDENTITY_MFA_RECOVERY_HMAC_KEY: 'dev_mfa_recovery_hmac_key_32_chars_ok',
      IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY: a04Key,
      IDENTITY_CLAIM_CHECK_INTERNAL_KEY: 'dev_claim_check_internal_key_32_chars_ok',
      IDENTITY_INTERNAL_SERVICE_KEY: 'dev_internal_service_key_32_chars_minimum',
    });
    expect(cfg.claimCheckEncryptionKey).toBe(a02Key);
    expect(cfg.emailChangeClaimCheckEncryptionKey).toBe(a04Key);
    expect(cfg.emailChangeWriterV2Enabled).toBe(false);

    const enabledCfg = loadIdentityConfig({
      ...baseEnv,
      IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED: 'true',
    });
    expect(enabledCfg.emailChangeWriterV2Enabled).toBe(true);

    const legacyUpgradeDefaultCfg = loadIdentityConfig({
      ...baseEnv,
      NODE_ENV: 'development',
      IDENTITY_TEST_MODE: 'false',
      OTP_HMAC_SECRET: 'dev_otp_hmac_secret_min_32_characters_ok',
      CLAIM_CHECK_ENCRYPTION_KEY: a02Key,
      IDENTITY_EMAIL_QUOTA_HMAC_KEY: 'dev_email_quota_hmac_key_32_chars_ok',
      IDENTITY_MFA_RECOVERY_HMAC_KEY: 'dev_mfa_recovery_hmac_key_32_chars_ok',
      IDENTITY_CLAIM_CHECK_INTERNAL_KEY: 'dev_claim_check_internal_key_32_chars_ok',
      IDENTITY_INTERNAL_SERVICE_KEY: 'dev_internal_service_key_32_chars_minimum',
    });
    expect(legacyUpgradeDefaultCfg.claimCheckEncryptionKey).toBe(a02Key);
    expect(legacyUpgradeDefaultCfg.emailChangeClaimCheckEncryptionKey).toBeUndefined();
    expect(legacyUpgradeDefaultCfg.emailChangeWriterV2Enabled).toBe(false);

    expect(() =>
      loadIdentityConfig({
        ...baseEnv,
        NODE_ENV: 'development',
        IDENTITY_TEST_MODE: 'false',
        OTP_HMAC_SECRET: 'dev_otp_hmac_secret_min_32_characters_ok',
        CLAIM_CHECK_ENCRYPTION_KEY: a02Key,
        IDENTITY_EMAIL_QUOTA_HMAC_KEY: 'dev_email_quota_hmac_key_32_chars_ok',
        IDENTITY_MFA_RECOVERY_HMAC_KEY: 'dev_mfa_recovery_hmac_key_32_chars_ok',
        IDENTITY_CLAIM_CHECK_INTERNAL_KEY: 'dev_claim_check_internal_key_32_chars_ok',
        IDENTITY_INTERNAL_SERVICE_KEY: 'dev_internal_service_key_32_chars_minimum',
        IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED: 'true',
      })
    ).toThrow(/IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY/);

    expect(() =>
      loadIdentityConfig({
        ...baseEnv,
        NODE_ENV: 'development',
        IDENTITY_TEST_MODE: 'false',
        OTP_HMAC_SECRET: 'dev_otp_hmac_secret_min_32_characters_ok',
        IDENTITY_EMAIL_QUOTA_HMAC_KEY: 'dev_email_quota_hmac_key_32_chars_ok',
        IDENTITY_MFA_RECOVERY_HMAC_KEY: 'dev_mfa_recovery_hmac_key_32_chars_ok',
        IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY: a04Key,
        IDENTITY_CLAIM_CHECK_INTERNAL_KEY: 'dev_claim_check_internal_key_32_chars_ok',
        IDENTITY_INTERNAL_SERVICE_KEY: 'dev_internal_service_key_32_chars_minimum',
      })
    ).toThrow(/CLAIM_CHECK_ENCRYPTION_KEY/);
  });

  it('rejects reusing BETTER_AUTH_SECRET or INTERNAL_SERVICE_KEY as CLAIM_CHECK_INTERNAL_KEY', () => {
    expect(() =>
      loadIdentityConfig({
        ...baseEnv,
        IDENTITY_CLAIM_CHECK_INTERNAL_KEY: baseEnv.BETTER_AUTH_SECRET,
      })
    ).toThrow(/IDENTITY_CLAIM_CHECK_INTERNAL_KEY/);

    expect(() =>
      loadIdentityConfig({
        ...baseEnv,
        IDENTITY_INTERNAL_SERVICE_KEY: 'shared-internal-key-min-32-characters',
        IDENTITY_CLAIM_CHECK_INTERNAL_KEY: 'shared-internal-key-min-32-characters',
      })
    ).toThrow(/IDENTITY_CLAIM_CHECK_INTERNAL_KEY/);
  });

  it('fails closed in non-test mode when required A-04 secrets are missing', () => {
    expect(() =>
      loadIdentityConfig({
        ...baseEnv,
        NODE_ENV: 'development',
        IDENTITY_TEST_MODE: 'false',
      })
    ).toThrow(/IDENTITY_EMAIL_QUOTA_HMAC_KEY/);
  });
});

describe('T007 PasswordBlocklistService fail-closed PWD-004', () => {
  it('loads default manifest and validates passwords using server-side NFC normalization', async () => {
    const service = createPasswordBlocklistService();
    const set = await service.ensureLoaded();
    expect(set.size).toBeGreaterThan(0);

    const common = await service.validateNewPassword('password123456789');
    expect(common.ok).toBe(false);
    expect(common.reason).toBe('COMPROMISED_PASSWORD');

    const strong = await service.validateNewPassword('Cinora$Kino2026!Safe');
    expect(strong.ok).toBe(true);
  });

  it('throws 503 PasswordBlocklistUnavailableError when manifest or dataset is missing or tampered', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pwd-blocklist-'));
    try {
      const missingService = createPasswordBlocklistService({
        manifestPath: path.join(tmpDir, 'missing-manifest.json'),
      });
      await expect(missingService.ensureLoaded()).rejects.toBeInstanceOf(PasswordBlocklistUnavailableError);
      await expect(missingService.validateNewPassword('Cinora$Kino2026!Safe')).rejects.toMatchObject({
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
      });

      const manifestPath = path.join(tmpDir, 'manifest.json');
      const dataPath = path.join(tmpDir, 'list.txt');
      await fs.writeFile(dataPath, 'password123456!\n', 'utf8');
      await fs.writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: '1',
          purpose: 'test',
          defaultDataset: {
            id: 'test',
            relativePath: './list.txt',
            sha256: '0'.repeat(64),
            normalization: 'NFC',
          },
        }),
        'utf8'
      );
      const tamperedService = createPasswordBlocklistService({ manifestPath });
      await expect(tamperedService.validateNewPassword('Cinora$Kino2026!Safe')).rejects.toMatchObject({
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('T040: copies password blocklist assets into prd image and forwards required A-04 secrets in Compose', async () => {
    const serviceDir = path.resolve(import.meta.dirname, '..');
    const repoRoot = path.resolve(serviceDir, '../..');
    const dockerfile = await fs.readFile(path.join(serviceDir, 'Dockerfile'), 'utf8');
    const prdSection = dockerfile.split(/^FROM base AS prd\r?\n/m)[1] ?? '';
    expect(prdSection).toContain('COPY --chown=node:node services/identity-service/assets ./services/identity-service/assets');

    const devCompose = await fs.readFile(path.join(repoRoot, 'docker-compose.dev.yml'), 'utf8');
    const prodCompose = await fs.readFile(path.join(repoRoot, 'docker-compose.prod.yml'), 'utf8');
    expect(devCompose).toContain('./services/identity-service/assets:/app/services/identity-service/assets:ro');

    for (const key of [
      'IDENTITY_EMAIL_QUOTA_HMAC_KEY',
      'IDENTITY_MFA_RECOVERY_HMAC_KEY',
      'IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY',
      'IDENTITY_CLAIM_CHECK_INTERNAL_KEY',
      'IDENTITY_INTERNAL_SERVICE_KEY',
      'IDENTITY_INTERNAL_NETWORK_CIDRS',
      'A04_MAX_MUTATION_BODY_BYTES',
      'A03_MAX_LOGIN_BODY_BYTES',
      'CLAIM_CHECK_RETENTION_AFTER_EXPIRY_MINUTES',
    ]) {
      expect(devCompose).toContain(key);
      expect(prodCompose).toContain(key);
    }
  });
});
