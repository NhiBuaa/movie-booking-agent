import path from 'node:path';
import type { NextConfig } from 'next';

const isStandaloneBuild = process.env.NEXT_OUTPUT_STANDALONE === 'true';

const nextConfig: NextConfig = {
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  images: {
    formats: ['image/avif', 'image/webp'],
  },
  ...(isStandaloneBuild
    ? {
        output: 'standalone',
        outputFileTracingRoot: path.join(import.meta.dirname, '../../'),
      }
    : {}),
};

export default nextConfig;
