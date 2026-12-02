import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const DEFAULT_BLOCKLIST_DIR = fileURLToPath(
  new URL('../../../assets/blocklists', import.meta.url)
);

const BlocklistManifestSchema = z.object({
  version: z.string().min(1),
  files: z
    .array(
      z.object({
        filename: z.string().min(1),
        sha256: z.string().regex(/^[0-9a-f]{64}$/i),
        lineCount: z.number().int().positive(),
      })
    )
    .min(1),
});

export class PasswordBlocklistUnavailableError extends Error {
  readonly code = 'SERVICE_UNAVAILABLE' as const;
  readonly httpStatus = 503 as const;

  constructor(message: string) {
    super(message);
    this.name = 'PasswordBlocklistUnavailableError';
  }
}

export class PasswordBlocklistService {
  private readonly blocklistDir: string;
  private readonly blockedLowerNfc = new Set<string>();
  private ready = false;
  private initError: Error | null = null;

  private constructor(blocklistDir: string) {
    this.blocklistDir = blocklistDir;
  }

  static async loadAndVerify(blocklistDir = DEFAULT_BLOCKLIST_DIR): Promise<PasswordBlocklistService> {
    const instance = new PasswordBlocklistService(path.resolve(blocklistDir));
    try {
      const manifestPath = path.join(instance.blocklistDir, 'manifest.json');
      const manifestRaw = await fs.readFile(manifestPath, 'utf8');
      const manifest = BlocklistManifestSchema.parse(JSON.parse(manifestRaw));

      for (const entry of manifest.files) {
        const resolved = path.resolve(instance.blocklistDir, entry.filename);
        if (!resolved.startsWith(instance.blocklistDir + path.sep)) {
          throw new PasswordBlocklistUnavailableError(`Unsafe blocklist entry path "${entry.filename}".`);
        }
        const rawBytes = await fs.readFile(resolved);
        const actualSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
        if (actualSha.toLowerCase() !== entry.sha256.toLowerCase()) {
          throw new PasswordBlocklistUnavailableError(
            `SHA-256 mismatch for blocklist "${entry.filename}".`
          );
        }

        const lines = rawBytes.toString('utf8').split(/\r?\n/);
        for (const rawLine of lines) {
          const normalized = rawLine.trim().normalize('NFC').toLowerCase();
          if (normalized.length > 0) {
            instance.blockedLowerNfc.add(normalized);
          }
        }
      }

      if (instance.blockedLowerNfc.size === 0) {
        throw new PasswordBlocklistUnavailableError('Verified blocklist dataset is empty.');
      }

      instance.ready = true;
      return instance;
    } catch (err) {
      const wrapped =
        err instanceof PasswordBlocklistUnavailableError
          ? err
          : new PasswordBlocklistUnavailableError(
              err instanceof Error ? err.message : 'Failed to load password blocklist'
            );
      instance.initError = wrapped;
      instance.ready = false;
      throw wrapped;
    }
  }

  static createUnavailable(reason: string): PasswordBlocklistService {
    const svc = new PasswordBlocklistService(DEFAULT_BLOCKLIST_DIR);
    svc.ready = false;
    svc.initError = new PasswordBlocklistUnavailableError(reason);
    return svc;
  }

  isBlocked(normalizedLowerNfc: string): boolean {
    if (!this.ready || this.initError) {
      throw this.initError ?? new PasswordBlocklistUnavailableError('Password blocklist unavailable.');
    }
    return this.blockedLowerNfc.has(normalizedLowerNfc.normalize('NFC').toLowerCase());
  }

  get entryCount(): number {
    return this.blockedLowerNfc.size;
  }
}
