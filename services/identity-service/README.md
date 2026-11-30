# Identity & Access Service (`services/identity-service`)

Service xác thực và quản lý phiên độc lập bằng Better Auth (`1.7.26`), Drizzle ORM (`0.45.4`), PostgreSQL, Redis (`ioredis`) và `@node-rs/argon2`.
Hiện đã triển khai phần **A-03 (Đăng nhập, duy trì phiên và đăng xuất phiên hiện tại)** cho Customer Web; các luồng đăng ký (`007`), xác minh email (`A-02`), khôi phục mật khẩu (`A-05`), quản lý MFA/vai trò vận hành (`Organizer`) và phát hành JWT/JWKS cho service nghiệp vụ độc lập vẫn chưa triển khai.

[Thiết kế microservices](../../docs/05-specs/004-service-decomposition/spec.md) sở hữu ranh giới tổng thể;
[đặc tả 006-customer-login](../../docs/05-specs/006-customer-login/spec.md) mô tả hợp đồng hiện tại của phần đã chạy.

## Trách nhiệm và phạm vi đã triển khai

- Sở hữu database PostgreSQL logic riêng ([`src/db/schema.ts`](src/db/schema.ts), [`drizzle/`](drizzle/)) với các bảng `users` (gồm chỉ mục duy nhất từng phần `users_phone_number_uidx` và chuẩn hóa canonical `+84...` `users_phone_number_canonical_uidx` trong migration `0002_empty_black_tarantula.sql` khi `phone_number IS NOT NULL`), `accounts`, `sessions`, `user_role_assignments`, `verifications`; không chia sẻ ORM hoặc truy vấn chéo sang database service khác.
- Chuẩn hóa và xác minh mật khẩu theo [chuẩn mật khẩu v0.2.0](../../docs/04-standards/password-policy.md) (`@node-rs/argon2` m=65536 KiB, t=3, p=1; hỗ trợ cả prefix `pwd2-nfc:`, hash `$argon2id$...` không prefix của `007`, và profile legacy `legacy-v1-scrypt-nfkc:` được khai báo rõ trong [`tests/fixtures/legacy-profiles.json`](tests/fixtures/legacy-profiles.json)).
- Bảo vệ brute-force theo định danh canonical (`email:...` hoặc `phone:+84...`, chuẩn hóa cùng một bucket giữa `0...`, `+84...` và khoảng trắng; 5 lần sai trong 15 phút trượt → chờ 15 phút) và theo IP (30 lần/phút) bằng Redis HMAC atomic ([`src/login-limiter.ts`](src/login-limiter.ts)) với giới hạn đồng thời Argon2id cố định (`2`).
- Khóa cứng allowlist route ([`src/server.ts`](src/server.ts)): `POST /api/auth/sign-in/identifier` (mặc định nhận email hoặc số điện thoại Việt Nam `0...`/`+84...` kèm mật khẩu, dùng dummy hash khi không tìm thấy tài khoản), `POST /api/auth/sign-in/email` (tương thích ngược), `GET /api/auth/get-session`, `POST /api/auth/session/touch`, `POST /api/auth/logout-current` và `GET /health` (tắt public sign-up, OAuth, reset và admin endpoints).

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
- Tùy chọn: `IDENTITY_TRUSTED_NATIVE_SCHEMES` (mặc định `cinora://,exp://`), `IDENTITY_BIND_HOST` (mặc định `127.0.0.1`), `IDENTITY_PORT` (mặc định `4010`), `IDENTITY_TRUST_PROXY`, `IDENTITY_TEST_MODE`.
- Đóng gói container bằng [`Dockerfile`](Dockerfile) với target `dev` và `prd`.

## Ranh giới tích hợp còn mở

- Service sở hữu tài nguyên tự kiểm quyền nghiệp vụ; `Cinema Core` và năm service nghiệp vụ còn lại chưa có runtime độc lập.
- Tra cứu công khai và webhook thanh toán HMAC không phụ thuộc phiên khách hàng hay tình trạng Identity.
- Email chứa mã bảo mật theo mô hình Claim Check (`Notification` chưa triển khai runtime).
