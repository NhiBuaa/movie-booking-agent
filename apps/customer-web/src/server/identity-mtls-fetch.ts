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
  return resolveIdentityMtlsFetch({
    ...options,
    servicePrefix: 'IDENTITY_MTLS',
  });
}
