import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import {
  EDGE_PROXY_CADDY_VERIFIED_IP_HEADER,
  EDGE_PROXY_SIGNATURE_HEADER,
  EDGE_PROXY_TIMESTAMP_HEADER,
  EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER,
  normalizeCanonicalIpLiteral,
} from '@platform/contracts';
import { signVerifiedClientIpHeaders } from './client-ip-signer.ts';
import {
  isEdgeSignerPeerAllowed,
  loadEdgeSignerConfig,
  type EdgeSignerConfig,
} from './config/env.ts';

const BLOCKED_LEGACY_PATHS = [
  '/reset-password',
  '/auth/forgot-password/reset',
  '/api/auth/reset-password',
  '/api/auth/forget-password',
  '/api/auth/request-password-reset',
  '/api/auth/sign-up',
];

const SPOOFABLE_IP_HEADERS = new Set([
  EDGE_PROXY_CADDY_VERIFIED_IP_HEADER.toLowerCase(),
  EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER.toLowerCase(),
  EDGE_PROXY_TIMESTAMP_HEADER.toLowerCase(),
  EDGE_PROXY_SIGNATURE_HEADER.toLowerCase(),
  'x-edge-client-ip-ts',
  'x-edge-client-ip-sig',
  'x-original-client-ip',
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'cf-connecting-ip',
  'true-client-ip',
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
  const defaultPort = base.nodeEnv === 'production' ? '3010' : '3000';
  const port = Number.parseInt(env.EDGE_SIGNER_PORT ?? defaultPort, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('EDGE_SIGNER_PORT must be an integer between 0 and 65535.');
  }
  const bindHost = env.EDGE_SIGNER_BIND_HOST?.trim() || '0.0.0.0';

  return {
    ...base,
    port,
    bindHost,
    upstreamUrl,
  };
}

function readRawHeaderValues(req: IncomingMessage, lowerHeaderName: string): string[] {
  const values: string[] = [];
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length >= 2) {
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      if (typeof name === 'string' && name.toLowerCase() === lowerHeaderName) {
        values.push(req.rawHeaders[i + 1] ?? '');
      }
    }
    return values;
  }

  const fallback = req.headers[lowerHeaderName];
  if (fallback === undefined) return [];
  return Array.isArray(fallback) ? fallback : [fallback];
}

function resolveVerifiedClientIpForProxy(
  req: IncomingMessage,
  config: EdgeProxyRuntimeConfig
):
  | { ok: true; clientIp: string }
  | {
      ok: false;
      code:
        | 'UNTRUSTED_EDGE_PROXY_PEER'
        | 'MISSING_OR_MULTIVALUE_CADDY_IP_HEADER'
        | 'INVALID_CADDY_CLIENT_IP';
    } {
  const socketIp = normalizeCanonicalIpLiteral(req.socket.remoteAddress ?? '');
  if (!socketIp) {
    return { ok: false, code: 'UNTRUSTED_EDGE_PROXY_PEER' };
  }

  if (!config.trustCaddyHeader) {
    // Explicit non-production direct dev mode binds identity strictly to the raw TCP peer IP.
    return { ok: true, clientIp: socketIp };
  }

  if (!isEdgeSignerPeerAllowed(socketIp, config.allowedPeerBlockList)) {
    return { ok: false, code: 'UNTRUSTED_EDGE_PROXY_PEER' };
  }

  const caddyHeaderName = EDGE_PROXY_CADDY_VERIFIED_IP_HEADER.toLowerCase();
  const headerValues = readRawHeaderValues(req, caddyHeaderName);
  if (headerValues.length !== 1) {
    return { ok: false, code: 'MISSING_OR_MULTIVALUE_CADDY_IP_HEADER' };
  }

  const rawHeaderVal = headerValues[0]!;
  if (rawHeaderVal.includes(',') || rawHeaderVal !== rawHeaderVal.trim() || rawHeaderVal.length === 0) {
    return {
      ok: false,
      code: rawHeaderVal.includes(',') ? 'MISSING_OR_MULTIVALUE_CADDY_IP_HEADER' : 'INVALID_CADDY_CLIENT_IP',
    };
  }

  const canonicalClientIp = normalizeCanonicalIpLiteral(rawHeaderVal);
  if (!canonicalClientIp) {
    return { ok: false, code: 'INVALID_CADDY_CLIENT_IP' };
  }

  return { ok: true, clientIp: canonicalClientIp };
}

function extractOriginFormPathname(rawUrl: string): string | null {
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || /[\r\n\0\\]/.test(rawUrl)) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl, 'http://edge-signer.internal');
    if (parsed.origin !== 'http://edge-signer.internal') {
      return null;
    }
    return parsed.pathname;
  } catch {
    return null;
  }
}

function buildUpstreamHeaders(
  req: IncomingMessage,
  signedHeaders: {
    'x-verified-client-ip': string;
    'x-edge-proxy-timestamp': string;
    'x-edge-proxy-signature': string;
  }
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (value === undefined || SPOOFABLE_IP_HEADERS.has(lower)) continue;
    headers[key] = value;
  }
  headers['x-verified-client-ip'] = signedHeaders['x-verified-client-ip'];
  headers['x-edge-proxy-timestamp'] = signedHeaders['x-edge-proxy-timestamp'];
  headers['x-edge-proxy-signature'] = signedHeaders['x-edge-proxy-signature'];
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
    const reqPath = extractOriginFormPathname(rawUrl);

    if (req.method === 'GET' && reqPath === '/_edge-signer/health') {
      writeJsonResponse(res, 200, { status: 'ok', service: 'edge-signer' });
      return;
    }

    if (reqPath !== null && isBlockedLegacyPath(reqPath)) {
      writeJsonResponse(res, 404, {
        success: false,
        code: 'NOT_FOUND',
        message: 'Endpoint not available.',
      });
      return;
    }

    const clientResolution = resolveVerifiedClientIpForProxy(req, config);
    if (!clientResolution.ok) {
      writeJsonResponse(res, 503, {
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Hệ thống tạm thời không thể xác minh nguồn truy cập.',
      });
      return;
    }

    const method = (req.method ?? '').trim().toUpperCase();
    const signed =
      reqPath === null
        ? ({ ok: false, status: 503, code: 'INVALID_REQUEST_TARGET_FOR_EDGE_SIGNER' } as const)
        : signVerifiedClientIpHeaders({
            rawClientIp: clientResolution.clientIp,
            method,
            pathname: reqPath,
            hmacSecret: config.edgeProxyHmacSecret,
          });
    if (!signed.ok) {
      writeJsonResponse(res, 503, {
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Hệ thống tạm thời không thể xác minh nguồn truy cập.',
      });
      return;
    }

    const proxyReq = http.request(
      {
        hostname: upstreamHost,
        port: upstreamPort,
        path: rawUrl,
        method,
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
    if (
      config.trustCaddyHeader &&
      !isEdgeSignerPeerAllowed(req.socket.remoteAddress, config.allowedPeerBlockList)
    ) {
      socket.destroy();
      return;
    }

    const upstreamSocket = net.connect(upstreamPort, upstreamHost, () => {
      const headerLines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]!;
        const val = req.rawHeaders[i + 1] ?? '';
        const lower = name.toLowerCase();
        if (SPOOFABLE_IP_HEADERS.has(lower) && lower !== 'connection' && lower !== 'upgrade') {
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
