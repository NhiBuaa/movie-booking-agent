import { hash, parseOptions } from '@node-rs/argon2';
import { describe, expect, it } from 'vitest';
import {
  ARGON2_POLICY_PARAMS,
  hashNewCustomerPassword,
  verifyCustomerPassword,
} from '../src/password-hash.ts';
import {
  countUnicodeCodePoints,
  createLegacyScryptV1Hash,
  loadCommonPasswordDataset,
  validateNewCustomerPassword,
} from '../src/password-policy.ts';

const ARGON2ID_ALGORITHM = 2;

describe('T011 Password Policy v0.2.0 & cross-spec verifier vectors', () => {
  it('counts Unicode code points rather than UTF-16 code units and preserves whitespace/case', async () => {
    // 14 astral emoji + 1 ASCII = 15 code points (even though UTF-16 `.length` is 29)
    const fifteenCodePointsEmoji = '\u{1F3AC}'.repeat(14) + 'a';
    expect(countUnicodeCodePoints(fifteenCodePointsEmoji)).toBe(15);
    expect(fifteenCodePointsEmoji.length).toBe(29);

    // 14 ASCII is below PWD-001 min 15; 15 passes; 128 passes; 129 rejects
    await expect(validateNewCustomerPassword('a'.repeat(14))).resolves.toMatchObject({
      ok: false,
      reason: 'TOO_SHORT',
    });
    await expect(validateNewCustomerPassword('a'.repeat(15) + ' unique!')).resolves.toMatchObject({
      ok: true,
    });
    await expect(validateNewCustomerPassword('b'.repeat(128))).resolves.toMatchObject({ ok: true });
    await expect(validateNewCustomerPassword('b'.repeat(129))).resolves.toMatchObject({
      ok: false,
      reason: 'TOO_LONG',
    });

    // Edge boundary: 128 code points of astral emoji passes despite 256 UTF-16 units
    const exactMaxEmoji = '\u{1F3AC}'.repeat(127) + 'x';
    expect(countUnicodeCodePoints(exactMaxEmoji)).toBe(128);
    await expect(validateNewCustomerPassword(exactMaxEmoji)).resolves.toMatchObject({ ok: true });

    // Outer spaces count toward policy and are NEVER trimmed
    await expect(validateNewCustomerPassword('   ' + 'c'.repeat(12))).resolves.toMatchObject({ ok: true });
    const spacedHash = await hashNewCustomerPassword('  Secret Pass 2026  ');
    expect(spacedHash.startsWith('pwd2-nfc:$argon2id$v=19$m=65536,t=3,p=1$')).toBe(true);
    expect(await verifyCustomerPassword(spacedHash, '  Secret Pass 2026  ')).toEqual({
      verified: true,
      profileId: 'pwd2-nfc-argon2id-v1',
      needsRehash: false,
    });
    expect(await verifyCustomerPassword(spacedHash, 'Secret Pass 2026')).toEqual({
      verified: false,
      profileId: 'pwd2-nfc-argon2id-v1',
      needsRehash: false,
    });
    expect(await verifyCustomerPassword(spacedHash, '  secret pass 2026  ')).toEqual({
      verified: false,
      profileId: 'pwd2-nfc-argon2id-v1',
      needsRehash: false,
    });
  });

  it('normalizes NFC for pwd2-nfc hashes and aborts new password creation on compromised or corrupt dataset', async () => {
    const nfcPass = 'M\u1EADt kh\u1EA9u r\u1EA5t m\u1EA1nh 2026';
    const nfdPass = nfcPass.normalize('NFD');
    expect(nfcPass).not.toBe(nfdPass);

    const encoded = await hashNewCustomerPassword(nfdPass);
    expect(encoded.startsWith('pwd2-nfc:$argon2id$v=19$m=65536,t=3,p=1$')).toBe(true);
    const parsed = parseOptions(encoded.slice('pwd2-nfc:'.length));
    expect(parsed.algorithm).toBe(ARGON2ID_ALGORITHM);
    expect(parsed.memoryCost).toBe(ARGON2_POLICY_PARAMS.memoryCost);
    expect(parsed.timeCost).toBe(ARGON2_POLICY_PARAMS.timeCost);
    expect(parsed.parallelism).toBe(ARGON2_POLICY_PARAMS.parallelism);
    expect(parsed.outputLen).toBe(ARGON2_POLICY_PARAMS.outputLen);
    expect(parsed.saltLen).toBe(ARGON2_POLICY_PARAMS.saltLen);

    expect((await verifyCustomerPassword(encoded, nfcPass)).verified).toBe(true);
    expect((await verifyCustomerPassword(encoded, nfdPass)).verified).toBe(true);

    // Known breached/common password rejected even if >= 15 chars
    const leaked = await validateNewCustomerPassword('password123456789');
    expect(leaked.ok).toBe(false);
    expect(leaked.reason).toBe('COMPROMISED_PASSWORD');

    // Dataset tamper/missing MUST abort instead of faking a pass
    await expect(
      loadCommonPasswordDataset({
        filePath: 'Z:/nonexistent/common-passwords.txt',
        expectedSha256: '0'.repeat(64),
      })
    ).rejects.toThrow();

    await expect(
      loadCommonPasswordDataset({
        expectedSha256: 'deadbeef'.repeat(8),
      })
    ).rejects.toThrow(/checksum/i);
  });

  it('verifies 007 bare Argon2id PHC hashes (3A), 005 p=4 hashes (4A), legacy NFKC hashes, and rejects unknown formats', async () => {
    // 007 bare PHC Argon2id (NFC normalized before hashing, no pwd2-nfc prefix)
    const reg007Plain = 'm\u1EADt kh\u1EA9u r\u1EA5t d\u00E0i v\u00E0 an to\u00E0n';
    const reg007Hash = await hash(reg007Plain.normalize('NFC'), {
      algorithm: ARGON2ID_ALGORITHM,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
      outputLen: 32,
    });
    expect(reg007Hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);

    // Both NFC and NFD sign-in attempts must verify against 007 hash
    expect(await verifyCustomerPassword(reg007Hash, reg007Plain.normalize('NFD'))).toEqual({
      verified: true,
      profileId: 'reg-007-argon2id-phc-v1',
      needsRehash: false,
    });
    expect(await verifyCustomerPassword(reg007Hash, reg007Plain)).toEqual({
      verified: true,
      profileId: 'reg-007-argon2id-phc-v1',
      needsRehash: false,
    });

    // 005 p=4 baseline PHC hash
    const p4Hash = await hash(reg007Plain.normalize('NFC'), {
      algorithm: ARGON2ID_ALGORITHM,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 4,
      outputLen: 32,
    });
    expect(await verifyCustomerPassword(p4Hash, reg007Plain.normalize('NFD'))).toEqual({
      verified: true,
      profileId: 'foundation-005-argon2id-p4',
      needsRehash: false,
    });

    // Legacy v1 scrypt profile (short password < 15 + NFKC compatibility)
    const legacyHash = await createLegacyScryptV1Hash('Cinema99\uFF21');
    expect(await verifyCustomerPassword(legacyHash, 'Cinema99A')).toEqual({
      verified: true,
      profileId: 'legacy-v1-scrypt-nfkc',
      needsRehash: false,
    });
    // Legacy profile rejects inputs exceeding declared 72 UTF-8 byte cap rather than truncating
    const overLegacyCap = 'x'.repeat(73);
    expect(await verifyCustomerPassword(legacyHash, overLegacyCap)).toEqual({
      verified: false,
      profileId: 'legacy-v1-scrypt-nfkc',
      needsRehash: false,
    });

    // Unknown hash format is strictly rejected without guessing
    expect(await verifyCustomerPassword('unknown-crypt-v9$deadbeef$cafebabe', 'anything-at-all-here')).toEqual({
      verified: false,
      profileId: null,
      needsRehash: false,
      rejectedReason: 'UNKNOWN_HASH_FORMAT',
    });
  });
});
