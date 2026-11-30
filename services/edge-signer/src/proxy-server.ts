import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { normalizeCanonicalIpLiteral } from '@platform/contracts';
import {
  EDGE_CLIENT_IP_SIGNATURE_HEADER,
  EDGE_CLIENT_IP_TIMESTAMP_HEADER,
  signVerifiedClientIpHeaders,
} from './client-ip-signer.ts';
import { loadEdgeSignerConfig, type EdgeSignerConfig } from './config/env.ts';

const BLOCKED_LEGACY_PATHS = [
  '/reset-password',
  '/auth/forgot-password/reset',
  '/api/auth/reset-password',
  '/api/auth/forget-password',
  '/api/auth/request-password-reset',
  '/api/auth/sign-up',
];

const SPOOFABLE_IP_HEADERS = new Set([
  'x-caddy-verified-client-ip',
  EDGE_CLIENT_IP_TIMESTAMP_HEADER,
  EDGE_CLIENT_IP_SIGNATURE_HEADER,
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export interface EdgeProxyRuntimeConfig extends EdgeSignerConfig {
  port: number;
  bindHost: string;
  upstreamUrl: URL;
  trustCaddyHeader: boolean;
}

export function isBlockedLegacyPath(rawUrlPath: string): boolean {
  const pathnameOnly = rawUrlPath.split('?')[0] ?? '/';
  const normalized = pathnameOnly.replace(/\/+$/, '') || '/';
  return BLOCKED_LEGACY_PATHS.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

export function loadEdgeProxyRuntimeConfig(
  env: Record<string, string | undefined> = process.env
): EdgeProxyRuntimeConfig {
  const base = loadEdgeSignerConfig(env);
  const upstreamRaw = env.EDGE_SIGNER_UPSTREAM_URL ?? 'http://customer-web:3000';
  const upstreamUrl = new URL(upstreamRaw);
  if (upstreamUrl.protocol !== 'http:') {
    throw new Error('EDGE_SIGNER_UPSTREAM_URL must use http:// inside the Compose/local network.');
  }
  const port = Number.parseInt(env.EDGE_SIGNER_PORT ?? '3000', 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('EDGE_SIGNER_PORT must be an integer between 0 and 65535.');
  }
  const bindHost = env.EDGE_SIGNER_BIND_HOST?.trim() || '0.0.0.0';
  const trustCaddyHeader = env.EDGE_SIGNER_TRUST_CADDY_HEADER === 'true';

  return {
    ...base,
    port,
    bindHost,
    upstreamUrl,
    trustCaddyHeader,
  };
}

function resolveRawClientIp(req: IncomingMessage, config: EdgeProxyRuntimeConfig): string {
  const socketIp = normalizeCanonicalIpLiteral(req.socket.remoteAddress ?? '');
  if (
    config.trustCaddyHeader &&
    socketIp &&
    config.trustedProxyPeers.includes(socketIp)
  ) {
    const caddyHdr = req.headers['x-caddy-verified-client-ip'];
    if (typeof caddyHdr === 'string' && caddyHdr.trim().length > 0) {
      return caddyHdr.trim();
    }
  }
  return req.socket.remoteAddress ?? '';
}

function buildUpstreamHeaders(
  req: IncomingMessage,
  signedHeaders: Record<string, string>
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (value === undefined || SPOOFABLE_IP_HEADERS.has(lower)) continue;
    headers[key] = value;
  }
  headers['x-caddy-verified-client-ip'] = signedHeaders['x-caddy-verified-client-ip'];
  headers['x-edge-client-ip-ts'] = signedHeaders['x-edge-client-ip-ts'];
  headers['x-edge-client-ip-sig'] = signedHeaders['x-edge-client-ip-sig'];
  return headers;
}

function writeJsonResponse(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, no-cache, must-revalidate',
    'referrer-policy': 'no-referrer',
  });
  res.end(JSON.stringify(body));
}

export async function startEdgeProxyServer(
  env: Record<string, string | undefined> = process.env
): Promise<{
  server: http.Server;
  baseUrl: string;
  close(): Promise<void>;
}> {
  const config = loadEdgeProxyRuntimeConfig(env);
  const upstreamPort = Number.parseInt(
    config.upstreamUrl.port || (config.upstreamUrl.protocol === 'https:' ? '443' : '80'),
    10
  );
  const upstreamHost = config.upstreamUrl.hostname;

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const reqPath = rawUrl.split('?')[0] ?? '/';

    if (req.method === 'GET' && reqPath === '/_edge-signer/health') {
      writeJsonResponse(res, 200, { status: 'ok', service: 'edge-signer' });
      return;
    }

    if (isBlockedLegacyPath(rawUrl)) {
      writeJsonResponse(res, 404, {
        success: false,
        code: 'NOT_FOUND',
        message: 'Endpoint not available.',
      });
      return;
    }

    const signed = signVerifiedClientIpHeaders({
      rawClientIp: resolveRawClientIp(req, config),
      hmacSecret: config.edgeProxyHmacSecret,
    });
    if (!signed.ok) {
      writeJsonResponse(res, 503, {
        success: false,
        code: signed.code,
        message: 'Hệ thống tạm thời không thể xác minh nguồn truy cập.',
      });
      return;
    }

    const proxyReq = http.request(
      {
        hostname: upstreamHost,
        port: upstreamPort,
        path: rawUrl,
        method: req.method,
        headers: buildUpstreamHeaders(req, signed.headers),
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        writeJsonResponse(res, 502, {
          success: false,
          code: 'UPSTREAM_UNAVAILABLE',
          message: 'Không thể kết nối tới ứng dụng khách.',
        });
      } else {
        res.destroy();
      }
    });

    req.pipe(proxyReq);
  });

  // Forward Next.js dev HMR WebSocket upgrades transparently
  server.on('upgrade', (req, socket, head) => {
    const upstreamSocket = net.connect(upstreamPort, upstreamHost, () => {
      const headerLines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]!;
        const val = req.rawHeaders[i + 1] ?? '';
        if (SPOOFABLE_IP_HEADERS.has(name.toLowerCase()) && name.toLowerCase() !== 'connection' && name.toLowerCase() !== 'upgrade') {
          continue;
        }
        headerLines.push(`${name}: ${val}`);
      }
      upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstreamSocket.write(head);
      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
    });

    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.bindHost, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const displayHost = config.bindHost === '0.0.0.0' ? '127.0.0.1' : config.bindHost;
  return {
    server,
    baseUrl: `http://${displayHost}:${addr.port}`,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    },
  };
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const started = await startEdgeProxyServer(process.env);
  console.info(JSON.stringify({ component: 'edge-signer-proxy', step: 'startup', baseUrl: started.baseUrl }));
}
