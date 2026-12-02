# Identity & Access Service (`services/identity-service`)

Service xác thực và quản lý phiên độc lập bằng Better Auth (`1.7.26`), Drizzle ORM (`0.45.4`), PostgreSQL, Redis (`ioredis`) và `@node-rs/argon2`.
Hiện đã triển khai phần **A-03 (Đăng nhập, duy trì phiên và đăng xuất phiên hiện tại)**, **A-01 / `007` (Đăng ký tài khoản khách hàng: `POST /api/v1/identity/register`, danh sách mật khẩu yếu SecLists, giới hạn tần suất Redis và bảng `outbox_events`)** và **Wave 1 `008-password-recovery` (`A-05`: khôi phục mật khẩu 3 bước Email OTP, Claim Check AES-256-GCM, blocklist fail-secure, thu hồi toàn bộ phiên + outbox thu hồi/logout)** cho Customer Web; các luồng xác minh email (`A-02`), đổi mật khẩu (`A-04`), nối thực tế sang 3 handler đặt vé Cinema Core (`R5`) và `loyalty_members` CDC, Mobile Gateway (`R11`), quản lý MFA/vai trò vận hành (`Organizer`) và phát hành JWT/JWKS đầy đủ vẫn chưa hoàn tất.

[Thiết kế microservices](../../docs/05-specs/004-service-decomposition/spec.md) sở hữu ranh giới tổng thể;
[đặc tả 006-customer-login](../../docs/05-specs/006-customer-login/spec.md),
[đặc tả 007-customer-registration](../../docs/05-specs/007-customer-registration/spec.md) và
[đặc tả 008-password-recovery](../../docs/05-specs/008-password-recovery/spec.md) mô tả hợp đồng của các phần đã chạy.

## Trách nhiệm và phạm vi đã triển khai

- Sở hữu database PostgreSQL logic riêng ([`src/db/schema.ts`](src/db/schema.ts), [`drizzle/`](drizzle/)) với migrations `0000`–`0002` (`users`, `user_role_assignments`, `accounts`, `verifications`, `sessions` kèm `users_phone_number_uidx` & `users_phone_number_canonical_uidx`), migration [`0003_abnormal_mister_fear.sql`](drizzle/0003_abnormal_mister_fear.sql) của `007` (`outbox_events`) cùng migration `0004`–`0006` của A-02 và [`0007_password_recovery_foundation.sql`](drizzle/0007_password_recovery_foundation.sql) của `008` (`email_version` + trigger `trg_users_bump_email_version`, mở rộng `outbox_events`, bộ bảng MFA `005`, cột OTP trên `verifications`, `password_recovery_intake_requests`, `password_recovery_verify_intakes`, `password_recovery_reset_grants`, `password_recovery_claim_check_payloads`, `identity_revocation_watermarks`, `identity_revocation_consumer_checkpoints`, `password_recovery_audit_outbox_events`); không chia sẻ ORM hoặc truy vấn chéo sang database service khác.
- Chuẩn hóa và xác minh mật khẩu theo [chuẩn mật khẩu v0.2.0](../../docs/04-standards/password-policy.md) (`@node-rs/argon2` m=65536 KiB, t=3, p=1 hoặc `ARGON2_PARALLELISM` 1|4 cho `recovery-config.ts`; hỗ trợ `pwd2-nfc:`, hash PHC trần, và profile legacy `legacy-v1-scrypt-nfkc:` được khai báo rõ trong [`tests/fixtures/legacy-profiles.json`](tests/fixtures/legacy-profiles.json)). Luồng đăng ký nạp fail-secure danh sách SecLists top-100k + tiếng Việt tại [`src/blocklist.ts`](src/blocklist.ts) và [`data/blocklist/manifest.json`](data/blocklist/manifest.json); luồng khôi phục mật khẩu kiểm danh sách tại [`assets/blocklists/manifest.json`](assets/blocklists/manifest.json) và [`src/infrastructure/security/password-blocklist.ts`](src/infrastructure/security/password-blocklist.ts).
- Bảo vệ brute-force đăng nhập theo định danh canonical (`email:...` hoặc `phone:+84...`, 5 lần sai trong 15 phút trượt → chờ 15 phút) và theo IP (30 lần/phút) bằng Redis HMAC atomic ([`src/login-limiter.ts`](src/login-limiter.ts)) với giới hạn đồng thời Argon2id cố định (`2`), giới hạn đăng ký 5 yêu cầu / 15 phút / IP HMAC atomic (fallback LRU khi Redis gián đoạn) tại [`src/register-limiter.ts`](src/register-limiter.ts), cùng giới hạn khôi phục mật khẩu 3 bước bằng Lua/Redis HMAC + chuẩn hóa IP canonical tại [`src/infrastructure/rate-limiter.ts`](src/infrastructure/rate-limiter.ts).
- Khóa cứng allowlist route ([`src/http-boundary.ts`](src/http-boundary.ts), [`src/server.ts`](src/server.ts), [`src/runtime.ts`](src/runtime.ts)): `POST /api/v1/identity/register` ([`src/routes/register-customer.ts`](src/routes/register-customer.ts)), `A-03` (`POST /api/auth/sign-in/identifier`, `POST /api/auth/sign-in/email`, `GET /api/auth/get-session`, `POST /api/auth/session/touch`, `POST /api/auth/logout-current` đã phát outbox `SESSION_SID_REVOKED`/`SESSION_LOGOUT_COMPLETED`, `GET /health`), **và khi cấu hình `PASSWORD_RECOVERY_OTP_HMAC_KEYS`** sẽ bật 4 route OTP (`POST /api/v1/identity/password-recovery/{request,resend,verify-otp,confirm}`) + 6 route nội bộ VPC (`GET /api/v1/internal/claim-check/:claimId`, `POST /api/v1/internal/auth/{issue-core-assertion,authorize-core-action}`, `GET /api/v1/internal/revocations/{watermark,since}`, `POST /api/v1/internal/revocations/ack`) cùng workers Pha B (`IdentityIntakeProcessor`), heartbeat `5s` (`IdentityOutboxHeartbeatWorker`), dọn Claim Check và dọn cả hai bảng intake (`RecoveryIntakeCleanupWorker`); tắt public sign-up, OAuth, reset và admin endpoints.

## Lệnh vận hành và kiểm thử

Xem thêm hướng dẫn chạy tổng thể cùng Docker Compose tại [hướng dẫn chạy cục bộ](../../docs/07-guides/local-auth-and-docker.md).

```bash
# Kiểm thử unit / HTTP boundary / password policy (không cần Docker)
npm run test:unit --workspace=@platform/identity-service

# Toàn bộ kiểm thử gồm PostgreSQL & Redis qua Testcontainers (cần Docker)
npm test --workspace=@platform/identity-service

# Kiểm kiểu TypeScript
npm run typecheck --workspace=@platform/identity-service

# Chạy migration Drizzle (yêu cầu IDENTITY_DATABASE_URL)
npm run db:migrate --workspace=@platform/identity-service

# Seed fixture thử nghiệm vào DB test/ephemeral (từ chối DB không có 'test'/'ephemeral' hoặc production)
npm run db:seed:dev --workspace=@platform/identity-service
```

## Cấu hình môi trường bắt buộc (`src/config.ts`)

Service fail-closed khi thiếu hoặc sai định dạng các biến sau:

- `IDENTITY_BASE_URL`: URL gốc (`https://` trong production; chỉ cho phép `http://` trên loopback khi không phải production).
- `IDENTITY_DATABASE_URL`: Chuỗi kết nối PostgreSQL riêng của Identity.
- `IDENTITY_REDIS_URL`: Chuỗi kết nối Redis (`redis://` hoặc `rediss://`).
- `BETTER_AUTH_SECRET`: Secret >= 32 ký tự dùng ký session cookie.
- `IDENTITY_RATE_LIMIT_HMAC_SECRET`: Secret >= 32 ký tự dùng băm khóa rate-limit chia sẻ giữa các replica.
- `IDENTITY_TRUSTED_WEB_ORIGINS`: Danh sách origin Web chính xác phân tách bởi dấu phẩy (không wildcard).
- Tùy chọn nền: `INTERNAL_SERVICE_KEY` (tối thiểu 32 ký tự khi cấu hình cho `007`, xác thực `X-Internal-Service-Key` + `X-Original-Client-IP` từ Web BFF trong dải CIDR tin cậy), `IDENTITY_TRUSTED_NATIVE_SCHEMES` (mặc định `cinora://,exp://`), `IDENTITY_BIND_HOST` (mặc định `127.0.0.1`), `IDENTITY_PORT` (mặc định `4010`), `IDENTITY_TRUST_PROXY`, `IDENTITY_TEST_MODE`.
- Cấu hình khôi phục mật khẩu `008` ([`src/recovery-config.ts`](src/recovery-config.ts), chỉ bắt buộc khi bật `PASSWORD_RECOVERY_OTP_HMAC_KEYS`, mẫu tại [`.env.dev.example`](../../.env.dev.example) và [`.env.prod.example`](../../.env.prod.example)): `PASSWORD_RECOVERY_OTP_HMAC_KEYS`, `PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID`, `CLAIM_CHECK_ENCRYPTION_KEYS`, `CLAIM_CHECK_ACTIVE_KEY_VERSION`, `IDENTITY_EMAIL_HMAC_KEY`, `IDENTITY_GRANT_HMAC_KEY`, `EDGE_PROXY_HMAC_SECRET`, `INTERNAL_SERVICE_KEYS`, `CORE_ASSERTION_SIGNING_SECRET`, cùng tùy chọn `INTERNAL_NETWORK_CIDRS`, `TRUSTED_MOBILE_GATEWAY_CIDRS`, `IDENTITY_REQUIRE_MTLS`, `CORE_ASSERTION_ISSUER`, `CORE_ASSERTION_AUDIENCE`, `CORE_ASSERTION_TTL_SECONDS`, `IDENTITY_BLOCKLIST_DIR`, `ARGON2_PARALLELISM` (`1`|`4`), `OTP_DEDUP_WINDOW_HOURS`, `CLAIM_CHECK_METADATA_RETENTION_AFTER_EXPIRY_MINUTES`.
- Đóng gói container bằng [`Dockerfile`](Dockerfile) với target `dev` và `prd` (đã copy cả [`data/`](data/blocklist/manifest.json) lẫn [`assets/`](assets/blocklists/manifest.json) vào image `prd`).

## Ranh giới tích hợp còn mở

- Service sở hữu tài nguyên tự kiểm quyền nghiệp vụ; `Cinema Core` mới có projection/guard thu hồi phiên `008` (chưa nối 3 handler ghi đặt vé thật `R5`), và các service danh mục/cộng đồng/báo cáo chưa có mã runtime.
- Tra cứu công khai và webhook thanh toán HMAC không phụ thuộc phiên khách hàng hay tình trạng Identity.
- Email chứa mã bảo mật theo mô hình Claim Check (`services/notification-service` đã có worker/webhook Testcontainers, mẫu HTML OTP Ferrari Dark Cinema `otp-email-template.ts`, chạy trong `docker-compose.dev.yml` qua `dev-outbox-relay` và `dev-mailbox` giả lập cũng như đã smoke test gửi live qua `RESEND_API_KEY` ở `dev`; còn mở webhook Svix trên domain `prd` và Kafka/Debezium `prd`).
