<p align="center">
  <a href="README.md">English</a> | <a href="README.vi.md">Tiếng Việt</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/customer-web/public/brand/cinoragent-mark.svg">
    <img src="docs/04-standards/assets/cinoragent/cinoragent-mark-black.svg" alt="" width="64" height="64">
  </picture>
</p>

<h1 align="center">CINORAGENT</h1>

<p align="center"><strong>Từ khám phá phim đến chỗ ngồi bạn muốn.</strong></p>

<p align="center">Nền tảng đặt vé cho một đơn vị hoặc chuỗi rạp, với Customer Web và trợ lý Buaa AI.</p>

<p align="center">
  <a href="#giao-diện-sản-phẩm">Xem giao diện</a> · <a href="#chạy-thử-nhanh">Chạy thử</a> · <a href="#kiến-trúc-hệ-thống">Kiến trúc</a> · <a href="#phát-triển-và-tài-liệu">Tài liệu</a>
</p>

## Giao diện sản phẩm

![Trang chủ Customer Web của Cinoragent với thanh điều hướng chung và phim nổi bật](docs/01-overview/assets/customer-web-home.jpg)

Ảnh Trang chủ Customer Web chụp từ bản chạy local với dữ liệu phim mẫu.

## Tổng quan

Cinoragent tập trung khám phá phim, tra cứu rạp, tìm suất chiếu và đặt vé trong một trải nghiệm. Buaa AI được thiết kế để giúp người xem thu hẹp lựa chọn và đề xuất đặt vé. Khách hàng xác nhận thao tác, còn Cinema Core là nguồn thẩm quyền được chỉ định cho tình trạng ghế, thanh toán và phát hành vé. [Phạm vi sản phẩm](PROJECT-OVERVIEW.md) · [Mô hình sản phẩm](docs/03-product/use-cases.md)

## Tính năng chính

- **Đã triển khai:** Customer Web thích ứng với kích thước màn hình, có khám phá phim và chi tiết rạp từ dữ liệu mẫu. Web và Identity Service hỗ trợ đăng ký, đăng nhập bằng email hoặc số điện thoại Việt Nam và quản lý phiên.
- **Mô phỏng:** Buaa AI dùng quy tắc phía trình duyệt và dữ liệu mẫu. Giữ ghế, đơn hàng, thanh toán và vé QR dùng bộ điều hợp lưu trong bộ nhớ của Web.
- **Dự kiến:** Agent Service dùng mô hình ngôn ngữ, giao dịch thật qua Cinema Core, email giao dịch, Customer Mobile và Organizer Web, Mobile.

## Chạy thử nhanh

Chạy lệnh từ thư mục gốc của kho mã. Công cụ Node.js cục bộ cần Node.js `>=24.19.0 <25` và npm `>=11`.

### Chỉ chạy Customer Web

```bash
npm ci
npm run dev --workspace=apps/customer-web
```

Mở `http://localhost:3000` để xem các trang công khai. Đăng nhập và đăng ký cần Identity Service.

### Docker Compose kèm Identity

Dùng Docker và Compose v2 để chạy Customer Web, Identity Service, PostgreSQL và Redis với tài khoản thử mẫu.

```bash
docker compose -f docker-compose.dev.yml --profile seed up --build
```

Mở `http://localhost:3000`. Bộ dịch vụ phát triển mở các cổng cơ sở dữ liệu và Redis trên máy chủ. Xem [hướng dẫn chạy cục bộ](docs/07-guides/local-auth-and-docker.md) để cấu hình mạng, dùng tài khoản thử và dừng dịch vụ.

## Trạng thái phát triển

| Phạm vi | Trạng thái | Chi tiết |
| --- | --- | --- |
| Customer Web và Identity | Đã triển khai | Giao diện công khai, đăng ký, đăng nhập và phiên. Danh mục công khai dùng dữ liệu mẫu. |
| Đặt vé, thanh toán và vé QR | Mô phỏng | Bộ điều hợp đặt vé trong bộ nhớ và xác nhận thanh toán cho luồng chạy local. |
| Buaa AI | Mô phỏng | Bản thử hội thoại theo quy tắc trên Customer Web. |
| Khôi phục mật khẩu | Đang phát triển | Đã có đặc tả và kế hoạch dự thảo. Màn hình hiện thông báo khôi phục chưa khả dụng. |
| Xác minh email, giao dịch thật và các ứng dụng khác | Dự kiến | Gửi email, runtime độc lập cho Cinema Core và Agent, Customer Mobile, Organizer Web và Organizer Mobile. |

Xem [hiện trạng dự án](CONTEXT.md) và [đặc tả khôi phục mật khẩu](docs/05-specs/008-password-recovery/spec.md) để biết chi tiết.

## Kiến trúc hệ thống

### Kiến trúc hiện tại

```mermaid
flowchart TD
    Browser["Customer Web"]
    Browser --> BFF["Next.js Route Handlers"]
    Browser -.-> Chat["Buaa · Client-side demo"]
    BFF --> Identity["Identity Service"]
    BFF -.-> Adapters["Fixtures and in-memory adapters"]
    Identity --> Postgres[("PostgreSQL")]
    Identity --> Redis[("Redis")]
```

Lớp backend phục vụ frontend (BFF) của Next.js xác minh phiên phía máy chủ trước các thao tác đặt vé thuộc quyền khách hàng. Identity lưu dữ liệu tài khoản và phiên trong PostgreSQL, đồng thời dùng Redis để giới hạn tần suất. Trạng thái đặt vé nằm trong bộ nhớ tiến trình Web.

### Kiến trúc đích

```mermaid
flowchart TD
    Apps["Customer Web / Mobile · Organizer Web / Mobile"]
    Apps --> Core["Cinema Core"]
    Apps --> Agent["Agent"]
    Apps --> Identity["Identity & Access"]
    Apps --> Catalog["Catalog"]
    Apps --> Community["Community"]
    Apps --> Reporting["Reporting"]
    Agent -->|"Read / query"| Core
    Core -.-> Notification["Notification"]
    Identity -.-> Notification
    Core -.-> Reporting
```

Kiến trúc đích gồm bốn ứng dụng và bảy dịch vụ nghiệp vụ. Cinema Core sở hữu giao dịch. Agent truy vấn và đề xuất thao tác, còn ứng dụng hoặc BFF gửi lệnh đã được khách xác nhận dưới danh tính của khách đó. Sơ đồ thể hiện một số kết nối chính giữa các dịch vụ. [Thiết kế dịch vụ đích](docs/05-specs/004-service-decomposition/spec.md)

**Trọng tâm kỹ thuật.** Mã hiện tại xử lý đăng ký nguyên tử với transactional outbox, giới hạn tần suất thao tác tài khoản và xác minh quyền sở hữu phía máy chủ trên các route BFF được bảo vệ. Thiết kế đích quy định thời hạn giữ ghế, đối soát thanh toán và phát hành vé có thể xác minh. [Đặc tả đăng ký](docs/05-specs/007-customer-registration/spec.md) · [Đặc tả BFF](docs/05-specs/002-web-bff-routes/spec.md) · [Ranh giới giao dịch](docs/05-specs/004-service-decomposition/spec.md#5-luồng-kiến-trúc-quan-trọng)

## Công nghệ

| Lớp | Đang sử dụng | Đã chọn cho kiến trúc đích |
| --- | --- | --- |
| Ứng dụng | Next.js App Router, React, TypeScript, CSS Modules | React Native và Expo Router cho mobile. React, Vite và TanStack Router cho Organizer Web. |
| Định danh và dữ liệu | Node.js, Better Auth, Drizzle ORM, PostgreSQL, Redis | NestJS và Fastify cho Cinema Core. Debezium và Kafka cho một số luồng sự kiện. |
| Agent và email | Quy tắc phía trình duyệt và dữ liệu mẫu trong Customer Web | Python, FastAPI, LangGraph và Cloudflare Workers AI cho Agent. Resend cho email giao dịch. |
| Hợp đồng và công cụ | Zod, npm workspaces, Docker Compose, GitHub Actions | Xem [danh mục ADR](docs/06-decisions/README.md) để biết quyết định và phạm vi áp dụng. |

## Phát triển và tài liệu

- `apps/` chứa Customer Web và tài liệu định hướng cho các ứng dụng khác.
- `services/` chứa Identity Service và tài liệu trách nhiệm của các dịch vụ khác.
- `packages/` chứa hợp đồng, token thiết kế, UI và logic dùng chung.
- `docs/` chứa kiến trúc, mô hình sản phẩm, đặc tả, quyết định và hướng dẫn.

| Lệnh | Mục đích |
| --- | --- |
| `npm run test:all` | Chạy kiểm thử hợp đồng và Customer Web. |
| `npm run test:identity:unit` | Chạy kiểm thử đơn vị và ranh giới HTTP của Identity. |
| `npm run test:identity` | Chạy bộ kiểm thử Identity, gồm tích hợp PostgreSQL và Redis qua Testcontainers. Cần Docker. |
| `npm run typecheck` / `npm run build` | Kiểm tra kiểu cho các workspace TypeScript và build Customer Web. |
| `npm run test:e2e --workspace=apps/customer-web` | Chạy Playwright với Web đang hoạt động. Xem hướng dẫn chạy cục bộ để chuẩn bị trình duyệt và Identity. |

[GitHub Actions CI](.github/workflows/ci.yml) chạy kiểm thử, kiểm kiểu, build Customer Web, tích hợp Identity, kiểm tra Docker và tài liệu khi mở PR vào `main` hoặc push lên `main`. Playwright Web chạy riêng. Triển khai tự động nằm ngoài quy trình này.

[Bản đồ tài liệu](docs/README.md) · [Hệ thống thiết kế](DESIGN.md) · [Chuẩn chuyển động](docs/04-standards/motion-design.md) · [Công cụ phát triển](docs/07-guides/development-tools.md)

## Lộ trình và giấy phép

Theo dõi tiến độ tại [GitHub Issues](https://github.com/NhiBuaa/movie-booking-agent/issues) và xem phạm vi từng tính năng trong [danh mục đặc tả](docs/05-specs/README.md). Kho mã hiện chưa có tệp giấy phép cấp dự án.
