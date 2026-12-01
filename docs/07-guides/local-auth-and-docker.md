# Hướng dẫn chạy cục bộ Identity, Customer Web và Docker

Hướng dẫn thao tác chạy, migrate/seed dữ liệu thử và kiểm thử các luồng **đăng ký (`A-01` / `007`)**, **đăng nhập (`A-03`)** và **khôi phục mật khẩu (`A-05` / `008`)** trên checkout hiện hành.
Lưu ý: stack `dev` ([`docker-compose.dev.yml`](../../docker-compose.dev.yml)) khởi chạy trọn luồng kiểm thử cục bộ cho `A-01`, `A-03` & `008` (PostgreSQL, Redis, `identity-migrate`, `identity-service`, `notification-migrate`, `notification-service`, `identity-dev-outbox-relay`, `dev-mailbox` giả lập Resend tại cổng `8025` hoặc gửi live khi cấu hình `RESEND_API_KEY`, `customer-web` và reverse proxy `edge-signer` tại cổng `3000`); stack `prd` ([`docker-compose.prod.yml`](../../docker-compose.prod.yml)) đã nối ingress `caddy` ([`infra/caddy/Caddyfile`](../../infra/caddy/Caddyfile)) -> `edge-signer` (target `prd`) -> `customer-web` -> `identity-service` (`A-01`/`A-03`/`008`), chưa nối Resend live hay Kafka/Debezium thật. Cinema Core (mới có bảng/guard thu hồi phiên, thiếu 3 handler đặt vé thật `R5`), Agent Service và Customer Mobile vẫn chưa có runtime; các route hold/đơn/thanh toán/vé ở `apps/customer-web` vẫn dùng adapter bộ nhớ tiến trình.

## 1. Điều kiện tiên quyết

- **Node.js**: `>= 24.19.0 <25` (theo `apps/customer-web/package.json` và `services/identity-service/package.json`).
- **npm**: `>= 11.0.0`.
- **Docker Engine / Docker Desktop** với Docker Compose v2 (cần cho PostgreSQL, Redis, stack Docker `dev`/`prd` và bộ integration test dùng Testcontainers).
- **Line endings trên Windows**: [`.gitattributes`](../../.gitattributes) cố định `LF` cho cả `services/identity-service/test-data/passwords/*.txt` (`FBDA106F...`) và `services/identity-service/data/blocklist/*.txt` (`E30E15FA...` / `3A6569B7...`) vì các dataset mật khẩu được kiểm SHA-256 theo byte gốc. Nếu một worktree cũ trên Windows từng checkout trước khi có `.gitattributes`, chạy `git checkout -- services/identity-service/test-data/passwords/common-credentials-fixture.txt services/identity-service/data/blocklist/`.

Từ thư mục gốc repository:

```powershell
npm ci
```

## 2. Chạy stack phát triển (`docker-compose.dev.yml`)

Stack `dev` khởi chạy đầy đủ các thành phần phục vụ kiểm thử cục bộ `A-01` (`007`), `A-03` và `008-password-recovery`: PostgreSQL 16 (chứa `identity_dev_test` và tự tạo `notification_dev`), Redis 7, `identity-migrate`, `identity-service` (cổng `4010`, mount `./services/identity-service/data` + `assets` và bật đủ route `/api/v1/identity/register`, `A-03` & `008` OTP/internal VPC), `notification-migrate`, `notification-service` (`ClaimCheckEmailWorker` nội bộ cổng `4020`), `identity-dev-outbox-relay` (chuyển sự kiện `SECURITY_EMAIL_DISPATCH_REQUESTED` từ outbox Identity sang Notification trên môi trường dev), `dev-mailbox` (hộp thư dev hứng Resend HTTP `/emails` tại cổng `8025`), `customer-web` (Next.js nội bộ hỗ trợ `/auth/register`, `/auth/login`, `/auth/forgot-password`) và `edge-signer` reverse proxy (lắng nghe cổng `3000`, ký HMAC IP thật trước khi chuyển vào `customer-web`).

Tham số mặc định dành cho phát triển cục bộ đã có sẵn trong [docker-compose.dev.yml](../../docker-compose.dev.yml) và mẫu tuỳ chỉnh nằm tại [.env.dev.example](../../.env.dev.example) (tùy chọn copy sang `.env.dev`).

> [!WARNING]
> **Ràng buộc an toàn cho môi trường `dev`:** [`docker-compose.dev.yml`](../../docker-compose.dev.yml) mặc định bind cổng PostgreSQL (`5433`) với mật khẩu dev và Redis (`6380`, không đặt mật khẩu) trên mọi giao diện mạng (`0.0.0.0`) của máy host để tiện gỡ lỗi cục bộ. Chỉ chạy stack `dev` trên máy phát triển tin cậy/có firewall chặn truy cập LAN (hoặc tự giới hạn `127.0.0.1` / đổi mật khẩu trong `.env.dev` nếu chạy trên mạng dùng chung). Với nhu cầu cô lập port DB/Redis khỏi host, dùng [`docker-compose.prod.yml`](../../docker-compose.prod.yml).

```powershell
# Khởi chạy stack dev và tự động seed tài khoản thử vào DB identity_dev_test
docker compose -f docker-compose.dev.yml --profile seed up -d --build

# Hoặc khởi chạy không seed thêm dữ liệu mẫu
docker compose -f docker-compose.dev.yml up -d --build
```

Các dịch vụ mặc định:

- **Customer Web qua Edge Signer Proxy**: `http://localhost:3000` (healthcheck `edge-signer` + Next.js `/api/movies`)
- **Dev Mailbox (đọc mã OTP 6 chữ số giả lập, chỉ mở trên loopback)**: `http://127.0.0.1:8025` (hoặc `http://localhost:8025`, bind `127.0.0.1:${DEV_MAILBOX_PORT:-8025}:4025`; UI HTML tự làm mới + API `GET /api/emails`)
- **Identity Service**: `http://localhost:4010` (healthcheck `GET /health`)
- **PostgreSQL (`identity_dev_test` + `notification_dev`)**: `localhost:5433` -> `5432` trong container
- **Redis (Rate limiter)**: `localhost:6380` -> `6379` trong container

### Chuyển từ `dev-mailbox` sang gửi email thật qua Resend

Mặc định khi `RESEND_API_KEY` để trống, `notification-service` chuyển mail OTP qua mạng nội bộ Docker tới `http://dev-mailbox:4025` (truy cập trên máy host tại `http://127.0.0.1:8025`) để test offline. Để gửi email OTP thật ra Internet qua `https://api.resend.com`:

1. Copy [`.env.dev.example`](../../.env.dev.example) thành `.env.dev` (không commit file `.env.dev`).
2. Điền `RESEND_API_KEY`, địa chỉ gửi đã xác minh trên Resend vào `RESEND_FROM_EMAIL` (hoặc `PASSWORD_RESET_EMAIL_FROM`), và tùy chọn `DEV_SEED_TEST_EMAIL` (email thật của bạn để seed thêm tài khoản nhận thử nếu không tự đăng ký qua `/auth/register`).
3. Khởi động lại với `--env-file .env.dev` (email OTP dùng mẫu HTML/text Ferrari Dark Cinema tại [`otp-email-template.ts`](../../services/notification-service/src/infrastructure/otp-email-template.ts)):

```powershell
docker compose --env-file .env.dev -f docker-compose.dev.yml --profile seed up -d --build
```

Dừng và giữ volume DB/Redis hoặc xóa luôn volume:

```powershell
docker compose -f docker-compose.dev.yml down
# Hoặc xóa sạch volume phát triển:
docker compose -f docker-compose.dev.yml down -v
```

### Tài khoản thử mặc định khi chạy `--profile seed`

Script [`seed-cli.ts`](../../services/identity-service/tests/helpers/seed-cli.ts) chỉ chạy khi `NODE_ENV !== 'production'`, URL DB chứa `test` hoặc `ephemeral`, và bảng `users` đang trống. Vì `identity-service` khởi động song song sau `identity-migrate` (không chờ `identity-seed`), hãy kiểm tra container `identity-seed` đã kết thúc với mã `0` (`docker compose -f docker-compose.dev.yml ps -a`) trước khi thử đăng nhập các tài khoản dưới đây. Nếu lần seed đầu bị ngắt giữa chừng (khiến bảng `users` không còn rỗng), xóa volume dev (`docker compose -f docker-compose.dev.yml down -v`) rồi chạy lại `--profile seed up`:

- **Verified ACTIVE**: `verified.customer@test.cinora.local` (hoặc SĐT `0912345678` / `+84912345678`) / `correct horse battery staple`
- **Verified ACTIVE (tương thích hash 007)**: `registered.007@test.cinora.local` (hoặc SĐT `0901234567` / `+84901234567`) / `mật khẩu rất dài và an toàn`
- **Unverified ACTIVE** (đăng nhập được, bị chặn tạo hold/đơn mới cho tới khi xác minh): `unverified.customer@test.cinora.local` (hoặc SĐT `0987654321` / `+84987654321`) / `unverified valid passphrase 99`
- **PENDING_CLOSURE** (đăng nhập/xem dữ liệu cũ được, bị chặn giao dịch mới): `pending.closure@test.cinora.local` (hoặc SĐT `0934567890` / `+84934567890`) / `pending closure passphrase 2026`

*(Có thể đăng nhập bằng email hoặc số điện thoại `0...` / `+84...`, có hoặc không có khoảng trắng; chi tiết các tài khoản `LOCKED`, `DELETED`, `compromised`, `legacy-v1-scrypt-nfkc` `legacy.customer@test.cinora.local` / `Cinema99\uFF21` xem tại [`tests/fixtures/accounts.ts`](../../services/identity-service/tests/fixtures/accounts.ts).)*

## 3. Chạy stack đánh giá kiểu production (`docker-compose.prod.yml`)

Stack `prd` dùng build đa tầng tối giản ([`services/identity-service/Dockerfile`](../../services/identity-service/Dockerfile), [`services/edge-signer/Dockerfile`](../../services/edge-signer/Dockerfile) và [`apps/customer-web/Dockerfile`](../../apps/customer-web/Dockerfile) với target `prd`), tắt `IDENTITY_TEST_MODE`, phân tách mạng cô lập (`edge_public` cho Caddy -> `edge_ingress` nội bộ chỉ chứa `caddy` và `edge-signer` với peer allowlist hẹp `EDGE_SIGNER_ALLOWED_PEER_CIDRS=172.29.10.2/32` -> `bff_edge` -> `internal` chỉ chứa `customer-web`, `identity-service`, `postgres`, `redis`), bật **`IDENTITY_REQUIRE_MTLS=true` + HTTPS mTLS (`https://identity-service:4010`)**, và public duy nhất qua reverse proxy TLS Caddy (`80`/`443` theo [`infra/caddy/Caddyfile`](../../infra/caddy/Caddyfile)).

1. Tạo `.env.prod` từ [`.env.prod.example`](../../.env.prod.example).
2. Điền đầy đủ toàn bộ mật khẩu và secret ngẫu nhiên tối thiểu 32 ký tự (ví dụ `openssl rand -hex 32`); Compose sẽ fail-closed nếu thiếu biến bắt buộc.
3. Tạo bộ chứng chỉ mTLS đánh giá cục bộ vào `infra/certs/prod/` (đã gitignore, không commit khóa bí mật):

```powershell
node scripts/tls/generate-local-mtls-certs.mjs infra/certs/prod
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build
```

Không tắt `IDENTITY_REQUIRE_MTLS=false` để đánh giá `docker-compose.prod.yml`. Nếu thiếu chứng chỉ trong thư mục mount `/run/secrets/identity-mtls`, cả `identity-service` và `customer-web` BFF sẽ tự từ chối an toàn (fail-closed). Cấu hình này phục vụ **đánh giá cục bộ giống production (`prod-like local evaluation`)** với mTLS thật; việc phát hành bằng PKI/secret manager công cộng, hosting, CD, registry GHCR, webhook Svix công khai và luồng Kafka/Debezium thật vẫn thuộc danh mục hoãn triển khai.

Không dùng seed dev cho database production (`seed-cli.ts` từ chối khi `NODE_ENV=production` hoặc tên DB không phải test/ephemeral).

## 4. Chạy các bộ kiểm thử liên quan

```powershell
# Contracts + Customer Web (node:test + Vitest/RTL)
npm run test:all

# Identity unit / HTTP boundary / Password policy (không cần Docker)
npm run test:identity:unit

# Toàn bộ suite Identity gồm tích hợp PostgreSQL/Redis qua Testcontainers (cần Docker)
npm run test:identity

# Unit & tích hợp Testcontainers cho Edge Signer, Notification Service và Cinema Core (008)
npm run test:edge-signer
npm run test:notification
npm run test:cinema-core

# Schema Pydantic v2 (008) của Agent Service trong môi trường .venv (Windows)
.venv\Scripts\pytest.exe services/agent-service/tests -v

# Kiểm kiểu TypeScript toàn bộ 7 workspaces (contracts, identity-service, notification-service, cinema-core, edge-signer, test-harness, customer-web) và build Next.js
npm run typecheck
npm run build
```

Mẫu biến môi trường của luồng khôi phục mật khẩu `008-password-recovery` (`PASSWORD_RECOVERY_OTP_HMAC_KEYS`, `CLAIM_CHECK_ENCRYPTION_KEYS`, `IDENTITY_EMAIL_HMAC_KEY`, `IDENTITY_GRANT_HMAC_KEY`, `EDGE_PROXY_HMAC_SECRET`, `INTERNAL_SERVICE_KEYS`, `CORE_ASSERTION_SIGNING_SECRET`, `NOTIFICATION_PAYLOAD_MAC_KEYS`, `RESEND_WEBHOOK_SECRET`, v.v.) đã được khai báo tại [`.env.dev.example`](../../.env.dev.example) và [`.env.prod.example`](../../.env.prod.example). Gửi email OTP thật qua API Resend (`RESEND_API_KEY` -> `https://api.resend.com` với mẫu Ferrari Dark Cinema tại [`otp-email-template.ts`](../../services/notification-service/src/infrastructure/otp-email-template.ts)) đã được smoke test thành công trên stack `docker-compose.dev.yml`; các bài test tự động `test:notification` tiếp tục kiểm worker/webhook và mẫu email cục bộ bằng Testcontainers + mock HTTP + Vitest, còn đối soát webhook Svix trên domain `prd` công khai và luồng Kafka/Debezium `prd` vẫn chưa kiểm chứng.

Kiểm thử trình duyệt E2E cho `apps/customer-web` bằng Playwright ([`playwright.config.ts`](../../apps/customer-web/playwright.config.ts)):

```powershell
# Chạy toàn bộ ma trận Chromium + Microsoft Edge trong playwright.config.ts
npm run test:e2e --workspace=apps/customer-web

# Hoặc chỉ chạy các project Chromium nếu máy chưa cài Microsoft Edge
npx playwright test --project=desktop-chromium --project=mobile-chromium --workspace=apps/customer-web
```

Lưu ý khi chạy E2E trên máy cục bộ: [`playwright.config.ts`](../../apps/customer-web/playwright.config.ts) khai báo cả `chromium` (`desktop-chromium`, `mobile-chromium`) và `msedge` (`desktop-edge`, `mobile-edge`). Nếu chưa có browser tương ứng, cài trước bằng `npx playwright install chromium --workspace=apps/customer-web` (và `npx playwright install msedge --workspace=apps/customer-web` nếu chạy ma trận Edge đầy đủ); với [`real-stack.ts`](../../apps/customer-web/e2e/helpers/real-stack.ts), helper sẽ tự khởi động PostgreSQL/Redis qua Testcontainers cùng một instance Identity/Web cô lập theo từng file spec.
