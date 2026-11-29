import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const NEW_PASSWORD_MIN_CODEPOINTS = 15;
export const NEW_PASSWORD_MAX_CODEPOINTS = 128;

export const DEFAULT_COMMON_PASSWORDS_PATH = fileURLToPath(
  new URL('../test-data/passwords/common-credentials-fixture.txt', import.meta.url)
);
export const DEFAULT_COMMON_PASSWORDS_SHA256 =
  'FBDA106F8E2E5933714A958075A4BEC3EE7A09AC1DFD40CEBB4117D57DA55C39';

export interface DatasetLoadOptions {
  filePath?: string;
  expectedSha256?: string;
}

export interface PasswordValidationResult {
  ok: boolean;
  normalizedPassword?: string;
  reason?: 'TOO_SHORT' | 'TOO_LONG' | 'COMPROMISED_PASSWORD';
}

export function countUnicodeCodePoints(value: string): number {
  return Array.from(value).length;
}

export async function loadCommonPasswordDataset(
  options: DatasetLoadOptions = {}
): Promise<ReadonlySet<string>> {
  const targetPath = options.filePath ?? process.env.IDENTITY_COMMON_PASSWORDS_PATH ?? DEFAULT_COMMON_PASSWORDS_PATH;
  const expectedSha = (
    options.expectedSha256 ??
    process.env.IDENTITY_COMMON_PASSWORDS_SHA256 ??
    DEFAULT_COMMON_PASSWORDS_SHA256
  ).toUpperCase();

  if (!/^[0-9A-F]{64}$/.test(expectedSha)) {
    throw new Error('Invalid expected SHA-256 format for common credentials dataset.');
  }

  const rawBytes = await fs.readFile(targetPath);
  const actualSha = crypto.createHash('sha256').update(rawBytes).digest('hex').toUpperCase();
  if (!crypto.timingSafeEqual(Buffer.from(actualSha, 'ascii'), Buffer.from(expectedSha, 'ascii'))) {
    throw new Error('Common credentials dataset SHA-256 checksum verification failed.');
  }

  const entries = new Set<string>();
  const lines = rawBytes.toString('utf8').split(/\r?\n/);
  for (const line of lines) {
    if (line.length === 0) continue;
    const normalized = line.normalize('NFC');
    entries.add(normalized);
    entries.add(normalized.toLowerCase());
  }
  return entries;
}

export async function validateNewCustomerPassword(
  rawPassword: string,
  datasetOptions?: DatasetLoadOptions
): Promise<PasswordValidationResult> {
  // Never trim leading/trailing spaces; normalize canonical NFC only.
  const normalized = rawPassword.normalize('NFC');
  const codePointCount = countUnicodeCodePoints(normalized);

  if (codePointCount < NEW_PASSWORD_MIN_CODEPOINTS) {
    return { ok: false, reason: 'TOO_SHORT' };
  }
  if (codePointCount > NEW_PASSWORD_MAX_CODEPOINTS) {
    return { ok: false, reason: 'TOO_LONG' };
  }

  const breachedSet = await loadCommonPasswordDataset(datasetOptions);
  if (breachedSet.has(normalized) || breachedSet.has(normalized.toLowerCase())) {
    return { ok: false, reason: 'COMPROMISED_PASSWORD' };
  }

  return { ok: true, normalizedPassword: normalized };
}

export async function createLegacyScryptV1Hash(rawPassword: string): Promise<string> {
  const normalized = rawPassword.normalize('NFKC');
  const saltHex = crypto.randomBytes(16).toString('hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(normalized, saltHex, 32, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `legacy-v1-scrypt-nfkc:${saltHex}:${derived.toString('hex')}`;
}
