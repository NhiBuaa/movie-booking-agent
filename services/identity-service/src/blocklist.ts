import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BLOCKLIST_DIR = fileURLToPath(new URL('../data/blocklist', import.meta.url));
const MANIFEST_FILENAME = 'manifest.json';

interface BlocklistManifest {
  version: string;
  files: Record<
    string,
    {
      sha256: string;
      lines?: number;
    }
  >;
}

export class RegistrationBlocklistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistrationBlocklistError';
  }
}

export interface RegistrationBlocklistOptions {
  blocklistDir?: string;
}

const cachedDatasets = new Map<string, Promise<ReadonlySet<string>>>();

function timingSafeHexEqual(actualHex: string, expectedHex: string): boolean {
  const normalizedActual = actualHex.toUpperCase();
  const normalizedExpected = expectedHex.toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(normalizedActual) || !/^[0-9A-F]{64}$/.test(normalizedExpected)) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(normalizedActual, 'ascii'),
    Buffer.from(normalizedExpected, 'ascii')
  );
}

async function readAndLoadBlocklist(blocklistDir: string): Promise<ReadonlySet<string>> {
  const manifestPath = path.join(blocklistDir, MANIFEST_FILENAME);
  let rawManifest: string;
  try {
    rawManifest = await fs.readFile(manifestPath, 'utf8');
  } catch {
    throw new RegistrationBlocklistError(`Missing blocklist manifest at ${manifestPath}.`);
  }

  let manifest: BlocklistManifest;
  try {
    manifest = JSON.parse(rawManifest) as BlocklistManifest;
  } catch {
    throw new RegistrationBlocklistError('Invalid blocklist manifest JSON format.');
  }

  if (!manifest?.files || Object.keys(manifest.files).length === 0) {
    throw new RegistrationBlocklistError('Blocklist manifest contains no dataset entries.');
  }

  const blockedPasswords = new Set<string>();

  for (const [filename, meta] of Object.entries(manifest.files)) {
    if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
      throw new RegistrationBlocklistError(`Unsafe blocklist filename in manifest: ${filename}`);
    }

    const filePath = path.join(blocklistDir, filename);
    let rawBytes: Buffer;
    try {
      rawBytes = await fs.readFile(filePath);
    } catch {
      throw new RegistrationBlocklistError(`Missing blocklist dataset file: ${filename}`);
    }

    const actualSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
    if (!timingSafeHexEqual(actualSha, meta.sha256 ?? '')) {
      throw new RegistrationBlocklistError(`SHA-256 verification failed for blocklist file: ${filename}`);
    }

    const lines = rawBytes.toString('utf8').split(/\r?\n/);
    for (const line of lines) {
      if (line.length === 0) continue;
      blockedPasswords.add(line.normalize('NFC').toLowerCase());
    }
  }

  return blockedPasswords;
}

export function clearRegistrationBlocklistCache(): void {
  cachedDatasets.clear();
}

export async function loadRegistrationBlocklist(
  options: RegistrationBlocklistOptions = {}
): Promise<ReadonlySet<string>> {
  const resolvedDir = path.resolve(
    options.blocklistDir ?? process.env.IDENTITY_REGISTRATION_BLOCKLIST_DIR ?? DEFAULT_BLOCKLIST_DIR
  );

  let pending = cachedDatasets.get(resolvedDir);
  if (!pending) {
    pending = readAndLoadBlocklist(resolvedDir).catch((err) => {
      cachedDatasets.delete(resolvedDir);
      throw err;
    });
    cachedDatasets.set(resolvedDir, pending);
  }
  return await pending;
}
