import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: '@',
        replacement: fileURLToPath(new URL('./src', import.meta.url)),
      },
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
    environment: 'jsdom',
    setupFiles: ['./tests/vitest.setup.ts'],
    include: [
      'tests/**/*.test.tsx',
      'tests/auth-*.test.ts',
      'tests/booking-core-bff.test.ts',
      'tests/session-cache-fence.test.ts',
      'tests/edge-ingress-ip-trust.test.ts',
      'tests/recovery-bff-security.test.ts',
      'tests/recovery-secret-sanitization.test.ts',
      'tests/verification-bff.test.ts',
    ],
    exclude: ['tests/auth-flow.test.ts', 'e2e/**'],
  },
});
