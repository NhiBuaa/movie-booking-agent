import path from 'node:path';
import type { NextConfig } from 'next';

const isStandaloneBuild = process.env.NEXT_OUTPUT_STANDALONE === 'true';

const SECURITY_NO_STORE_HEADERS = [
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cache-Control', value: 'no-store, no-cache, must-revalidate' },
  { key: 'Pragma', value: 'no-cache' },
];

const nextConfig: NextConfig = {
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  images: {
    formats: ['image/avif', 'image/webp'],
  },
  ...(isStandaloneBuild
    ? {
        output: 'standalone' as const,
        outputFileTracingRoot: path.join(import.meta.dirname, '../../'),
      }
    : {}),
  async headers() {
    return [
      {
        source: '/auth/forgot-password/:path*',
        headers: SECURITY_NO_STORE_HEADERS,
      },
      {
        source: '/api/auth/forgot-password/:path*',
        headers: SECURITY_NO_STORE_HEADERS,
      },
    ];
  },
};

export default nextConfig;
