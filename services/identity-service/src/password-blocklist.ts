import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCommonPasswordDataset, validateNewCustomerPassword, type DatasetLoadOptions, type PasswordValidationResult } from './password-policy.ts';

export const BLOCKLIST_MANIFEST_PATH = fileURLToPath(
  new URL('../assets/blocklists/manifest.json', import.meta.url)
);

export interface BlocklistManifest {
  schemaVersion: string;
  purpose: string;
  defaultDataset: {
    id: string;
    relativePath: string;
    sha256: string;
    normalization: 'NFC';
  };
}

export class PasswordBlocklistUnavailableError extends Error {
  readonly status = 503 as const;
  readonly code = 'SERVICE_UNAVAILABLE' as const;

  constructor(message = 'Password blocklist verification source is temporarily unavailable.', options?: ErrorOptions) {
    super(message, options);
    this.name = 'PasswordBlocklistUnavailableError';
  }
}

export interface PasswordBlocklistService {
  ensureLoaded(): Promise<ReadonlySet<string>>;
  validateNewPassword(rawPassword: string): Promise<PasswordValidationResult>;
}

async function readAndValidateManifest(manifestPath: string): Promise<BlocklistManifest> {
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf8');
  } catch (err) {
    throw new PasswordBlocklistUnavailableError('Failed to read password blocklist manifest.', { cause: err });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new PasswordBlocklistUnavailableError('Malformed password blocklist manifest JSON.', { cause: err });
  }

  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    typeof (parsed as BlocklistManifest).defaultDataset?.relativePath !== 'string' ||
    !/^[0-9A-F]{64}$/i.test((parsed as BlocklistManifest).defaultDataset?.sha256 ?? '') ||
    (parsed as BlocklistManifest).defaultDataset?.normalization !== 'NFC'
  ) {
    throw new PasswordBlocklistUnavailableError('Password blocklist manifest failed structural integrity check.');
  }

  return parsed as BlocklistManifest;
}

/**
 * Fail-closed server-side password blocklist service (PWD-004).
 * Never caches partial failures and rejects with 503 SERVICE_UNAVAILABLE on missing or tampered datasets.
 */
export function createPasswordBlocklistService(options: {
  manifestPath?: string;
  datasetOptions?: DatasetLoadOptions;
} = {}): PasswordBlocklistService {
  const manifestPath = options.manifestPath ?? BLOCKLIST_MANIFEST_PATH;

  async function resolveDatasetOptions(): Promise<DatasetLoadOptions> {
    if (options.datasetOptions?.filePath || options.datasetOptions?.expectedSha256) {
      return options.datasetOptions;
    }
    const manifest = await readAndValidateManifest(manifestPath);
    const resolvedDefaultPath = path.resolve(path.dirname(manifestPath), manifest.defaultDataset.relativePath);
    return {
      filePath: process.env.IDENTITY_COMMON_PASSWORDS_PATH ?? resolvedDefaultPath,
      expectedSha256: process.env.IDENTITY_COMMON_PASSWORDS_SHA256 ?? manifest.defaultDataset.sha256,
    };
  }

  return {
    async ensureLoaded(): Promise<ReadonlySet<string>> {
      const dsOpts = await resolveDatasetOptions();
      try {
        return await loadCommonPasswordDataset(dsOpts);
      } catch (err) {
        throw new PasswordBlocklistUnavailableError('Password blocklist dataset integrity check failed.', {
          cause: err,
        });
      }
    },

    async validateNewPassword(rawPassword: string): Promise<PasswordValidationResult> {
      const dsOpts = await resolveDatasetOptions();
      try {
        return await validateNewCustomerPassword(rawPassword, dsOpts);
      } catch (err) {
        throw new PasswordBlocklistUnavailableError('Password blocklist dataset unavailable during validation.', {
          cause: err,
        });
      }
    },
  };
}
