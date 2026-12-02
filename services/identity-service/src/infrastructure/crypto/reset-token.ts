import crypto from 'node:crypto';

/**
 * Generates an opaque 256-bit (32 bytes -> 43 chars base64url) single-use Step 2 -> Step 3 reset grant token
 * and its SHA-256 hex digest for DB storage (raw token is never persisted).
 */
export function issueResetGrantToken(): { rawGrantToken: string; grantTokenHash: string } {
  const rawGrantToken = crypto.randomBytes(32).toString('base64url');
  return {
    rawGrantToken,
    grantTokenHash: hashResetGrantToken(rawGrantToken),
  };
}

export function hashResetGrantToken(rawGrantToken: string): string {
  return crypto.createHash('sha256').update(rawGrantToken.trim(), 'utf8').digest('hex');
}
