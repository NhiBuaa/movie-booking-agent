#!/usr/bin/env node
/**
 * Pure Node.js local mTLS PKI CLI wrapper for production-like Docker/evaluation verification.
 * Usage:
 *   node scripts/tls/generate-local-mtls-certs.mjs [outputDir]
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  generateMtlsBundleInMemory,
  writeMtlsBundleToDirectory,
} from '../../packages/contracts/src/server/local-mtls-pki.ts';

export { generateMtlsBundleInMemory, writeMtlsBundleToDirectory };

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const targetDir = path.resolve(process.cwd(), process.argv[2] ?? 'infra/certs/prod');
  writeMtlsBundleToDirectory(targetDir);
  console.info(
    JSON.stringify({
      component: 'mtls-cert-generator',
      outputDir: targetDir,
      principals: ['identity-service', 'web-bff', 'notification-service', 'cinema-core'],
      warning: 'Local evaluation certificates only; use external PKI/secret management in public production.',
    })
  );
}
