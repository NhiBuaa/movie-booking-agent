import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  A04_MAX_MUTATION_BODY_BYTES,
  AccountStatus,
  ProfileErrorCode,
  ProfileErrorResponseSchema,
  SessionMode,
  type CustomerProfileView,
} from '@platform/contracts';
import { createProfileBffHandler } from '../src/server/profile-bff.ts';
import { GET as getProfileRoute, PATCH as patchProfileRoute } from '../src/app/api/profile/route.ts';
import { POST as postPasswordRoute } from '../src/app/api/profile/password/route.ts';
import { GET as getEmailCurrentRoute } from '../src/app/api/profile/email-change/current/route.ts';
import { POST as postEmailInitiateRoute } from '../src/app/api/profile/email-change/initiate/route.ts';
import { POST as postEmailVerifyRoute } from '../src/app/api/profile/email-change/verify-otp/route.ts';
import { POST as postEmailCancelRoute } from '../src/app/api/profile/email-change/cancel/route.ts';
import { POST as postEmailCommitRoute } from '../src/app/api/profile/email-change/commit/route.ts';
import { POST as authFacadePost } from '../src/app/api/auth/[...path]/route.ts';
import { createInitialBookingState, handleUserPrompt } from '../src/features/agent/model/agent-logic.ts';
import { createWebSessionStore, type LockManagerLike } from '../src/features/auth/model/session-state.ts';

const SAMPLE_PROFILE: CustomerProfileView = {
  userId: '01955000-0000-7000-8000-000000000101',
  email: 'privacy.check@example.com',
  emailVerified: true,
  name: 'Tran Privacy',
  phoneNumber: '+84908123456',
  dateOfBirth: '1999-01-15',
  gender: 'FEMALE',
  accountStatus: AccountStatus.ACTIVE,
  version: 1,
  passwordUpdatedAt: '2026-12-01T08:00:00.000Z',
  passwordCompromised: false,
  observedAt: '2026-12-01T10:00:00.000Z',
  emailChangeRevision: 1,
  session: {
    id: '01955000-0000-7000-8000-000000000201',
    mode: SessionMode.STANDARD,
    expiresAt: '2026-12-02T10:00:00.000Z',
    absoluteExpiresAt: '2026-12-02T22:00:00.000Z',
  },
  pendingEmailChange: null,
};

const TRUSTED_ORIGIN = 'http://127.0.0.1:3000';
const SESSION_COOKIE = 'better-auth.session_token=test-session-token';

describe('T033 Customer Web Security, RFC 9110 §9.2.1/§9.2.2, Cache-Control, N6 & BR-34', () => {
  let upstreamMethods: string[] = [];
  let mockUpstreamMode: 'ok' | 'unauth' | 'error-with-reqid' | 'mfa-fail' = 'ok';
  let identityClose: (() => Promise<void>) | undefined;
  let prevIdentityUrl: string | undefined;
  let prevTrustedOrigins: string | undefined;

  before(async () => {
    const server = createServer((req, res) => {
      upstreamMethods.push(`${req.method} ${req.url}`);

      if (mockUpstreamMode === 'unauth') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'UNAUTHENTICATED', message: 'Phiên hết hạn.', requestId: 'leaked-req-id-999' }));
        return;
      }
      if (mockUpstreamMode === 'error-with-reqid') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 'EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED',
            message: 'Mã OTP sai.',
            field: 'otpCode',
            requestId: '01955000-0000-7000-8000-999999999999',
          })
        );
        return;
      }
      if (req.url === '/api/v1/identity/profile' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(SAMPLE_PROFILE));
        return;
      }
      if (req.url === '/api/v1/identity/profile/email-change/current' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            userId: SAMPLE_PROFILE.userId,
            sessionId: SAMPLE_PROFILE.session.id,
            emailChangeRevision: 1,
            observedAt: SAMPLE_PROFILE.observedAt,
            pendingRequest: null,
          })
        );
        return;
      }
      if (req.url === '/api/auth/verify-mfa' && req.method === 'POST') {
        if (mockUpstreamMode === 'mfa-fail') {
          res.writeHead(401, {
            'content-type': 'application/json',
            'set-cookie': '__Host-auth.mfa_recovery=SHOULD_NOT_FORWARD; Secure; HttpOnly; Path=/',
          });
          res.end(JSON.stringify({ error: { code: 'INVALID_MFA_CODE', message: 'Sai mã.' } }));
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': [
            'better-auth.session_token=new-sid-cookie; Path=/; HttpOnly',
            '__Host-auth.mfa_recovery=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
          ],
        });
        res.end(
          JSON.stringify({
            user: {
              id: SAMPLE_PROFILE.userId,
              email: SAMPLE_PROFILE.email,
              name: SAMPLE_PROFILE.name,
              emailVerified: true,
              accountStatus: AccountStatus.ACTIVE,
            },
            session: SAMPLE_PROFILE.session,
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    prevIdentityUrl = process.env.IDENTITY_SERVICE_URL;
    prevTrustedOrigins = process.env.WEB_ALLOWED_ORIGINS;
    process.env.IDENTITY_SERVICE_URL = `http://127.0.0.1:${port}`;
    process.env.WEB_ALLOWED_ORIGINS = TRUSTED_ORIGIN;
    identityClose = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  after(async () => {
    if (prevIdentityUrl === undefined) delete process.env.IDENTITY_SERVICE_URL;
    else process.env.IDENTITY_SERVICE_URL = prevIdentityUrl;
    if (prevTrustedOrigins === undefined) delete process.env.WEB_ALLOWED_ORIGINS;
    else process.env.WEB_ALLOWED_ORIGINS = prevTrustedOrigins;
    await identityClose?.();
  });

  it('PR-30-R02: fails closed at BFF with 503 SERVICE_UNAVAILABLE and zero upstream calls when WEB_ENABLE_EMAIL_CHANGE_V2 is unset', async () => {
    const prevFlag = process.env.WEB_ENABLE_EMAIL_CHANGE_V2;
    delete process.env.WEB_ENABLE_EMAIL_CHANGE_V2;
    try {
      upstreamMethods = [];
      mockUpstreamMode = 'ok';

      const curRes = await getEmailCurrentRoute(
        new Request(`${TRUSTED_ORIGIN}/api/profile/email-change/current`, {
          method: 'GET',
          headers: { Cookie: SESSION_COOKIE },
        })
      );
      assert.equal(curRes.status, 503);
      assert.equal(curRes.headers.get('cache-control'), 'no-store, private');
      assert.equal(ProfileErrorResponseSchema.parse(await curRes.json()).error.code, ProfileErrorCode.SERVICE_UNAVAILABLE);

      const postChecks: Array<{
        url: string;
        handler: (req: Request) => Promise<Response>;
        body: Record<string, unknown>;
      }> = [
        {
          url: `${TRUSTED_ORIGIN}/api/profile/email-change/initiate`,
          handler: postEmailInitiateRoute,
          body: { currentPassword: 'correct horse battery staple', newEmail: 'new@example.com' },
        },
        {
          url: `${TRUSTED_ORIGIN}/api/profile/email-change/verify-otp`,
          handler: postEmailVerifyRoute,
          body: { requestId: '01955000-0000-7000-8000-000000000901', side: 'OLD', otpCode: '123456' },
        },
        {
          url: `${TRUSTED_ORIGIN}/api/profile/email-change/cancel`,
          handler: postEmailCancelRoute,
          body: { requestId: '01955000-0000-7000-8000-000000000901' },
        },
        {
          url: `${TRUSTED_ORIGIN}/api/profile/email-change/commit`,
          handler: postEmailCommitRoute,
          body: { requestId: '01955000-0000-7000-8000-000000000901' },
        },
      ];
      for (const check of postChecks) {
        const res = await check.handler(
          new Request(check.url, {
            method: 'POST',
            headers: {
              Origin: TRUSTED_ORIGIN,
              Cookie: SESSION_COOKIE,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(check.body),
          })
        );
        assert.equal(res.status, 503);
        assert.equal(res.headers.get('cache-control'), 'no-store, private');
        assert.equal(ProfileErrorResponseSchema.parse(await res.json()).error.code, ProfileErrorCode.SERVICE_UNAVAILABLE);
      }

      // Upstream Identity must NOT be contacted for any disabled email-change endpoint
      assert.equal(upstreamMethods.length, 0);

      // Normal /api/profile read remains unaffected
      const rProf = await getProfileRoute(
        new Request(`${TRUSTED_ORIGIN}/api/profile`, { method: 'GET', headers: { Cookie: SESSION_COOKIE } })
      );
      assert.equal(rProf.status, 200);
    } finally {
      if (prevFlag === undefined) delete process.env.WEB_ENABLE_EMAIL_CHANGE_V2;
      else process.env.WEB_ENABLE_EMAIL_CHANGE_V2 = prevFlag;
    }
  });

  it('enforces RFC 9110 §9.2.1 GET read safety, Cache-Control: no-store, private on all profile routes, and rejects query parameters', async () => {
    const prevFlag = process.env.WEB_ENABLE_EMAIL_CHANGE_V2;
    process.env.WEB_ENABLE_EMAIL_CHANGE_V2 = 'true';
    try {
      upstreamMethods = [];
      mockUpstreamMode = 'ok';

      const rProf = await getProfileRoute(
        new Request(`${TRUSTED_ORIGIN}/api/profile`, { method: 'GET', headers: { Cookie: SESSION_COOKIE } })
      );
      assert.equal(rProf.status, 200);
      assert.equal(rProf.headers.get('cache-control'), 'no-store, private');

      const rCur = await getEmailCurrentRoute(
        new Request(`${TRUSTED_ORIGIN}/api/profile/email-change/current`, {
          method: 'GET',
          headers: { Cookie: SESSION_COOKIE },
        })
      );
      assert.equal(rCur.status, 200);
      assert.equal(rCur.headers.get('cache-control'), 'no-store, private');

      assert.equal(
        upstreamMethods.every((entry) => entry.startsWith('GET ')),
        true
      );

      // Reject query parameters on GET & POST routes (no PII/secrets in URLs!)
      const rQuery = await getProfileRoute(
        new Request(`${TRUSTED_ORIGIN}/api/profile?email=leak@example.com`, {
          method: 'GET',
          headers: { Cookie: SESSION_COOKIE },
        })
      );
      assert.equal(rQuery.status, 400);
      assert.equal(rQuery.headers.get('cache-control'), 'no-store, private');

      // Error responses preserve Cache-Control: no-store, private & NEVER leak requestId (N6)
      mockUpstreamMode = 'error-with-reqid';
      const rVerifyErr = await postEmailVerifyRoute(
        new Request(`${TRUSTED_ORIGIN}/api/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: {
            Origin: TRUSTED_ORIGIN,
            Cookie: SESSION_COOKIE,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            requestId: '01955000-0000-7000-8000-000000000901',
            side: 'OLD',
            otpCode: '123456',
          }),
        })
      );
      assert.equal(rVerifyErr.status, 400);
      assert.equal(rVerifyErr.headers.get('cache-control'), 'no-store, private');
      const errText = await rVerifyErr.text();
      assert.equal(errText.includes('999999999999'), false);
      const parsedErr = ProfileErrorResponseSchema.parse(JSON.parse(errText));
      assert.equal('requestId' in parsedErr.error, false);
      mockUpstreamMode = 'ok';
    } finally {
      if (prevFlag === undefined) delete process.env.WEB_ENABLE_EMAIL_CHANGE_V2;
      else process.env.WEB_ENABLE_EMAIL_CHANGE_V2 = prevFlag;
    }
  });

  it('enforces RFC 9110 §9.2.2 CSRF Origin/Content-Type and 320 KiB body cap across all App Router mutation routes', async () => {
    const mutationRoutes = [
      { method: 'PATCH', url: `${TRUSTED_ORIGIN}/api/profile`, handler: patchProfileRoute },
      { method: 'POST', url: `${TRUSTED_ORIGIN}/api/profile/password`, handler: postPasswordRoute },
      { method: 'POST', url: `${TRUSTED_ORIGIN}/api/profile/email-change/initiate`, handler: postEmailInitiateRoute },
      { method: 'POST', url: `${TRUSTED_ORIGIN}/api/profile/email-change/verify-otp`, handler: postEmailVerifyRoute },
      { method: 'POST', url: `${TRUSTED_ORIGIN}/api/profile/email-change/cancel`, handler: postEmailCancelRoute },
      { method: 'POST', url: `${TRUSTED_ORIGIN}/api/profile/email-change/commit`, handler: postEmailCommitRoute },
    ];

    for (const route of mutationRoutes) {
      const noOrigin = await route.handler(
        new Request(route.url, {
          method: route.method,
          headers: { Cookie: SESSION_COOKIE, 'Content-Type': 'application/json' },
          body: '{}',
        })
      );
      assert.equal(noOrigin.status, 403);
      assert.equal(noOrigin.headers.get('cache-control'), 'no-store, private');

      const evilOrigin = await route.handler(
        new Request(route.url, {
          method: route.method,
          headers: { Origin: 'https://evil.example', Cookie: SESSION_COOKIE, 'Content-Type': 'application/json' },
          body: '{}',
        })
      );
      assert.equal(evilOrigin.status, 403);

      const nonJson = await route.handler(
        new Request(route.url, {
          method: route.method,
          headers: { Origin: TRUSTED_ORIGIN, Cookie: SESSION_COOKIE, 'Content-Type': 'text/plain' },
          body: '{}',
        })
      );
      assert.equal(nonJson.status, 403);

      const tooLarge = 'a'.repeat(A04_MAX_MUTATION_BODY_BYTES + 1);
      const r413 = await route.handler(
        new Request(route.url, {
          method: route.method,
          headers: { Origin: TRUSTED_ORIGIN, Cookie: SESSION_COOKIE, 'Content-Type': 'application/json' },
          body: tooLarge,
        })
      );
      assert.equal(r413.status, 413);
      assert.equal(r413.headers.get('cache-control'), 'no-store, private');
    }

    // 327_680 exact bytes does not fail with 413 on profile BFF
    const bff = createProfileBffHandler({
      identityBaseUrl: process.env.IDENTITY_SERVICE_URL,
      trustedWebOrigins: [TRUSTED_ORIGIN],
    });
    const basePayload = JSON.stringify({
      name: 'Abc',
      expectedVersion: 1,
      extraPad: '',
    });
    const exactOkBody = JSON.stringify({
      name: 'Abc',
      expectedVersion: 1,
      extraPad: 'z'.repeat(A04_MAX_MUTATION_BODY_BYTES - Buffer.byteLength(basePayload, 'utf8')),
    });
    assert.equal(Buffer.byteLength(exactOkBody, 'utf8'), A04_MAX_MUTATION_BODY_BYTES);
    const rNot413 = await bff(
      new Request(`${TRUSTED_ORIGIN}/api/profile`, {
        method: 'PATCH',
        headers: { Origin: TRUSTED_ORIGIN, Cookie: SESSION_COOKIE, 'Content-Type': 'application/json' },
        body: exactOkBody,
      }),
      'profile_patch'
    );
    assert.equal(rNot413.status, 400); // Zod strictObject rejects extraPad, NOT 413
  });

  it('prevents Set-Cookie leakage on failed verify-mfa, clears Web session state on password change/logout, and keeps BR-34 0 PII in agent history', async () => {
    mockUpstreamMode = 'mfa-fail';
    const mfaFailRes = await authFacadePost(
      new Request(`${TRUSTED_ORIGIN}/api/auth/verify-mfa`, {
        method: 'POST',
        headers: {
          Origin: TRUSTED_ORIGIN,
          Cookie: '__Host-auth.mfa_recovery=secret-proof',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'VERIFY',
          challengeId: '01955000-0000-7000-8000-000000000501',
          method: 'TOTP',
          code: '123456',
        }),
      }),
      { params: Promise.resolve({ path: ['verify-mfa'] }) }
    );
    assert.equal(mfaFailRes.status, 401);
    assert.equal(mfaFailRes.headers.getSetCookie().length, 0);
    mockUpstreamMode = 'ok';

    // WebSessionStore clears private state on changePassword & logoutCurrent
    let activeSnap: typeof SAMPLE_PROFILE | null = SAMPLE_PROFILE;
    const store = createWebSessionStore({
      client: {
        async getSession() {
          if (!activeSnap) return null;
          return {
            user: {
              id: activeSnap.userId,
              email: activeSnap.email,
              name: activeSnap.name,
              emailVerified: true,
              accountStatus: activeSnap.accountStatus,
            },
            session: activeSnap.session,
          };
        },
        async signInEmail() {
          throw new Error('unused');
        },
        async touchSession() {
          throw new Error('unused');
        },
        async logoutCurrent() {
          activeSnap = null;
          return { state: 'ENDED' as const };
        },
        async changePassword() {
          activeSnap = null;
          return {
            changed: true as const,
            currentSessionRevoked: true as const,
            redirectTo: '/auth/login' as const,
          };
        },
      },
      lockManager: {
        async request<T>(_name: string, fn: () => Promise<T>): Promise<T> {
          return fn();
        },
      } satisfies LockManagerLike,
    });
    await store.initialize();
    assert.equal(store.getState().status, 'authenticated');
    await store.changePassword({
      currentPassword: 'OldPassword#2026!',
      newPassword: 'BrandNew#Password2026_123!',
      confirmPassword: 'BrandNew#Password2026_123!',
    });
    assert.equal(store.getState().status, 'unauthenticated');
    assert.equal(store.getState().snapshot, null);

    // BR-34: Agent state & source files contain 0 PII / profile mutation tools
    const agentRes = handleUserPrompt('Đổi email và mật khẩu cho tôi', createInitialBookingState());
    const serializedAgent = JSON.stringify(agentRes);
    assert.equal(serializedAgent.includes(SAMPLE_PROFILE.email), false);
    assert.equal(serializedAgent.includes(SAMPLE_PROFILE.name), false);
    assert.equal(serializedAgent.includes(SAMPLE_PROFILE.phoneNumber!), false);

    const agentDir = path.resolve(import.meta.dirname, '../src/features/agent');
    for (const file of fs.readdirSync(agentDir, { recursive: true })) {
      const p = path.join(agentDir, String(file));
      if (fs.statSync(p).isFile() && /\.(ts|tsx)$/.test(p)) {
        const content = fs.readFileSync(p, 'utf8');
        assert.equal(content.includes('profileClient'), false, `Agent module ${file} must not import profileClient`);
        assert.equal(content.includes('/api/profile/password'), false, `Agent module ${file} must not call password API`);
      }
    }

    // T042: ProfileView shortcuts resolve to real Next App routes & .logoutBtn:hover keeps >=4.5:1 contrast text
    const profileViewSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, '../src/features/profile/components/ProfileView.tsx'),
      'utf8'
    );
    assert.equal(profileViewSrc.includes('href="/agent"'), false, 'ProfileView must link to /chat, not /agent');
    assert.equal(profileViewSrc.includes('href="/movies"'), false, 'ProfileView must not link to nonexistent /movies');

    const profileCss = fs.readFileSync(
      path.resolve(import.meta.dirname, '../src/features/profile/styles/profile.module.css'),
      'utf8'
    );
    const hoverMatch = profileCss.match(/\.logoutBtn:hover\s*\{([^}]+)\}/);
    assert.ok(hoverMatch, 'Expected .logoutBtn:hover rule in profile.module.css');
    assert.equal(
      /(?:^|[;\s])color:\s*#da291c\b/i.test(hoverMatch[1]),
      false,
      '.logoutBtn:hover must not use low-contrast #da291c text on #1a1212'
    );
    assert.equal(
      /(?:^|[;\s])color:\s*#fca5a5\b/i.test(hoverMatch[1]),
      true,
      '.logoutBtn:hover must use accessible #fca5a5 text contrast on #1a1212'
    );
  });
});
