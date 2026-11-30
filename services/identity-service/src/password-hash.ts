import crypto from 'node:crypto';
import { hash, parseOptions, verify } from '@node-rs/argon2';
import {
  countUnicodeCodePoints,
  NEW_PASSWORD_MAX_CODEPOINTS,
  validateNewCustomerPassword,
  type DatasetLoadOptions,
} from './password-policy.ts';

const ARGON2ID_ALGORITHM = 2;
const ARGON2_VERSION_0X13 = 1;
const PWD2_NFC_PREFIX = 'pwd2-nfc:';
const LEGACY_SCRYPT_V1_PREFIX = 'legacy-v1-scrypt-nfkc:';

export const ARGON2_POLICY_PARAMS = {
  algorithm: ARGON2ID_ALGORITHM,
  version: ARGON2_VERSION_0X13,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
  outputLen: 32,
  saltLen: 16,
} as const;

export interface PasswordVerifyOutcome {
  verified: boolean;
  profileId: string | null;
  needsRehash: false;
  rejectedReason?: 'UNKNOWN_HASH_FORMAT' | 'INPUT_POLICY_VIOLATION';
}

export async function hashRawArgon2id(
  normalizedPassword: string,
  parallelism: number = ARGON2_POLICY_PARAMS.parallelism
): Promise<string> {
  return await hash(normalizedPassword, {
    algorithm: ARGON2ID_ALGORITHM,
    memoryCost: ARGON2_POLICY_PARAMS.memoryCost,
    timeCost: ARGON2_POLICY_PARAMS.timeCost,
    parallelism,
    outputLen: ARGON2_POLICY_PARAMS.outputLen,
  });
}

export async function hashPasswordPwd2Nfc(
  normalizedPasswordNfc: string,
  parallelism: 1 | 4 = ARGON2_POLICY_PARAMS.parallelism
): Promise<string> {
  const phc = await hashRawArgon2id(normalizedPasswordNfc.normalize('NFC'), parallelism);
  return `${PWD2_NFC_PREFIX}${phc}`;
}

export async function hashNewCustomerPassword(
  rawPassword: string,
  datasetOptions?: DatasetLoadOptions
): Promise<string> {
  const validation = await validateNewCustomerPassword(rawPassword, datasetOptions);
  if (!validation.ok || !validation.normalizedPassword) {
    throw new Error(`Password failed policy validation: ${validation.reason ?? 'UNKNOWN'}`);
  }
  return hashPasswordPwd2Nfc(validation.normalizedPassword);
}

/**
 * Used exclusively by Better Auth's timing-mitigation dummy hash path when an account is missing,
 * ensuring malformed/short login inputs execute identical Argon2id cost without throwing 500.
 */
export async function hashForTimingEqualization(rawPassword: string): Promise<string> {
  const bounded = rawPassword.slice(0, 512).normalize('NFC');
  const phc = await hashRawArgon2id(bounded);
  return `${PWD2_NFC_PREFIX}${phc}`;
}

function isApprovedBareArgon2Profile(phcHash: string): 'reg-007-argon2id-phc-v1' | 'foundation-005-argon2id-p4' | null {
  try {
    const parsed = parseOptions(phcHash);
    if (
      parsed.algorithm !== ARGON2ID_ALGORITHM ||
      parsed.version !== ARGON2_VERSION_0X13 ||
      parsed.memoryCost !== ARGON2_POLICY_PARAMS.memoryCost ||
      parsed.timeCost !== ARGON2_POLICY_PARAMS.timeCost ||
      parsed.outputLen !== ARGON2_POLICY_PARAMS.outputLen ||
      parsed.saltLen < ARGON2_POLICY_PARAMS.saltLen
    ) {
      return null;
    }
    if (parsed.parallelism === 1) return 'reg-007-argon2id-phc-v1';
    if (parsed.parallelism === 4) return 'foundation-005-argon2id-p4';
    return null;
  } catch {
    return null;
  }
}

async function verifyLegacyScryptV1(storedHash: string, candidatePassword: string): Promise<PasswordVerifyOutcome> {
  const rest = storedHash.slice(LEGACY_SCRYPT_V1_PREFIX.length);
  const parts = rest.split(':');
  if (parts.length !== 2) {
    return {
      verified: false,
      profileId: null,
      needsRehash: false,
      rejectedReason: 'UNKNOWN_HASH_FORMAT',
    };
  }
  const [saltHex, expectedHex] = parts;
  if (!saltHex || !expectedHex || !/^[0-9a-f]{32}$/i.test(saltHex) || !/^[0-9a-f]{64}$/i.test(expectedHex)) {
    return {
      verified: false,
      profileId: null,
      needsRehash: false,
      rejectedReason: 'UNKNOWN_HASH_FORMAT',
    };
  }

  const normalized = candidatePassword.normalize('NFKC');
  const byteLength = Buffer.byteLength(normalized, 'utf8');
  // Honor declared legacy v1 bounds [6, 72] UTF-8 bytes strictly without truncating.
  if (byteLength < 6 || byteLength > 72) {
    return {
      verified: false,
      profileId: 'legacy-v1-scrypt-nfkc',
      needsRehash: false,
    };
  }

  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(normalized, saltHex, 32, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const ok =
    derived.length === expectedBuf.length && crypto.timingSafeEqual(derived, expectedBuf);
  return {
    verified: ok,
    profileId: 'legacy-v1-scrypt-nfkc',
    needsRehash: false,
  };
}

export async function verifyCustomerPassword(
  storedHash: string,
  candidatePassword: string
): Promise<PasswordVerifyOutcome> {
  if (typeof storedHash !== 'string' || storedHash.length === 0 || typeof candidatePassword !== 'string') {
    return {
      verified: false,
      profileId: null,
      needsRehash: false,
      rejectedReason: 'UNKNOWN_HASH_FORMAT',
    };
  }

  if (storedHash.startsWith(PWD2_NFC_PREFIX)) {
    const phc = storedHash.slice(PWD2_NFC_PREFIX.length);
    let parsedParallelism = 1;
    try {
      const parsed = parseOptions(phc);
      if (
        parsed.algorithm !== ARGON2ID_ALGORITHM ||
        parsed.memoryCost !== ARGON2_POLICY_PARAMS.memoryCost ||
        parsed.timeCost !== ARGON2_POLICY_PARAMS.timeCost ||
        (parsed.parallelism !== 1 && parsed.parallelism !== 4) ||
        parsed.outputLen !== ARGON2_POLICY_PARAMS.outputLen ||
        parsed.saltLen < ARGON2_POLICY_PARAMS.saltLen
      ) {
        return {
          verified: false,
          profileId: null,
          needsRehash: false,
          rejectedReason: 'UNKNOWN_HASH_FORMAT',
        };
      }
      parsedParallelism = parsed.parallelism;
    } catch {
      return {
        verified: false,
        profileId: null,
        needsRehash: false,
        rejectedReason: 'UNKNOWN_HASH_FORMAT',
      };
    }

    const normalized = candidatePassword.normalize('NFC');
    const codePoints = countUnicodeCodePoints(normalized);
    if (codePoints === 0 || codePoints > NEW_PASSWORD_MAX_CODEPOINTS) {
      return {
        verified: false,
        profileId: parsedParallelism === 4 ? 'pwd2-nfc-argon2id-p4' : 'pwd2-nfc-argon2id-v1',
        needsRehash: false,
      };
    }

    const verified = await verify(phc, normalized);
    return {
      verified,
      profileId: parsedParallelism === 4 ? 'pwd2-nfc-argon2id-p4' : 'pwd2-nfc-argon2id-v1',
      needsRehash: false,
    };
  }

  if (storedHash.startsWith('$argon2id$')) {
    const matchedProfile = isApprovedBareArgon2Profile(storedHash);
    if (!matchedProfile) {
      return {
        verified: false,
        profileId: null,
        needsRehash: false,
        rejectedReason: 'UNKNOWN_HASH_FORMAT',
      };
    }

    const normalized = candidatePassword.normalize('NFC');
    const codePoints = countUnicodeCodePoints(normalized);
    if (codePoints === 0 || codePoints > NEW_PASSWORD_MAX_CODEPOINTS) {
      return {
        verified: false,
        profileId: matchedProfile,
        needsRehash: false,
      };
    }

    const verified = await verify(storedHash, normalized);
    return {
      verified,
      profileId: matchedProfile,
      needsRehash: false,
    };
  }

  if (storedHash.startsWith(LEGACY_SCRYPT_V1_PREFIX)) {
    return verifyLegacyScryptV1(storedHash, candidatePassword);
  }

  return {
    verified: false,
    profileId: null,
    needsRehash: false,
    rejectedReason: 'UNKNOWN_HASH_FORMAT',
  };
}
