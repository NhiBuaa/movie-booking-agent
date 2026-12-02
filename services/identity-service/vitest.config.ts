import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@platform\/contracts\/server\/mtls-transport$/,
        replacement: fileURLToPath(
          new URL('../../packages/contracts/src/server/mtls-transport.ts', import.meta.url)
        ),
      },
      {
        find: /^@platform\/contracts\/server\/local-mtls-pki$/,
        replacement: fileURLToPath(
          new URL('../../packages/contracts/src/server/local-mtls-pki.ts', import.meta.url)
        ),
      },
      {
        find: /^@platform\/contracts$/,
        replacement: fileURLToPath(new URL('../../packages/contracts/src/index.ts', import.meta.url)),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
