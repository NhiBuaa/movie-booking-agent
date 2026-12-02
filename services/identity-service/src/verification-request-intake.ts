import crypto from 'node:crypto';
import { isValidVerificationEmail, normalizeVerificationEmailInput } from '@platform/contracts';
import type pg from 'pg';

const RECEIPT_TTL_SECONDS = 5 * 60;
const MAX_ATTEMPTS = 5;
const RECEIPT_KEY_CONTEXT = 'identity/email-verification/public-request/v2';
const PADDED_INPUT_BYTES = 1024;
const EMAIL_LENGTH_BYTES = 2;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

type IntakeDependencies = {
  pool: pg.Pool;
  encryptionKey: string;
  now?: () => Date;
};

export type PublicVerificationIssuer = (
  transaction: pg.PoolClient,
  receipt: { id: string; email: string; receivedAt: Date; expiresAt: Date }
) => Promise<void>;

type ProcessingOutcome = 'EMPTY' | 'COMPLETED' | 'RETRY_SCHEDULED' | 'DISCARDED';

function receiptKey(secret: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, '', RECEIPT_KEY_CONTEXT, 32));
}

function assertNormalizedEmail(email: string): void {
  if (normalizeVerificationEmailInput(email) !== email || !isValidVerificationEmail(email)) {
    throw new Error('INVALID_RECEIPT_INPUT');
  }
}

function sealInput(key: string, id: string, email: string): string {
  assertNormalizedEmail(email);
  const emailBytes = Buffer.from(email, 'utf8');
  const plaintext = Buffer.alloc(PADDED_INPUT_BYTES);
  if (emailBytes.length > plaintext.length - EMAIL_LENGTH_BYTES) throw new Error('INVALID_RECEIPT_INPUT');
  plaintext.writeUInt16BE(emailBytes.length);
  emailBytes.copy(plaintext, EMAIL_LENGTH_BYTES);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', receiptKey(key), iv);
  cipher.setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

function openInput(key: string, id: string, encoded: string): string {
  const data = Buffer.from(encoded, 'base64url');
  if (data.length !== 12 + 16 + PADDED_INPUT_BYTES) throw new Error('INVALID_RECEIPT_INPUT');
  const decipher = crypto.createDecipheriv('aes-256-gcm', receiptKey(key), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(data.subarray(12, 28));
  const plaintext = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
  const emailEnd = EMAIL_LENGTH_BYTES + plaintext.readUInt16BE(0);
  if (emailEnd > plaintext.length) throw new Error('INVALID_RECEIPT_INPUT');
  const email = utf8Decoder.decode(plaintext.subarray(EMAIL_LENGTH_BYTES, emailEnd));
  assertNormalizedEmail(email);
  return email;
}

export async function enqueuePublicVerificationRequest(
  { pool, encryptionKey, now }: IntakeDependencies,
  email: string
): Promise<void> {
  const id = crypto.randomUUID();
  await pool.query(
    `WITH received AS MATERIALIZED (SELECT COALESCE($3::timestamptz, clock_timestamp()) AS at)
     INSERT INTO "email_verification_request_receipts"
       ("id", "encrypted_input", "received_at", "available_at", "expires_at")
     SELECT $1, $2, at, at, at + $4::integer * interval '1 second' FROM received`,
    [id, sealInput(encryptionKey, id, email), now?.() ?? null, RECEIPT_TTL_SECONDS]
  );
}

export async function processNextPublicVerificationRequest(
  { pool, encryptionKey, now, issue }: IntakeDependencies & { issue: PublicVerificationIssuer }
): Promise<ProcessingOutcome> {
  const client = await pool.connect();
  let discardConnection = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '1s'; SET LOCAL statement_timeout = '3s'");
    const selected = await client.query<{
      id: string;
      encrypted_input: string;
      received_at: Date;
      expires_at: Date;
      attempts: number;
    }>(
      `WITH sample AS MATERIALIZED (SELECT COALESCE($1::timestamptz, clock_timestamp()) AS at)
       SELECT r."id", r."encrypted_input", r."received_at", r."expires_at", r."attempts"
         FROM "email_verification_request_receipts" r, sample
        WHERE r."available_at" <= sample.at AND r."expires_at" > sample.at
        ORDER BY r."available_at", r."id" LIMIT 1 FOR UPDATE OF r SKIP LOCKED`,
      [now?.() ?? null]
    );
    const receipt = selected.rows[0];
    let outcome: ProcessingOutcome = 'EMPTY';

    if (receipt) {
      await client.query('SAVEPOINT issue_public_receipt');
      try {
        const email = openInput(encryptionKey, receipt.id, receipt.encrypted_input);
        await issue(client, {
          id: receipt.id,
          email,
          receivedAt: receipt.received_at,
          expiresAt: receipt.expires_at,
        });
        // Discover deferred write failures while the original issuance can still be rolled back.
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        await client.query('RELEASE SAVEPOINT issue_public_receipt');
        outcome = 'COMPLETED';
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT issue_public_receipt');
        const nextAttempt = receipt.attempts + 1;
        const backoffSeconds = 2 ** (nextAttempt - 1);
        const retry = nextAttempt < MAX_ATTEMPTS && await client.query(
          `WITH sample AS MATERIALIZED (SELECT COALESCE($3::timestamptz, clock_timestamp()) AS at)
           UPDATE "email_verification_request_receipts"
              SET "attempts" = "attempts" + 1, "available_at" = sample.at + $2::integer * interval '1 second'
             FROM sample
            WHERE "id" = $1 AND "expires_at" > sample.at + $2::integer * interval '1 second'`,
          [receipt.id, backoffSeconds, now?.() ?? null]
        );
        outcome = retry && retry.rowCount === 1 ? 'RETRY_SCHEDULED' : 'DISCARDED';
      }

      // The worker needs no speculative replay after a lost COMMIT ACK. The receipt and all
      // source writes either commit together or remain independently eligible for retry.
      if (outcome !== 'RETRY_SCHEDULED') {
        await client.query(`DELETE FROM "email_verification_request_receipts" WHERE "id" = $1`, [receipt.id]);
      }
    }
    const committed = await client.query('COMMIT');
    if (committed.command !== 'COMMIT') throw new Error('RECEIPT_COMMIT_UNCONFIRMED');
    return outcome;
  } catch (error) {
    discardConnection = true;
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release(discardConnection);
  }
}

const PURGE_BATCH_SIZE = 200;

export async function purgeExpiredPublicVerificationRequests({ pool, now }: Omit<IntakeDependencies, 'encryptionKey'>): Promise<number> {
  const result = await pool.query(
    `WITH sample AS MATERIALIZED (SELECT COALESCE($1::timestamptz, clock_timestamp()) AS at), expired AS (
       SELECT r."id" FROM "email_verification_request_receipts" r, sample
        WHERE r."expires_at" <= sample.at
        ORDER BY r."expires_at" LIMIT $2 FOR UPDATE OF r SKIP LOCKED
     ) DELETE FROM "email_verification_request_receipts" r USING expired WHERE r."id" = expired."id"`,
    [now?.() ?? null, PURGE_BATCH_SIZE]
  );
  return result.rowCount ?? 0;
}

export function startPublicVerificationRequestWorker(
  input: IntakeDependencies & {
    issue: PublicVerificationIssuer;
    onFailure?: (code: 'RETRY_SCHEDULED' | 'DISCARDED' | 'WORKER_DB_ERROR' | 'RECEIPT_PURGE_ERROR') => void;
  }
): { stop: () => Promise<void> } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let active: Promise<void> | undefined;
  let purgeAt = 0;

  const tick = () => {
    active = (async () => {
      if (Date.now() >= purgeAt) {
        purgeAt = Date.now() + 30_000;
        try {
          if (await purgeExpiredPublicVerificationRequests(input) === PURGE_BATCH_SIZE) purgeAt = 0;
        } catch {
          input.onFailure?.('RECEIPT_PURGE_ERROR');
        }
      }
      try {
        for (let i = 0; i < 20 && !stopped; i++) {
          const outcome = await processNextPublicVerificationRequest(input);
          if (outcome === 'EMPTY') break;
          if (outcome === 'RETRY_SCHEDULED' || outcome === 'DISCARDED') input.onFailure?.(outcome);
        }
      } catch {
        input.onFailure?.('WORKER_DB_ERROR');
      }
    })().finally(() => {
      if (!stopped) timer = setTimeout(tick, 500);
    });
  };
  tick();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await active;
    },
  };
}
