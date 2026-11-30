# Movie Booking Platform

Hệ sinh thái đặt vé xem phim và quản trị rạp chiếu phim thế hệ mới, tích hợp **Trợ lý AI Đặt vé Toàn trình (Conversational Agent)** và **Cinema Core Giao dịch Thẩm quyền**.

---

Kiến trúc đích gồm **7 service**: Cinema Core, Agent, Catalog, Identity & Access, Notification,
Community và Reporting. [Bản thiết kế](docs/05-specs/004-service-decomposition/spec.md) sở hữu ranh giới
dữ liệu/giao tiếp/xử lý lỗi; [quyết định](docs/05-specs/004-service-decomposition/decisions.md) giữ lý do đã duyệt.
Trên nhánh `chore/sakuga-motion-alignment` (tạo từ `95935c2`), ngoài phần `A-03` (`apps/customer-web` + `services/identity-service` đã hợp nhất từ `main`), đã triển khai **Wave 1 `008-password-recovery` (`A-05`: `T001`–`T017`, `T019`–`T044`)** trên `apps/customer-web`, `services/identity-service`, `services/notification-service`, `services/cinema-core` (projection/guard thu hồi phiên, thiếu 3 handler đặt vé `R5`), `services/edge-signer`, `services/agent-service` (Pydantic v2 schema `008` + `pytest`), `packages/contracts` và `packages/test-harness`; 3 service còn lại (`catalog-service`, `community-service`, `reporting-service`) và 3 app ngoài `customer-web` vẫn chỉ có tài liệu định vị trách nhiệm. (`main` đã có `007` & logo Cinoragent sau `95935c2`, chưa gộp vào nhánh này.)

## 🏛️ Cấu trúc Nền tảng (Platform Monorepo)

```text
movie-booking-agent/
├── apps/
│   ├── customer-web/            # Web khách hàng, máy tính và điện thoại (đã có code + Dockerfile)
│   ├── customer-mobile/         # App khách hàng iOS/Android (tài liệu mục tiêu, US4 A-03 chờ triển khai)
│   ├── organizer-web/           # Web quản trị/vận hành (tài liệu mục tiêu)
│   └── organizer-mobile/        # App quản trị/vận hành, soát vé iOS/Android (tài liệu mục tiêu)
├── services/
│   ├── cinema-core/             # Thẩm quyền ghế/vé; đã có projection/guard thu hồi phiên `008`, còn thiếu 3 handler đặt vé (`R5`)
│   ├── agent-service/           # Đã có Pydantic v2 schema `008` + `pytest`; chưa có FastAPI/LangGraph runtime
│   ├── catalog-service/         # Nội dung phim và snapshot phiên bản cho Core (chỉ README)
│   ├── identity-service/        # Better Auth/PostgreSQL/Redis (`A-03` + Wave 1 `A-05`/`008` + Dockerfile)
│   ├── notification-service/    # Worker Claim Check + Svix webhook + runtime Docker `dev` (`dev-mailbox` cổng `8025`)
│   ├── edge-signer/             # Reverse proxy ký `X-Caddy-Verified-Client-IP` + HMAC proof (cổng `3000` ở `dev`) & `H6`
│   ├── community-service/       # Đánh giá, kiểm duyệt và phim yêu thích (chỉ README)
│   └── reporting-service/       # Mô hình đọc và báo cáo có mốc cập nhật (chỉ README)
├── packages/
│   ├── design-tokens/           # Biến màu, kiểu chữ Dark Cinema (từ DESIGN.md)
│   ├── ui/                      # Thư viện component UI dùng chung
│   ├── contracts/               # Zod 4 (`A-03`, `A-05`/`008`), JSON Schema export và TypeScript types
│   ├── test-harness/            # Helper Testcontainers Node (`ADR-0021`) cho PostgreSQL/Redis
│   └── shared-logic/            # Logic thuần dùng chung theo phạm vi; không thay thẩm quyền Core
├── docs/                        # Tài liệu kiến trúc, đặc tả nghiệp vụ và quy chuẩn
│   ├── 02-architecture/         # Kiến trúc và ranh giới dịch vụ
│   ├── 03-product/              # Mô hình UML use case, mô tả và BR/OPEN
│   ├── 04-standards/            # Quy chuẩn UML và chất lượng UI
│   ├── 05-specs/                # Đặc tả nghiệp vụ và đặt vé hội thoại
│   ├── 06-decisions/            # Quyết định công nghệ/kiến trúc và đánh đổi
│   └── 07-guides/               # Hướng dẫn chạy cục bộ Docker/Auth và công cụ phát triển
├── infra/caddy/                 # Cấu hình Caddy TLS reverse proxy cho stack docker-compose.prod.yml
├── docker-compose.dev.yml       # Stack phát triển cục bộ: Postgres, Redis, Identity Service, Customer Web
├── docker-compose.prod.yml      # Stack đánh giá/vận hành production cục bộ (TLS nội bộ qua Caddy)
├── .env.dev.example             # Mẫu biến môi trường tuỳ chỉnh cho stack dev
├── .env.prod.example            # Mẫu biến môi trường bắt buộc cho stack prod (fail-closed)
├── .specify/                    # GitHub Spec Kit
├── DESIGN.md                    # Single Source of Truth về Brand Identity & Tokens
├── PROJECT-OVERVIEW.md          # Nền tảng và phạm vi sản phẩm
├── CONTEXT.md                   # Hiện trạng và giới hạn đã quan sát
├── GLOSSARY.md                  # Thuật ngữ nghiệp vụ
└── AGENTS.md                    # Hướng dẫn kỹ thuật dành cho AI Agents
```

---

## 🚀 Khởi chạy Nhanh

### Yêu cầu môi trường
- **Node.js**: `>= 24.19.0 <25` theo manifest Web và Identity Service hiện có.
- **npm**: `>= 11.0.0`
- **Docker + Docker Compose v2**: cần khi chạy stack `dev`/`prd` (PostgreSQL, Redis) hoặc chạy bộ integration test dùng Testcontainers và Web E2E.

### Chạy kiểm thử tự động
```bash
# Cài dependency theo lockfile gốc, từ thư mục gốc repository
npm ci

# Chạy toàn bộ test contracts và Customer Web (node:test + Vitest/RTL)
npm run test:all

# Chạy unit / HTTP boundary / password policy test của Identity Service (không cần Docker)
npm run test:identity:unit

# Chạy toàn bộ test Identity Service gồm Testcontainers PostgreSQL & Redis (cần Docker)
npm run test:identity

# Chạy unit & integration test Wave 1 (008) của Edge Signer, Notification & Cinema Core (Notification/Core cần Docker)
npm run test:edge-signer
npm run test:notification
npm run test:cinema-core

# Chạy unit test schema Pydantic v2 (008) cho Agent Service qua .venv (Windows)
.venv\Scripts\pytest.exe services/agent-service/tests -v

# Kiểm kiểu toàn bộ 7 workspaces và build Customer Web
npm run typecheck
npm run build

# Chạy Playwright E2E cho Customer Web (cần browser Playwright và Docker cho Testcontainers)
npm run test:e2e --workspace=apps/customer-web
```

### CI nền

[Workflow CI](.github/workflows/ci.yml) chạy trên Ubuntu cho PR vào `main` và push `main`:
- Job `Tests, types and build` chạy `npm ci`, `npm run test:all`, `npm run test:identity:unit`, `npm run typecheck` và `npm run build`.
- Job `Identity integration & Docker` kiểm tra hợp lệ `docker-compose.dev.yml` và `docker-compose.prod.yml`, build image `dev` của Identity/Customer Web và chạy `npm run test:identity` (Testcontainers PostgreSQL/Redis).
- Job `Documentation integrity` dùng checkout sạch riêng và `check-kit.ps1` từ [Agentic Repo Kit](https://github.com/NhiBuaa/agentic-repo-kit) đã pin commit cùng bản vá `.github/patches/check-kit-speckit.patch`.
- Giữ cảnh báo ngoại lệ Spec Kit theo [hướng dẫn agent](.agents/README.md#spec-kit-integration).
- Lưu ý: các bộ kiểm thử mới của Wave 1 `008` (`test:edge-signer`, `test:notification`, `test:cinema-core`, `pytest` cho `services/agent-service`) hiện chạy cục bộ và chưa được thêm vào job CI trong [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

PR kiểm merge commit của sự kiện; push kiểm commit được push. Mỗi job xác nhận và ghi SHA thực
kiểm, PR ghi thêm head SHA để đối chiếu. Kết quả local và Actions thuộc SHA tương ứng trong PR;
cấu hình trigger `main` không phải bằng chứng lượt push `main` đã đạt.
Các app/service chưa có code không có job giả. CI chưa chạy Playwright Web E2E, build native Mobile, publish image GHCR hoặc deploy.

### Chạy ứng dụng bằng Docker Compose (Khuyến nghị cho luồng đăng nhập thật)
```bash
# Khởi chạy dev stack (PostgreSQL, Redis, tự migrate + seed tài khoản thử, Identity :4010, Customer Web :3000)
docker compose -f docker-compose.dev.yml --profile seed up --build
```
Xem hướng dẫn đầy đủ cho stack `dev` (`http://localhost:3000`) và stack đánh giá `prd` (`docker-compose.prod.yml` qua Caddy TLS) tại [hướng dẫn chạy cục bộ Auth và Docker](docs/07-guides/local-auth-and-docker.md).

### Chỉ chạy frontend Next.js riêng lẻ
```bash
npm run dev --workspace=apps/customer-web
```
Lưu ý: khi chạy `next dev` riêng lẻ mà không bật `identity-service` (`IDENTITY_SERVICE_URL`), các trang công khai và adapter đặt vé mô phỏng không cần phiên vẫn chạy nhưng mọi thao tác đăng nhập/phiên thật qua BFF sẽ trả lỗi dịch vụ không sẵn sàng (`503`).

### Công cụ hỗ trợ phát triển

Xem [hướng dẫn Impeccable và CodeGraph](docs/07-guides/development-tools.md) để chọn đúng bối cảnh app,
sử dụng thiết kế Figma đã thống nhất và khám phá mã nguồn theo worktree.
Ba app ngoài Customer Web hiện mới có tài liệu; chưa có lệnh build/dev cho chúng.

---

## 🎨 Quy chuẩn Thiết kế (Design System)
Toàn bộ nền tảng áp dụng ngôn ngữ thiết kế **Ferrari Dark Cinema — Cinematic Kinetic Editorial**:
- Màu nền đen sâu (`#000000`, `#181818`), viền mảnh tinh tế (`#303030`).
- Điểm nhấn tín hiệu màu đỏ Rosso Corsa (`#DA291C`).
- Bố cục biên tập điện ảnh, chữ động kinetic và dàn dựng không gian (spatial choreography).
- Chi tiết quy định xem tại [`DESIGN.md`](DESIGN.md) và chuẩn chuyển động tại [`docs/04-standards/motion-design.md`](docs/04-standards/motion-design.md).

## Tài liệu sản phẩm

- Bối cảnh từng ứng dụng: [Customer Web](apps/customer-web/PRODUCT.md),
  [Customer Mobile](apps/customer-mobile/PRODUCT.md), [Organizer Web](apps/organizer-web/PRODUCT.md),
  [Organizer Mobile](apps/organizer-mobile/PRODUCT.md).
- [Quyết định phân chia ứng dụng và ánh xạ đường dẫn cũ](docs/06-decisions/0002-customer-organizer-app-boundaries.md).
- [Phạm vi sản phẩm](PROJECT-OVERVIEW.md) và [hiện trạng bản làm việc](CONTEXT.md).
- [Các quyết định công nghệ/kiến trúc đã chốt](docs/06-decisions/README.md).
  `Accepted` ghi lựa chọn thiết kế, chưa xác nhận đã cài đặt/tích hợp hoặc đạt hiệu năng.
  Hosting/provider, topology máy và CD giữ hoãn đến lúc chuẩn bị deploy.
- [Kiến trúc microservices và các luồng quan trọng](docs/05-specs/004-service-decomposition/spec.md).
- [Mục tiêu chất lượng và cách nghiệm thu demo portfolio](docs/05-specs/nfr/README.md).
- [UML use case: General → ánh xạ → chi tiết](docs/03-product/use-cases.md),
  [mô tả use case](docs/03-product/use-case-descriptions.md) và [thuật ngữ](GLOSSARY.md).
- [Quy chuẩn phân tích/vẽ UML](docs/04-standards/use-case-modeling.md) và [bản đồ docs](docs/README.md).

Mô hình sản phẩm mục tiêu đã được xác nhận; không đồng nghĩa mọi chức năng đã được triển khai.
Đối chiếu code và giới hạn mô phỏng theo CONTEXT trước khi dùng cho tích hợp hoặc vận hành.
