# Hướng dẫn chạy cục bộ Identity, Customer Web và Docker

Hướng dẫn thao tác chạy, migrate/seed dữ liệu thử và kiểm thử luồng đăng nhập khách hàng (`A-03` phần Web + Identity) trên checkout hiện hành.
Lưu ý: Cinema Core và các dịch vụ nghiệp vụ khác chưa có runtime độc lập; các route hold/đơn/thanh toán/vé trong `apps/customer-web` vẫn chạy trên adapter bộ nhớ tiến trình kết hợp xác thực phiên thật từ `services/identity-service`.

## 1. Điều kiện tiên quyết

- **Node.js**: `>= 24.19.0 <25` (theo `apps/customer-web/package.json` và `services/identity-service/package.json`).
- **npm**: `>= 11.0.0`.
- **Docker Engine / Docker Desktop** với Docker Compose v2 (cần cho PostgreSQL, Redis, stack Docker `dev`/`prd` và bộ integration test dùng Testcontainers).
- **Line endings trên Windows**: [`.gitattributes`](../../.gitattributes) cố định `LF` cho `services/identity-service/test-data/passwords/*.txt` vì dataset được kiểm SHA-256 theo byte gốc (`FBDA106F...`). Nếu một worktree cũ trên Windows từng checkout trước khi có `.gitattributes`, chạy `git checkout -- services/identity-service/test-data/passwords/common-credentials-fixture.txt`.

Từ thư mục gốc repository:

```powershell
npm ci
```

## 2. Chạy stack phát triển (`docker-compose.dev.yml`)

Stack `dev` khởi chạy PostgreSQL 16, Redis 7, job migrate schema tự động (`identity-migrate`), `identity-service` (cổng `4010`) và `customer-web` Next.js (cổng `3000`).

Tham số mặc định dành cho phát triển cục bộ đã có sẵn trong [docker-compose.dev.yml](../../docker-compose.dev.yml) và mẫu tuỳ chỉnh nằm tại [.env.dev.example](../../.env.dev.example) (tùy chọn copy sang `.env.dev`).

```powershell
# Khởi chạy stack dev và tự động seed tài khoản thử vào DB identity_dev_test
docker compose -f docker-compose.dev.yml --profile seed up --build

# Hoặc khởi chạy không seed thêm dữ liệu mẫu
docker compose -f docker-compose.dev.yml up --build
```

Các dịch vụ mặc định:

- **Customer Web**: `http://localhost:3000` (healthcheck `GET /api/movies`)
- **Identity Service**: `http://localhost:4010` (healthcheck `GET /health`)
- **PostgreSQL (Identity DB)**: `localhost:5433` -> `5432` trong container (`identity_dev_test`)
- **Redis (Rate limiter)**: `localhost:6380` -> `6379` trong container

Dừng và giữ volume DB/Redis hoặc xóa luôn volume:

```powershell
docker compose -f docker-compose.dev.yml down
# Hoặc xóa sạch volume phát triển:
docker compose -f docker-compose.dev.yml down -v
```

### Tài khoản thử mặc định khi chạy `--profile seed`

Script [`seed-cli.ts`](../../services/identity-service/tests/helpers/seed-cli.ts) chỉ chạy khi `NODE_ENV !== 'production'`, URL DB chứa `test` hoặc `ephemeral`, và bảng `users` đang trống:

- **Verified ACTIVE**: `active.verified@example.test` / `MovieBooking#2026!Verified`
- **Unverified ACTIVE** (đăng nhập được, bị chặn tạo hold/đơn mới cho tới khi xác minh): `active.unverified@example.test` / `MovieBooking#2026!Unverified`
- **PENDING_CLOSURE** (đăng nhập/xem dữ liệu cũ được, bị chặn giao dịch mới): `pending.closure@example.test` / `MovieBooking#2026!Pending`

*(Chi tiết thêm về fixture legacy/compromised xem tại [`tests/fixtures/accounts.ts`](../../services/identity-service/tests/fixtures/accounts.ts).)*

## 3. Chạy stack đánh giá kiểu production (`docker-compose.prod.yml`)

Stack `prd` dùng build đa tầng tối giản ([`services/identity-service/Dockerfile`](../../services/identity-service/Dockerfile) và [`apps/customer-web/Dockerfile`](../../apps/customer-web/Dockerfile) với target `prd`), tắt `IDENTITY_TEST_MODE`, đặt các service backend trong mạng nội bộ `internal`, và public qua reverse proxy TLS Caddy (`80`/`443` theo [`infra/caddy/Caddyfile`](../../infra/caddy/Caddyfile)).

1. Tạo `.env.prod` từ [`.env.prod.example`](../../.env.prod.example).
2. Điền đầy đủ toàn bộ mật khẩu và secret ngẫu nhiên tối thiểu 32 ký tự (ví dụ `openssl rand -hex 32`); Compose sẽ fail-closed nếu thiếu biến bắt buộc.

```powershell
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build
```

Không dùng seed dev cho database production (`seed-cli.ts` từ chối khi `NODE_ENV=production` hoặc tên DB không phải test/ephemeral). Cấu hình này phục vụ dựng/kiểm chứng container cục bộ hoặc môi trường đánh giá; hosting, CD và registry GHCR vẫn tách riêng theo quyết định hoãn triển khai.

## 4. Chạy các bộ kiểm thử liên quan

```powershell
# Contracts + Customer Web (node:test + Vitest/RTL)
npm run test:all

# Identity unit / HTTP boundary / Password policy (không cần Docker)
npm run test:identity:unit

# Toàn bộ suite Identity gồm tích hợp PostgreSQL/Redis qua Testcontainers (cần Docker)
npm run test:identity

# Kiểm kiểu TypeScript toàn bộ workspaces hiện có và build Next.js
npm run typecheck
npm run build
```

Kiểm thử trình duyệt E2E cho `apps/customer-web` bằng Playwright ([`playwright.config.ts`](../../apps/customer-web/playwright.config.ts)):

```powershell
npm run test:e2e --workspace=apps/customer-web
```

Lưu ý khi chạy E2E trên máy cục bộ: cần cài browser Playwright trước nếu chưa có (`npx playwright install chromium --workspace=apps/customer-web`), và đối với [`real-stack.ts`](../../apps/customer-web/e2e/helpers/real-stack.ts), helper sẽ tự khởi động PostgreSQL/Redis qua Testcontainers cùng một instance Identity/Web cô lập theo từng file spec.
