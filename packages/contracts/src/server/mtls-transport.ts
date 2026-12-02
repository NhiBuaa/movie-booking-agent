import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import type { OutgoingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';

export interface TlsCertificateBundle {
  cert: string;
  key: string;
  ca: string;
}

interface HttpsMtlsPolicy {
  verifyServerSan?: boolean;
  maxResponseBytes?: number;
}

export interface ResolveIdentityMtlsFetchOptions extends HttpsMtlsPolicy {
  identityBaseUrl: string;
  fetchImpl?: typeof fetch;
  tls?: TlsCertificateBundle;
  env?: Record<string, string | undefined>;
  servicePrefix?: 'IDENTITY_MTLS' | 'WEB_BFF_MTLS' | 'NOTIFICATION_MTLS' | 'CINEMA_CORE_MTLS';
}

const pemStatCache = new Map<string, { mtimeMs: number; content: string }>();

export function readCachedPemFile(filePath: string, label: string): string {
  const trimmed = filePath.trim();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(trimmed);
  } catch (err) {
    throw new Error(
      `Unable to stat ${label} file "${trimmed}": ${err instanceof Error ? err.message : 'stat_error'}`
    );
  }
  const prev = pemStatCache.get(trimmed);
  if (prev && prev.mtimeMs === stat.mtimeMs) {
    return prev.content;
  }
  const content = fs.readFileSync(trimmed, 'utf8').trim();
  if (!content) {
    throw new Error(`${label} file "${trimmed}" is empty.`);
  }
  pemStatCache.set(trimmed, { mtimeMs: stat.mtimeMs, content });
  return content;
}

export function readOptionalPemSource(
  pemVal: string | undefined,
  fileVal: string | undefined,
  label: string
): string | undefined {
  const inline = pemVal?.trim();
  if (inline) {
    return inline.replace(/\\n/g, '\n');
  }
  if (fileVal && fileVal.trim().length > 0) {
    return readCachedPemFile(fileVal, label);
  }
  return undefined;
}

export function loadTlsBundleFromEnv(
  env: Record<string, string | undefined>,
  prefixes: readonly string[]
): TlsCertificateBundle | undefined {
  const pick = (suffix: 'CERT' | 'KEY' | 'CA'): string | undefined => {
    for (const prefix of prefixes) {
      const val = readOptionalPemSource(
        env[`${prefix}_${suffix}_PEM`],
        env[`${prefix}_${suffix}_FILE`],
        `${prefix}_${suffix}`
      );
      if (val !== undefined) return val;
    }
    return undefined;
  };

  const cert = pick('CERT');
  const key = pick('KEY');
  const ca = pick('CA') ?? readOptionalPemSource(env.IDENTITY_TLS_CA_PEM, env.IDENTITY_TLS_CA_FILE, 'IDENTITY_TLS_CA');

  const partial = [cert, key].filter((v) => v !== undefined).length;
  if (partial === 0 && !ca) return undefined;
  if (!cert || !key || !ca) {
    throw new Error(
      `Incomplete TLS/mTLS configuration for [${prefixes.join(', ')}]: cert, key, and CA must all be provided together.`
    );
  }
  return { cert, key, ca };
}

export function isLoopbackHostnameOrUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function checkServerSan(hostname: string, peer: PeerCertificate): Error | undefined {
  const mismatch = checkServerIdentity(hostname, peer);
  if (mismatch) return mismatch;
  const certificate = new X509Certificate(peer.raw);
  const match = isIP(hostname)
    ? certificate.checkIP(hostname)
    : certificate.checkHost(hostname, { subject: 'never' });
  if (!match) return new Error('Identity certificate has no matching subject alternative name.');
}

export function createHttpsMtlsFetch(
  tls: TlsCertificateBundle,
  policy: HttpsMtlsPolicy = {}
): typeof fetch {
  return (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:') {
      return Promise.reject(
        new Error(`mTLS transport requires https:// endpoint, received ${url.protocol}`)
      );
    }

    const method = (
      init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')
    ).toUpperCase();
    const incomingHeaders = new Headers(
      init?.headers ?? (typeof input === 'object' && 'headers' in input ? input.headers : undefined)
    );
    const outgoingHeaders: OutgoingHttpHeaders = {};
    incomingHeaders.forEach((value, key) => {
      outgoingHeaders[key] = value;
    });

    const bodyRaw = init?.body;
    let bodyBuffer: Buffer | undefined;
    if (typeof bodyRaw === 'string') {
      bodyBuffer = Buffer.from(bodyRaw, 'utf8');
    } else if (bodyRaw instanceof Uint8Array) {
      bodyBuffer = Buffer.from(bodyRaw.buffer, bodyRaw.byteOffset, bodyRaw.byteLength);
    } else if (bodyRaw !== undefined && bodyRaw !== null) {
      return Promise.reject(new Error('Unsupported request body type for mTLS transport.'));
    }

    if (bodyBuffer !== undefined && outgoingHeaders['content-length'] === undefined) {
      outgoingHeaders['content-length'] = String(bodyBuffer.byteLength);
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (!settled) {
          settled = true;
          const abortErr = new Error('The operation was aborted.');
          abortErr.name = 'AbortError';
          req.destroy(abortErr);
          reject(abortErr);
        }
      };

      if (init?.signal?.aborted) {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }

      const req = https.request(
        {
          protocol: 'https:',
          hostname: url.hostname,
          port: url.port ? Number.parseInt(url.port, 10) : 443,
          path: `${url.pathname}${url.search}`,
          method,
          headers: outgoingHeaders,
          cert: tls.cert,
          key: tls.key,
          ca: tls.ca,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          checkServerIdentity: policy.verifyServerSan ? checkServerSan : checkServerIdentity,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            totalBytes += chunk.length;
            if (policy.maxResponseBytes !== undefined && totalBytes > policy.maxResponseBytes) {
              settled = true;
              init?.signal?.removeEventListener('abort', onAbort);
              reject(new Error('Identity response exceeded its size limit.'));
              res.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            init?.signal?.removeEventListener('abort', onAbort);

            const headers = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined) continue;
              if (Array.isArray(v)) {
                for (const item of v) {
                  headers.append(k, item);
                }
              } else {
                headers.set(k, v);
              }
            }
            const status = res.statusCode ?? 502;
            const payload =
              status === 204 || status === 205 || status === 304 || method === 'HEAD'
                ? null
                : Buffer.concat(chunks);
            try {
              resolve(new Response(payload, { status, headers }));
            } catch (error) {
              reject(error);
            }
          });
          res.on('error', (err) => {
            if (settled) return;
            settled = true;
            init?.signal?.removeEventListener('abort', onAbort);
            reject(err);
          });
        }
      );

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        init?.signal?.removeEventListener('abort', onAbort);
        reject(err);
      });

      init?.signal?.addEventListener('abort', onAbort, { once: true });

      if (bodyBuffer !== undefined) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  };
}

/**
 * Resolves the Identity Service HTTP/HTTPS+mTLS fetch implementation.
 * - Fails closed when mTLS is required without client credentials or when NODE_ENV=production
 *   attempts plain http:// to a non-loopback Identity endpoint.
 * - Honors injected `fetchImpl` for isolated unit test mocks.
 */
export function resolveIdentityMtlsFetch(options: ResolveIdentityMtlsFetchOptions): typeof fetch {
  if (options.fetchImpl) {
    return options.fetchImpl;
  }

  const env = options.env ?? process.env;
  const nodeEnv = env.NODE_ENV ?? 'development';
  const isLoopback = isLoopbackHostnameOrUrl(options.identityBaseUrl);
  const mtlsRequiredFlag = env.IDENTITY_MTLS_REQUIRED?.trim();
  const requireMtls =
    mtlsRequiredFlag !== undefined
      ? mtlsRequiredFlag === 'true' || mtlsRequiredFlag === '1'
      : nodeEnv === 'production' && !isLoopback;

  if (nodeEnv === 'production' && !isLoopback) {
    if (mtlsRequiredFlag === 'false' || mtlsRequiredFlag === '0') {
      throw new Error('IDENTITY_MTLS_REQUIRED cannot be disabled for non-loopback production Identity connections.');
    }
    if (!options.identityBaseUrl.startsWith('https://')) {
      throw new Error('Production Identity Service connections require https://.');
    }
  }

  const prefixes = options.servicePrefix
    ? [options.servicePrefix, 'IDENTITY_MTLS', 'WEB_BFF_MTLS']
    : ['IDENTITY_MTLS', 'WEB_BFF_MTLS', 'NOTIFICATION_MTLS', 'CINEMA_CORE_MTLS'];
  const tls = options.tls ?? loadTlsBundleFromEnv(env, prefixes);

  if (requireMtls) {
    if (!options.identityBaseUrl.startsWith('https://')) {
      throw new Error('mTLS requires https:// Identity Service base URL.');
    }
    if (!tls) {
      throw new Error(
        'IDENTITY_MTLS_CERT_FILE, IDENTITY_MTLS_KEY_FILE, and IDENTITY_MTLS_CA_FILE (or PEM equivalents) are required when mTLS is enabled.'
      );
    }
  }

  if (tls && options.identityBaseUrl.startsWith('https://')) {
    return createHttpsMtlsFetch(tls, options);
  }

  return fetch;
}
