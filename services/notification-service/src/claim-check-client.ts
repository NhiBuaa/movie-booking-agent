import { X509Certificate } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';
import type { TlsCertificateBundle } from '@platform/contracts/server/mtls-transport';
import {
  InternalClaimCheckConsumeResponseSchema,
  type InternalClaimCheckConsumeResponse,
} from '@platform/contracts';

import { claimCheckDenialCodes } from './error-codes.ts';

export type ClaimCheckResolution =
  | {
      status: 'READY';
      toEmail: string;
      otp: string;
      expiresAt: string;
    }
  | {
      status: 'CANCEL';
      reasonCode: string;
    }
  | {
      status: 'RETRYABLE_ERROR';
      errorCode: string;
    };

export interface ClaimCheckClient {
  consume(input: {
    claimId: string;
    attemptNumber: number;
    signal?: AbortSignal;
  }): Promise<ClaimCheckResolution>;
}

export interface CreateClaimCheckClientOptions {
  identityInternalUrl: string;
  claimCheckServiceKey: string;
  caPem?: string;
  clientTls?: TlsCertificateBundle;
  timeoutMs?: number;
}

function sendClaimCheckHttpRequest(input: {
  endpointUrl: URL;
  claimCheckServiceKey: string;
  caPem?: string;
  clientTls?: TlsCertificateBundle;
  body: string;
  signal: AbortSignal;
}): Promise<{ status: number; rawBody: string }> {
  const { endpointUrl, claimCheckServiceKey, caPem, clientTls, body, signal } = input;
  const isHttps = endpointUrl.protocol === 'https:';
  const port = endpointUrl.port
    ? Number.parseInt(endpointUrl.port, 10)
    : isHttps
      ? 443
      : 80;

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }

    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'X-Claim-Check-Key': claimCheckServiceKey,
      'X-Service-Id': 'notification-service',
    };

    const onResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        signal.removeEventListener('abort', onAbort);
        resolve({
          status: res.statusCode ?? 0,
          rawBody: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      });
    };

    const req = isHttps
      ? https.request(
          {
            hostname: endpointUrl.hostname.replace(/^\[(.*)\]$/, '$1'),
            port,
            path: `${endpointUrl.pathname}${endpointUrl.search}`,
            method: 'POST',
            headers,
            ...(clientTls ?? (caPem ? { ca: caPem } : {})),
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
            checkServerIdentity(hostname, peer) {
              const mismatch = tls.checkServerIdentity(hostname, peer);
              if (mismatch) return mismatch;
              const cert = new X509Certificate(peer.raw);
              const san = isIP(hostname) ? cert.checkIP(hostname) : cert.checkHost(hostname, { subject: 'never' });
              if (!san) return new Error('Identity certificate has no matching subject alternative name.');
              return undefined;
            },
          },
          onResponse
        )
      : http.request(
          {
            hostname: endpointUrl.hostname.replace(/^\[(.*)\]$/, '$1'),
            port,
            path: `${endpointUrl.pathname}${endpointUrl.search}`,
            method: 'POST',
            headers,
          },
          onResponse
        );

    const onAbort = () => {
      const err = new Error('Claim Check request aborted');
      err.name = 'AbortError';
      req.destroy(err);
    };

    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.end(body);
  });
}

export function createClaimCheckClient(options: CreateClaimCheckClientOptions): ClaimCheckClient {
  const { identityInternalUrl, claimCheckServiceKey, caPem, clientTls, timeoutMs = 5_000 } = options;
  const endpointUrl = new URL(`${identityInternalUrl.replace(/\/+$/, '')}/api/internal/claim-check/consume`);
  if (endpointUrl.protocol !== 'https:' && endpointUrl.protocol !== 'http:') {
    throw new Error('IDENTITY_INTERNAL_URL must use https:// or http:// protocol.');
  }
  if (clientTls && endpointUrl.protocol !== 'https:') {
    throw new Error('Identity mTLS requires an https:// endpoint.');
  }

  return {
    async consume(input): Promise<ClaimCheckResolution> {
      const internalController = new AbortController();
      const timer = setTimeout(() => {
        const timeoutErr = new Error('Claim Check timeout');
        timeoutErr.name = 'TimeoutError';
        internalController.abort(timeoutErr);
      }, timeoutMs);

      const forwardExternalAbort = () => {
        const abortErr = new Error('Claim Check signal aborted');
        abortErr.name = 'AbortError';
        internalController.abort(abortErr);
      };
      if (input.signal?.aborted) {
        clearTimeout(timer);
        return { status: 'RETRYABLE_ERROR', errorCode: 'CLAIM_CHECK_ABORTED' };
      }
      input.signal?.addEventListener('abort', forwardExternalAbort, { once: true });

      try {
        const res = await sendClaimCheckHttpRequest({
          endpointUrl,
          claimCheckServiceKey,
          caPem,
          clientTls,
          signal: internalController.signal,
          body: JSON.stringify({
            claimId: input.claimId,
            attemptNumber: input.attemptNumber,
          }),
        });

        // Never follow redirects on internal service-to-service Claim Check calls (`#3`).
        if (res.status >= 300 && res.status < 400) {
          return {
            status: 'RETRYABLE_ERROR',
            errorCode: `IDENTITY_REDIRECT_${res.status}`,
          };
        }

        if (res.status >= 500 || res.status === 0) {
          return {
            status: 'RETRYABLE_ERROR',
            errorCode: `IDENTITY_HTTP_${res.status}`,
          };
        }

        let rawJson: unknown = null;
        try {
          rawJson = JSON.parse(res.rawBody);
        } catch {
          rawJson = null;
        }
        const parsed = InternalClaimCheckConsumeResponseSchema.safeParse(rawJson);

        if (!parsed.success) {
          if (res.status === 404 || res.status === 409 || res.status === 410) {
            return {
              status: 'CANCEL',
              reasonCode: `IDENTITY_HTTP_${res.status}`,
            };
          }
          return {
            status: 'RETRYABLE_ERROR',
            errorCode: 'CLAIM_CHECK_MALFORMED_RESPONSE',
          };
        }

        const data: InternalClaimCheckConsumeResponse = parsed.data;
        if (!data.deliver) {
          if (![404, 409, 410].includes(res.status)) {
            return { status: 'RETRYABLE_ERROR', errorCode: `CLAIM_CHECK_UNEXPECTED_${res.status}` };
          }
          return {
            status: 'CANCEL',
            reasonCode: claimCheckDenialCodes.has(data.reasonCode)
              ? data.reasonCode
              : 'CLAIM_CHECK_UNRECOGNIZED_DENIAL',
          };
        }

        if (res.status < 200 || res.status >= 300) {
          return {
            status: 'RETRYABLE_ERROR',
            errorCode: `CLAIM_CHECK_UNEXPECTED_${res.status}`,
          };
        }

        return {
          status: 'READY',
          toEmail: data.toEmail,
          otp: data.otp,
          expiresAt: data.expiresAt,
        };
      } catch {
        if (input.signal?.aborted) {
          return { status: 'RETRYABLE_ERROR', errorCode: 'CLAIM_CHECK_ABORTED' };
        }
        return {
          status: 'RETRYABLE_ERROR',
          errorCode: internalController.signal.aborted ? 'CLAIM_CHECK_TIMEOUT' : 'CLAIM_CHECK_NETWORK_ERROR',
        };
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', forwardExternalAbort);
      }
    },
  };
}
