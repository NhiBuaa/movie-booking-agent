import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';

type IdentityRequestInit = Omit<RequestInit, 'body'> & { body?: string };
const MAX_IDENTITY_RESPONSE_BYTES = 64 * 1024;

export async function fetchIdentity(
  endpoint: string,
  init: IdentityRequestInit,
  caFile = process.env.IDENTITY_INTERNAL_CA_FILE?.trim()
): Promise<Response> {
  const url = new URL(endpoint);
  if (process.env.NODE_ENV !== 'production' && (!caFile || url.protocol !== 'https:')) {
    return fetch(url, { ...init, redirect: 'manual' });
  }
  if (url.protocol !== 'https:' || !caFile) {
    throw new Error('HTTPS and IDENTITY_INTERNAL_CA_FILE are required for production Identity requests.');
  }

  const ca = await readFile(caFile, { encoding: 'utf8', signal: init.signal ?? undefined });
  if (ca.trim().length === 0) throw new Error('Identity trust bundle is empty.');
  const headers = new Headers(init.headers);
  if (init.body !== undefined) {
    headers.set('content-length', String(Buffer.byteLength(init.body)));
  }

  // This CA applies to this connection only. The hostname must match a SAN.
  return new Promise<Response>((resolve, reject) => {
    const req = request(url, {
      method: init.method,
      headers: Object.fromEntries(headers),
      ca,
      rejectUnauthorized: true,
      checkServerIdentity(hostname, peer) {
        const mismatch = checkServerIdentity(hostname, peer);
        if (mismatch) return mismatch;
        const cert = new X509Certificate(peer.raw);
        const san = isIP(hostname) ? cert.checkIP(hostname) : cert.checkHost(hostname, { subject: 'never' });
        if (!san) return new Error('Identity certificate has no matching subject alternative name.');
        return undefined;
      },
      signal: init.signal ?? undefined,
    }, (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_IDENTITY_RESPONSE_BYTES) {
          reject(new Error('Identity response exceeded its size limit.'));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.once('error', reject);
      res.once('end', () => {
        try {
          const responseHeaders = new Headers();
          for (const [name, values] of Object.entries(res.headersDistinct)) {
            for (const value of values ?? []) responseHeaders.append(name, value);
          }
          const status = res.statusCode ?? 502;
          const body = status === 204 || status === 205 || status === 304
            ? null
            : Buffer.concat(chunks).toString('utf8');
          resolve(new Response(body, { status, headers: responseHeaders }));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.once('error', reject);
    req.end(init.body);
  });
}
