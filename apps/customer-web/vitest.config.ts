import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@platform/contracts': fileURLToPath(new URL('../../packages/contracts/src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/vitest.setup.ts'],
    include: [
      'tests/**/*.test.tsx',
      'tests/auth-*.test.ts',
      'tests/session-cache-fence.test.ts',
      'tests/edge-ingress-ip-trust.test.ts',
      'tests/recovery-bff-security.test.ts',
      'tests/recovery-secret-sanitization.test.ts',
    ],
    exclude: ['tests/auth-flow.test.ts', 'e2e/**'],
  },
});
