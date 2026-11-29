export type HeaderTab = 'discovery' | 'agent' | 'cinemas' | 'tickets' | 'none';
export type FooterVariant = 'minimal' | 'full';
export type FooterDisplayState = FooterVariant | 'none';

const footerByRoute = new Map<string, FooterDisplayState>([
  ['/auth/forgot-password', 'full'],
  ['/chat', 'none'],
  ['/booking', 'minimal'],
  ['/checkout', 'minimal'],
  ['/showtimes', 'minimal'],
  ['/tickets', 'minimal'],
  ['/auth', 'minimal'],
]);

export function resolveHeaderActiveTab(
  pathname: string | null | undefined,
  fallbackTab: HeaderTab = 'discovery'
): HeaderTab {
  if (!pathname) return fallbackTab;
  if (pathname.startsWith('/chat')) return 'agent';
  if (pathname.startsWith('/cinemas')) return 'cinemas';
  if (pathname.startsWith('/my-tickets') || pathname.startsWith('/tickets')) return 'tickets';
  if (
    pathname.startsWith('/profile') ||
    pathname.startsWith('/notifications') ||
    pathname.startsWith('/auth')
  ) {
    return 'none';
  }
  return 'discovery';
}

export function resolveFooterDisplayState(pathname: string | null | undefined): FooterDisplayState {
  const route = pathname?.replace(/\/+$/, '') || '/';
  const section = route.split('/', 2).join('/');
  // A page-specific choice takes precedence over the section default.
  return footerByRoute.get(route) ?? footerByRoute.get(section) ?? 'full';
}
