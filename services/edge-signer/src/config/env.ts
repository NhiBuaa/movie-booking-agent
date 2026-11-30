import { z } from 'zod';

const EdgeSignerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  EDGE_PROXY_HMAC_SECRET: z.string().min(32),
  EDGE_SIGNER_INTERNAL_KEY: z.string().min(24).optional(),
  TRUSTED_PROXY_PEERS: z.string().default('127.0.0.1,::1'),
});

export interface EdgeSignerConfig {
  nodeEnv: 'development' | 'test' | 'production';
  edgeProxyHmacSecret: string;
  internalKey?: string;
  trustedProxyPeers: string[];
}

export function loadEdgeSignerConfig(
  env: Record<string, string | undefined> = process.env
): EdgeSignerConfig {
  const parsed = EdgeSignerEnvSchema.parse(env);
  return {
    nodeEnv: parsed.NODE_ENV,
    edgeProxyHmacSecret: parsed.EDGE_PROXY_HMAC_SECRET,
    internalKey: parsed.EDGE_SIGNER_INTERNAL_KEY,
    trustedProxyPeers: parsed.TRUSTED_PROXY_PEERS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
