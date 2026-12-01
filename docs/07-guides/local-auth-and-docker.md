# Hướng dẫn chạy cục bộ Identity, Customer Web và Docker

Hướng dẫn thao tác chạy, migrate/seed dữ liệu thử và kiểm thử các luồng **đăng ký (`A-01` / `007` phần Web + Identity)**, **đăng nhập (`A-03`)** và **xác minh email (`A-02` Giai đoạn 1)** trên checkout hiện hành.
Lưu ý: Cinema Core chưa có runtime độc lập; các route hold/đơn/thanh toán/vé trong `apps/customer-web` vẫn chạy trên adapter bộ nhớ tiến trình kết hợp xác thực phiên thật từ `services/identity-service`.

## 1. Điều kiện tiên quyết

- **Node.js**: `>= 24.19.0 <25` (theo `apps/customer-web/package.json` và `services/identity-service/package.json`).
- **npm**: `>= 11.0.0`.
- **Docker Engine / Docker Desktop** với Docker Compose v2 (cần cho PostgreSQL, Redis, stack Docker `dev`/`prd` và bộ integration test dùng Testcontainers).
- **Line endings trên Windows**: [`.gitattributes`](../../.gitattributes) cố định `LF` cho cả `services/identity-service/test-data/passwords/*.txt` (`FBDA106F...`) và `services/identity-service/data/blocklist/*.txt` (`E30E15FA...` / `3A6569B7...`) vì các dataset mật khẩu được kiểm SHA-256 theo byte gốc. Nếu một worktree cũ trên Windows từng checkout trước khi có `.gitattributes`, chạy `git checkout -- services/identity-service/test-data/passwords/common-credentials-fixture.txt services/identity-service/data/blocklist/`.

Từ thư mục gốc repository:

```powershell
npm ci
```

### Chỉ chạy một stack khi kiểm thử thủ công

Trên cùng một Docker Engine, chỉ chạy tối đa **một stack Docker Compose của Movie Booking Agent** dành cho kiểm thử thủ công tại mỗi thời điểm. Quy tắc áp dụng cho cả `dev`, `prd` chạy cục bộ và mọi worktree, kể cả khi dùng tên Compose project khác nhau.

1. Trước khi khởi động, dùng `docker compose ls` để kiểm tra stack của dự án đang chạy. Nếu stack đang phục vụ đúng bản cần kiểm thử, dùng lại stack đó.
2. Khi cần đổi bản, phối hợp với phiên đang giữ stack để dừng đúng Compose project cũ và giữ nguyên các volume dữ liệu. Xác nhận stack cũ đã dừng hẳn rồi mới khởi động stack mới.
3. Mỗi lượt kiểm thử có một phiên chịu trách nhiệm khởi động, chuyển và bàn giao stack. Khi bàn giao, ghi tên Compose project, worktree, bản đang chạy và URL kiểm thử.

## 2. Chạy stack phát triển (`docker-compose.dev.yml`)

Stack `dev` khởi chạy PostgreSQL 16, Redis 7, job migrate schema tự động (`identity-migrate`), `identity-service` (cổng `4010`, mount sẵn `./services/identity-service/data` và cấu hình mặc định `DEV_INTERNAL_SERVICE_KEY`) và `customer-web` Next.js (qua Caddy ở cổng `3000`, có `/auth/register`, `/auth/login` và `/auth/verify-email`). A-02 bổ sung `notification-db`, Notification, Kafka KRaft và Debezium Connect. Xem [quickstart A-02](../05-specs/009-email-verification/quickstart.md) để kiểm thử bằng đích gửi cục bộ hoặc cấu hình môi trường thử.

Tham số mặc định dành cho phát triển cục bộ đã có sẵn trong [docker-compose.dev.yml](../../docker-compose.dev.yml) và mẫu tuỳ chỉnh nằm tại [.env.dev.example](../../.env.dev.example) (tùy chọn copy sang `.env.dev`).

> [!WARNING]
> **Cổng gỡ lỗi của môi trường `dev`:** [`docker-compose.dev.yml`](../../docker-compose.dev.yml) công bố PostgreSQL, Redis, Identity, Notification, Kafka và Debezium ở `127.0.0.1` của máy host. Các container vẫn kết nối bằng tên dịch vụ. Customer Web qua Caddy cũng mặc định ở `127.0.0.1`. `DEV_WEB_BIND_HOST` chỉ điều chỉnh địa chỉ lắng nghe của Web.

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
- **Notification**: `http://localhost:4020` (`GET /health`), PostgreSQL riêng ở `localhost:5434`
- **Kafka / Debezium Connect**: `localhost:9092` và `http://localhost:8083`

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

Stack `prd` dùng build đa tầng tối giản ([`services/identity-service/Dockerfile`](../../services/identity-service/Dockerfile) và [`apps/customer-web/Dockerfile`](../../apps/customer-web/Dockerfile) với target `prd`), tắt `IDENTITY_TEST_MODE`, đặt các service backend trong mạng nội bộ `internal`, và public qua reverse proxy TLS Caddy (`80`/`443` theo [`infra/caddy/Caddyfile`](../../infra/caddy/Caddyfile)).

1. Tạo `.env.prod` từ [`.env.prod.example`](../../.env.prod.example).
2. Điền các biến bắt buộc theo mẫu. Cấu hình chứng thư TLS-B của Identity, DSN Notification và thông tin Resend theo [quickstart A-02](../05-specs/009-email-verification/quickstart.md#1-biến-môi-trường-cần-thiết). Compose từ chối cấu hình khi thiếu biến bắt buộc.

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

# Notification qua PostgreSQL/Kafka Testcontainers và Resend SDK nối HTTP cục bộ
npm run test:notification

# Kiểm kiểu TypeScript toàn bộ workspaces hiện có và build Next.js
npm run typecheck
npm run build
```

Kiểm thử trình duyệt E2E cho `apps/customer-web` bằng Playwright ([`playwright.config.ts`](../../apps/customer-web/playwright.config.ts)):

```powershell
# Chạy toàn bộ ma trận Chromium + Microsoft Edge trong playwright.config.ts
npm run test:e2e --workspace=apps/customer-web

# Hoặc chỉ chạy các project Chromium nếu máy chưa cài Microsoft Edge
npx playwright test --project=desktop-chromium --project=mobile-chromium --workspace=apps/customer-web
```

Lưu ý khi chạy E2E trên máy cục bộ: [`playwright.config.ts`](../../apps/customer-web/playwright.config.ts) khai báo cả `chromium` (`desktop-chromium`, `mobile-chromium`) và `msedge` (`desktop-edge`, `mobile-edge`). Nếu chưa có browser tương ứng, cài trước bằng `npx playwright install chromium --workspace=apps/customer-web` (và `npx playwright install msedge --workspace=apps/customer-web` nếu chạy ma trận Edge đầy đủ); với [`real-stack.ts`](../../apps/customer-web/e2e/helpers/real-stack.ts), helper sẽ tự khởi động PostgreSQL/Redis qua Testcontainers cùng một instance Identity/Web cô lập theo từng file spec.
