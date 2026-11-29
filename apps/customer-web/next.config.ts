import path from 'node:path';
import type { NextConfig } from 'next';

const isStandaloneBuild = process.env.NEXT_OUTPUT_STANDALONE === 'true';

const nextConfig: NextConfig = isStandaloneBuild
  ? {
      output: 'standalone',
      outputFileTracingRoot: path.join(import.meta.dirname, '../../'),
    }
  : {};

export default nextConfig;
