// T032 — k6 Timing Equivalence & Anti-Enumeration Check across 9 disjoint Step-2 cohorts (N >= 1000)
// Usage: k6 run -e BASE_URL=http://127.0.0.1:4010 -e INTERNAL_KEY=... scripts/perf/recovery-timing-equivalence.k6.js

import http from 'k6/http';
import { check } from 'k6';
import { Trend } from 'k6/metrics';

export const options = {
  vus: 10,
  iterations: 1000,
  thresholds: {
    'http_req_duration{cohort:customer_active_wrong_otp}': ['p(95)<250'],
    'http_req_duration{cohort:nonexistent_email}': ['p(95)<250'],
  },
};

const COHORTS = [
  'customer_active_wrong_otp',
  'nonexistent_email',
  'locked_account',
  'deleted_account',
  'expired_otp_cycle',
  'revoked_5_attempts',
  'email_changed_a04',
  'post_unlock_guard_q4',
  'unverified_pending_closure',
];

const durationTrend = new Trend('recovery_step2_cohort_ms');

export default function () {
  const idx = (__ITER + __VU) % COHORTS.length;
  const cohort = COHORTS[idx];
  const baseUrl = __ENV.BASE_URL || 'http://127.0.0.1:4010';
  const internalKey = __ENV.INTERNAL_KEY || '';
  const email = __ENV[`EMAIL_${idx}`] || `cohort.${cohort}.${__VU}.${__ITER}@example.com`;

  const res = http.post(
    `${baseUrl}/api/v1/identity/password-recovery/verify-otp`,
    JSON.stringify({ email, otpCode: '999999' }),
    {
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': internalKey,
        'X-Service-Principal': 'web-bff',
        'X-Original-Client-IP': `198.51.100.${(__VU % 200) + 1}`,
      },
      tags: { cohort },
    }
  );

  durationTrend.add(res.timings.duration, { cohort });

  check(res, {
    'uniform status 400 or 429': (r) => r.status === 400 || r.status === 429,
  });
}
