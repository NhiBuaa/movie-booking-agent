import { normalizePhoneNumber } from '@platform/contracts';
import pg from 'pg';
import { hashNewCustomerPassword, hashRawArgon2id } from '../../src/password-hash.ts';
import { createLegacyScryptV1Hash } from '../../src/password-policy.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';
import { TEST_ACCOUNT_FIXTURES, type SeedAccountFixture } from '../fixtures/accounts.ts';
import { assertSafeTestDatabaseUrl } from './environment.ts';

async function computeFixtureHash(fixture: SeedAccountFixture): Promise<string> {
  if (fixture.rawPasswordHashOverride) {
    return fixture.rawPasswordHashOverride;
  }
  if (!fixture.testSecretInput) {
    throw new Error(`Fixture ${fixture.key} has neither testSecretInput nor rawPasswordHashOverride.`);
  }
  switch (fixture.profileId) {
    case 'pwd2-nfc-argon2id-v1':
      return hashNewCustomerPassword(fixture.testSecretInput);
    case 'reg-007-argon2id-phc-v1':
      return hashRawArgon2id(fixture.testSecretInput.normalize('NFC'), 1);
    case 'foundation-005-argon2id-p4':
      return hashRawArgon2id(fixture.testSecretInput.normalize('NFC'), 4);
    case 'legacy-v1-scrypt-nfkc':
      return createLegacyScryptV1Hash(fixture.testSecretInput);
    default:
      throw new Error(`Unrecognized profileId "${fixture.profileId}" on fixture "${fixture.key}".`);
  }
}

export async function seedIdentityFixtures(databaseUrl: string): Promise<void> {
  assertSafeTestDatabaseUrl(databaseUrl);

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  try {
    for (const fixture of TEST_ACCOUNT_FIXTURES) {
      const storedHash = await computeFixtureHash(fixture);
      const normalizedPhone =
        fixture.phoneNumber !== undefined && fixture.phoneNumber !== null
          ? normalizePhoneNumber(fixture.phoneNumber) ?? fixture.phoneNumber.trim()
          : null;
      if (fixture.status !== undefined) {
        await pool.query(
          'INSERT INTO "users" ("id", "name", "email", "email_verified", "phone_number", "status") VALUES ($1, $2, $3, $4, $5, $6)',
          [
            fixture.userId,
            fixture.displayName,
            fixture.email.trim().toLowerCase(),
            fixture.emailVerified,
            normalizedPhone,
            fixture.status,
          ]
        );
      } else {
        // Exercises 007-style insert omitting `status` so PostgreSQL DEFAULT 'ACTIVE' applies.
        await pool.query(
          'INSERT INTO "users" ("id", "name", "email", "email_verified", "phone_number") VALUES ($1, $2, $3, $4, $5)',
          [
            fixture.userId,
            fixture.displayName,
            fixture.email.trim().toLowerCase(),
            fixture.emailVerified,
            normalizedPhone,
          ]
        );
      }

      await pool.query(
        'INSERT INTO "accounts" ("id", "account_id", "provider_id", "user_id", "password_hash", "password_compromised_at") VALUES ($1, $2, $3, $4, $5, $6)',
        [
          generateUUIDv7(),
          fixture.userId,
          'credential',
          fixture.userId,
          storedHash,
          fixture.passwordCompromisedAt ?? null,
        ]
      );

      if (fixture.assignCustomerRole) {
        await pool.query(
          'INSERT INTO "user_role_assignments" ("id", "user_id", "role_code", "cinema_id") VALUES ($1, $2, $3, NULL)',
          [generateUUIDv7(), fixture.userId, 'CUSTOMER']
        );
      }
    }
  } finally {
    await pool.end();
  }
}
