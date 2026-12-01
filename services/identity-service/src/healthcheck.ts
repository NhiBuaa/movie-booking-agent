import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { get } from 'node:https';
import { checkServerIdentity } from 'node:tls';

const caFile = process.env.IDENTITY_INTERNAL_CA_FILE;
if (!caFile) process.exit(1);

// The Docker health probe uses the same hostname, chain and verification as internal consumers.
const port = process.env.IDENTITY_PORT ?? '4010';
get(`https://identity.internal:${port}/health`, {
  ca: readFileSync(caFile),
  rejectUnauthorized: true,
  checkServerIdentity(hostname, peer) {
    const mismatch = checkServerIdentity(hostname, peer);
    if (mismatch) return mismatch;
    if (!new X509Certificate(peer.raw).checkHost(hostname, { subject: 'never' })) {
      return new Error('Identity certificate has no matching subject alternative name.');
    }
    return undefined;
  },
  signal: AbortSignal.timeout(2_500),
}, (response) => {
  response.resume();
  process.exitCode = response.statusCode === 200 ? 0 : 1;
}).on('error', () => {
  process.exitCode = 1;
});
