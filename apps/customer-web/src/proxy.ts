import { NextResponse, type NextRequest } from 'next/server';

const BLOCKED_LEGACY_AUTH_PATHS = [
  '/reset-password',
  '/auth/forgot-password/reset',
  '/api/auth/reset-password',
  '/api/auth/forget-password',
  '/api/auth/request-password-reset',
  '/api/auth/sign-up',
];

function isBlockedLegacyResetOrSignupPath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return BLOCKED_LEGACY_AUTH_PATHS.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

export function proxy(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;

  if (isBlockedLegacyResetOrSignupPath(pathname)) {
    return new NextResponse(null, {
      status: 404,
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }

  const response = NextResponse.next();
  if (
    pathname.startsWith('/auth/forgot-password') ||
    pathname.startsWith('/api/auth/forgot-password')
  ) {
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    response.headers.set('Pragma', 'no-cache');
  }
  return response;
}

export const config = {
  matcher: ['/reset-password/:path*', '/auth/forgot-password/:path*', '/api/auth/:path*'],
};
