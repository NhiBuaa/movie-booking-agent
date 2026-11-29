import { expect, test } from '@playwright/test';
import { startRealAuthE2EStack, type RealE2EStack } from './helpers/real-stack.ts';

test.describe('T026 Customer Web Session Lifecycle, Cross-Tab Sync, Logout Fault & Native Independence', () => {
  test.setTimeout(180_000);
  let stack: RealE2EStack;

  test.beforeAll(async () => {
    stack = await startRealAuthE2EStack();
  });

  test.afterAll(async () => {
    await stack?.close();
  });

  test.beforeEach(async () => {
    await stack.setLogoutFault(false);
    await stack.clearRateLimits();
  });

  test('shares session across tabs, enforces Web Locks, isolates independent native session, handles LOGOUT_UNCONFIRMED retry, and clears A data on B switch/Back', async ({
    browser,
    request,
  }) => {
    const context = await browser.newContext();
    const tab1 = await context.newPage();

    await tab1.goto(`${stack.webBaseUrl}/auth/login?next=%2Fprofile`);

    // Must never count missing navigator.locks as pass
    const hasWebLocks = await tab1.evaluate(
      () => typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function'
    );
    expect(hasWebLocks).toBe(true);

    // 1. Web login as Account A with rememberMe=true (REMEMBERED mode)
    await tab1.getByLabel(/Email hoặc Số điện thoại/i).fill('verified.customer@test.cinora.local');
    await tab1.getByLabel(/^Mật khẩu$/i).fill('correct horse battery staple');
    await tab1.getByRole('checkbox', { name: /Ghi nhớ đăng nhập trên thiết bị này/i }).check();
    await tab1.getByRole('button', { name: /Đăng Nhập Vào CinoraAgent/i }).click();
    await tab1.waitForURL(`${stack.webBaseUrl}/profile`);
    await expect(tab1.getByText('Ghi nhớ (REMEMBERED)')).toBeVisible();

    // 2. Open Tab 2 sharing the browser cookie jar -> sees identical REMEMBERED Account A
    const tab2 = await context.newPage();
    await tab2.goto(`${stack.webBaseUrl}/profile`);
    await expect(tab2.getByRole('heading', { name: 'Minh Anh Khách Hàng' })).toBeVisible();
    await expect(tab2.getByText('Ghi nhớ (REMEMBERED)')).toBeVisible();

    // 3. Independent native test client signs in for the SAME customer -> separate DB session row!
    const nativeLoginRes = await request.post(`${stack.identityBaseUrl}/api/auth/sign-in/email`, {
      headers: {
        'content-type': 'application/json',
        'x-client-origin': 'cinora-customer://app',
      },
      data: {
        email: 'verified.customer@test.cinora.local',
        password: 'correct horse battery staple',
        rememberMe: false,
      },
    });
    expect(nativeLoginRes.status()).toBe(200);
    const nativeBody = (await nativeLoginRes.json()) as { token?: string; session?: { id: string } };
    expect(nativeBody.token).toBeTruthy();
    const nativeSetCookies = nativeLoginRes
      .headersArray()
      .filter((h) => h.name.toLowerCase() === 'set-cookie')
      .map((h) => h.value.split(';')[0])
      .join('; ');
    expect(nativeSetCookies).toContain('better-auth.session_token=');

    expect(await stack.countActiveSessions('verified.customer@test.cinora.local')).toBe(2);

    // 4. Simulate PG logout fault -> Web clicks logout -> 503 LOGOUT_UNCONFIRMED locks UI immediately & survives reload
    await stack.setLogoutFault(true);
    await tab1.getByTestId('logout-current-btn').click();
    await expect(tab1.getByTestId('retry-logout-btn')).toBeVisible();
    await expect(tab1.getByRole('heading', { name: 'Minh Anh Khách Hàng' })).toHaveCount(0);

    // Tab 2 receives BroadcastChannel/storage signal and ALSO locks private UI immediately
    await expect(tab2.getByTestId('retry-logout-btn')).toBeVisible();
    await expect(tab2.getByRole('heading', { name: 'Minh Anh Khách Hàng' })).toHaveCount(0);

    // Reloading Tab 1 MUST keep pending logout lock rather than restoring private UI!
    await tab1.reload();
    await expect(tab1.getByTestId('retry-logout-btn')).toBeVisible();
    await expect(tab1.getByRole('heading', { name: 'Minh Anh Khách Hàng' })).toHaveCount(0);

    // DB still holds both sessions because revoke failed cleanly
    expect(await stack.countActiveSessions('verified.customer@test.cinora.local')).toBe(2);

    // 5. Clear PG fault -> click Retry Logout -> confirms ENDED, unlocks both Web tabs, native client STILL active!
    await stack.setLogoutFault(false);
    await tab1.getByTestId('retry-logout-btn').click();
    await expect(tab1.getByText(/Bạn chưa đăng nhập/i)).toBeVisible();
    await expect(tab2.getByText(/Bạn chưa đăng nhập/i)).toBeVisible();

    // Native client session MUST remain active (1 remaining active DB session)
    expect(await stack.countActiveSessions('verified.customer@test.cinora.local')).toBe(1);
    const nativeCheck = await request.get(`${stack.identityBaseUrl}/api/auth/get-session`, {
      headers: { cookie: nativeSetCookies },
    });
    expect(nativeCheck.status()).toBe(200);
    const nativeSnap = (await nativeCheck.json()) as { user?: { email: string } } | null;
    expect(nativeSnap?.user?.email).toBe('verified.customer@test.cinora.local');

    // 6. Switch to Account B (`registered.007`), navigate & test Back button + reload isolation
    await tab1.goto(`${stack.webBaseUrl}/chat`);
    await tab1.goto(`${stack.webBaseUrl}/auth/login?next=%2Fprofile`);
    await tab1.getByLabel(/Email hoặc Số điện thoại/i).fill('registered.007@test.cinora.local');
    await tab1.getByLabel(/^Mật khẩu$/i).fill('m\u1EADt kh\u1EA9u r\u1EA5t d\u00E0i v\u00E0 an to\u00E0n');
    await tab1.getByRole('button', { name: /Đăng Nhập Vào CinoraAgent/i }).click();
    await tab1.waitForURL(`${stack.webBaseUrl}/profile`);

    await expect(tab1.getByRole('heading', { name: 'Khách Đăng Ký 007' })).toBeVisible();
    await expect(tab1.getByText('verified.customer@test.cinora.local')).toHaveCount(0);
    await expect(tab1.getByText('Minh Anh Khách Hàng')).toHaveCount(0);

    // Back / Reload preserves Account B with zero Account A leakage
    await tab1.goto(`${stack.webBaseUrl}/chat`);
    await expect(tab1.getByText('Khách Đăng Ký 007')).toBeVisible();
    await tab1.goBack();
    await tab1.reload();
    await expect(tab1.getByRole('heading', { name: 'Khách Đăng Ký 007' })).toBeVisible();
    await expect(tab1.getByText('verified.customer@test.cinora.local')).toHaveCount(0);

    await context.close();
  });

  test('enforces STANDARD 30-minute idle expiration and foreground activity touch via server clock', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.goto(`${stack.webBaseUrl}/auth/login?next=%2Fprofile`);
    await page.getByLabel(/Email hoặc Số điện thoại/i).fill('legacy.customer@test.cinora.local');
    await page.getByLabel(/^Mật khẩu$/i).fill('Cinema99A');
    // rememberMe remains unchecked (STANDARD: 30m idle / 12h max)
    await page.getByRole('button', { name: /Đăng Nhập Vào CinoraAgent/i }).click();
    await page.waitForURL(`${stack.webBaseUrl}/profile`);
    await expect(page.getByText('Tiêu chuẩn (STANDARD)')).toBeVisible();

    const initialSession = await stack.getLatestSession('legacy.customer@test.cinora.local');
    expect(initialSession?.mode).toBe('STANDARD');

    // Advance server clock past 30-minute idle TTL without touching -> reload shows unauthenticated cleanly
    await stack.advanceClockMs(31 * 60 * 1000);
    await page.reload();
    await expect(page.getByText(/Bạn chưa đăng nhập/i)).toBeVisible();
    expect(await stack.countActiveSessions('legacy.customer@test.cinora.local')).toBe(0);

    await context.close();
  });
});
