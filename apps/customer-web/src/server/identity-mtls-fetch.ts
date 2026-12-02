import {
  resolveIdentityMtlsFetch,
  loadTlsBundleFromEnv,
  type TlsCertificateBundle,
} from '@platform/contracts/server/mtls-transport';

export type IdentityClientTlsCredentials = TlsCertificateBundle;

export interface ResolveIdentityFetchOptions {
  identityBaseUrl: string;
  fetchImpl?: typeof fetch;
  tls?: IdentityClientTlsCredentials;
  env?: Record<string, string | undefined>;
}

export function loadIdentityClientTlsCredentials(
  env: Record<string, string | undefined> = process.env
): IdentityClientTlsCredentials | undefined {
  return loadTlsBundleFromEnv(env, ['IDENTITY_MTLS', 'WEB_BFF_MTLS']);
}

export function resolveIdentityTransportFetch(options: ResolveIdentityFetchOptions): typeof fetch {
  const env = options.env ?? process.env;
  const production = env.NODE_ENV === 'production';
  const required = env.IDENTITY_MTLS_REQUIRED?.trim();
  if (production && required !== undefined && required !== 'true' && required !== '1') {
    throw new Error('IDENTITY_MTLS_REQUIRED cannot be disabled in Customer Web production.');
  }
  return resolveIdentityMtlsFetch({
    ...options,
    env: production ? { ...env, IDENTITY_MTLS_REQUIRED: 'true' } : env,
    servicePrefix: 'IDENTITY_MTLS',
    verifyServerSan: true,
    maxResponseBytes: 64 * 1024,
  });
}
