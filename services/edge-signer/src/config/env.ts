import net from 'node:net';
import { normalizeCanonicalIpLiteral } from '@platform/contracts';
import { z } from 'zod';

const EdgeSignerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  EDGE_PROXY_HMAC_SECRET: z.string().min(32),
  EDGE_SIGNER_INTERNAL_KEY: z.string().min(24).optional(),
  EDGE_SIGNER_TRUST_CADDY_HEADER: z.enum(['true', 'false', '1', '0']).optional(),
  EDGE_SIGNER_ALLOWED_PEER_CIDRS: z.string().optional(),
  TRUSTED_PROXY_PEERS: z.string().optional(),
});

export interface EdgeSignerConfig {
  nodeEnv: 'development' | 'test' | 'production';
  edgeProxyHmacSecret: string;
  internalKey?: string;
  trustCaddyHeader: boolean;
  allowedPeerCidrs: string[];
  allowedPeerBlockList: net.BlockList;
}

function parseAllowedPeerCidrs(rawEntries: string[]): net.BlockList {
  const blockList = new net.BlockList();
  for (const entry of rawEntries) {
    const trimmed = entry.trim();
    if (!trimmed) continue;

    const slashIndex = trimmed.indexOf('/');
    if (slashIndex === -1) {
      const canonical = normalizeCanonicalIpLiteral(trimmed);
      if (!canonical) {
        throw new Error(`Invalid EDGE_SIGNER_ALLOWED_PEER_CIDRS IP literal: "${trimmed}"`);
      }
      blockList.addAddress(canonical, canonical.includes(':') ? 'ipv6' : 'ipv4');
      continue;
    }

    const rawNet = trimmed.slice(0, slashIndex).trim();
    const rawPrefix = trimmed.slice(slashIndex + 1).trim();
    if (!/^\d{1,3}$/.test(rawPrefix)) {
      throw new Error(`Invalid EDGE_SIGNER_ALLOWED_PEER_CIDRS prefix: "${trimmed}"`);
    }
    const canonicalNet = normalizeCanonicalIpLiteral(rawNet);
    if (!canonicalNet) {
      throw new Error(`Invalid EDGE_SIGNER_ALLOWED_PEER_CIDRS network address: "${trimmed}"`);
    }
    const family = canonicalNet.includes(':') ? 'ipv6' : 'ipv4';
    const maxPrefix = family === 'ipv4' ? 32 : 128;
    const prefix = Number.parseInt(rawPrefix, 10);
    // Reject /0 wildcards so trusted peer authorization can never silently open to all IPs.
    if (!Number.isInteger(prefix) || prefix < 1 || prefix > maxPrefix) {
      throw new Error(`Invalid EDGE_SIGNER_ALLOWED_PEER_CIDRS CIDR prefix length: "${trimmed}"`);
    }
    blockList.addSubnet(canonicalNet, prefix, family);
  }
  return blockList;
}

export function isEdgeSignerPeerAllowed(
  rawPeerIp: string | undefined,
  blockList: net.BlockList
): boolean {
  if (!rawPeerIp) return false;
  const canonical = normalizeCanonicalIpLiteral(rawPeerIp.trim());
  if (!canonical) return false;
  return blockList.check(canonical, canonical.includes(':') ? 'ipv6' : 'ipv4');
}

export function loadEdgeSignerConfig(
  env: Record<string, string | undefined> = process.env
): EdgeSignerConfig {
  const parsed = EdgeSignerEnvSchema.parse(env);

  const rawTrustFlag = parsed.EDGE_SIGNER_TRUST_CADDY_HEADER;
  if (parsed.NODE_ENV === 'production' && (rawTrustFlag === 'false' || rawTrustFlag === '0')) {
    throw new Error('EDGE_SIGNER_TRUST_CADDY_HEADER cannot be disabled in production.');
  }
  const trustCaddyHeader =
    rawTrustFlag !== undefined
      ? rawTrustFlag === 'true' || rawTrustFlag === '1'
      : parsed.NODE_ENV === 'production';

  const rawPeerList =
    parsed.EDGE_SIGNER_ALLOWED_PEER_CIDRS ??
    parsed.TRUSTED_PROXY_PEERS ??
    (parsed.NODE_ENV === 'production' ? '' : '127.0.0.1/32,::1/128');

  const allowedPeerCidrs = rawPeerList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (trustCaddyHeader && allowedPeerCidrs.length === 0) {
    throw new Error('EDGE_SIGNER_ALLOWED_PEER_CIDRS must declare at least one trusted CIDR in trusted Caddy mode.');
  }

  const allowedPeerBlockList = parseAllowedPeerCidrs(allowedPeerCidrs);

  return {
    nodeEnv: parsed.NODE_ENV,
    edgeProxyHmacSecret: parsed.EDGE_PROXY_HMAC_SECRET,
    internalKey: parsed.EDGE_SIGNER_INTERNAL_KEY,
    trustCaddyHeader,
    allowedPeerCidrs,
    allowedPeerBlockList,
  };
}
