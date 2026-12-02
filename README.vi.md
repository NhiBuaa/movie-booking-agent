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

- **Đã triển khai:** Customer Web thích ứng với kích thước màn hình, có khám phá phim và chi tiết rạp từ dữ liệu mẫu. Web và Identity Service hỗ trợ đăng ký, xác minh email, đăng nhập bằng email hoặc số điện thoại Việt Nam và quản lý phiên.
- **Mô phỏng:** Buaa AI dùng quy tắc phía trình duyệt và dữ liệu mẫu. Giữ ghế, đơn hàng, thanh toán và vé QR dùng bộ điều hợp lưu trong bộ nhớ của Web.
- **Dự kiến:** Agent Service dùng mô hình ngôn ngữ, giao dịch thật qua Cinema Core, các luồng email giao dịch khác, Customer Mobile và Organizer Web, Mobile.

## Chạy thử nhanh

Chạy lệnh từ thư mục gốc của kho mã. Công cụ Node.js cục bộ cần Node.js `>=24.19.0 <25` và npm `>=11`.

### Chỉ chạy Customer Web

```bash
npm ci
npm run dev --workspace=apps/customer-web
```

Mở `http://localhost:3000` để xem các trang công khai. Đăng nhập và đăng ký cần Identity Service.

### Docker Compose kèm Identity

Dùng Docker và Compose v2 để chạy Customer Web, Identity và Notification cùng PostgreSQL, Redis, Debezium và Kafka. Profile `seed` tạo tài khoản thử mẫu.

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
| Xác minh email (A-02) | Đã triển khai Giai đoạn 1 | Customer Web và chuỗi gửi email qua Identity và Notification. Xem [hướng dẫn chạy và nghiệm thu](docs/05-specs/009-email-verification/quickstart.md). |
| Giao dịch thật và các ứng dụng khác | Dự kiến | Runtime độc lập cho Cinema Core và Agent, Customer Mobile, Organizer Web và Organizer Mobile. |

**Ví dụ trong mã hiện tại.** Identity ghi tài khoản khách hàng, quyền được gán và sự kiện `CUSTOMER_REGISTERED` vào outbox trong cùng một giao dịch PostgreSQL. Các route đặt vé được bảo vệ xác minh phiên và quyền sở hữu của khách hàng phía máy chủ. [Mã đăng ký](services/identity-service/src/routes/register-customer.ts) · [Đặc tả BFF](docs/05-specs/002-web-bff-routes/spec.md)

Xem [hiện trạng dự án](CONTEXT.md) và [đặc tả khôi phục mật khẩu](docs/05-specs/008-password-recovery/spec.md) để biết chi tiết.

## Kiến trúc hệ thống

### Kiến trúc đích

Kiến trúc đích kết nối bốn ứng dụng với bảy dịch vụ nghiệp vụ. Cinema Core sở hữu trạng thái ghế, giá, giữ chỗ, xác nhận thanh toán và phát hành vé. Quyền truy cập từng dịch vụ phụ thuộc vào ứng dụng và quyền của bên gọi. [Thiết kế dịch vụ đích](docs/05-specs/004-service-decomposition/spec.md)

```mermaid
flowchart TD
    Apps["Customer and Organizer apps / BFFs"]
    Apps -->|"Conversation"| Agent["Agent"]
    Apps -->|"Commands and queries"| Core["Cinema Core"]
    Apps -->|"Accounts and sessions"| Identity["Identity & Access"]
    Apps -->|"Film content"| Catalog["Catalog"]
    Apps -->|"Reviews and favorites"| Community["Community"]
    Apps -->|"Reports"| Reporting["Reporting"]
    Agent -->|"Authorized queries"| Core
    Core -.->|"Booking events"| Notification["Notification"]
    Identity -->|"Account email requests"| Notification
    Core -.->|"Operational data"| Reporting
```

**Đặt vé qua Buaa AI (luồng đích)**

1. Buaa AI truy vấn Cinema Core theo quyền của bên gọi và đề xuất phương án đặt vé.
2. Khách hàng xác nhận phương án. Ứng dụng hoặc backend phục vụ frontend (BFF) gửi lệnh đặt vé dưới danh tính khách hàng, kèm mã thao tác.
3. Cinema Core kiểm tra quyền và điều kiện đặt vé rồi trả kết quả có thẩm quyền. Ứng dụng hoặc BFF xác minh phản hồi trước khi hiển thị kết quả hoặc chuyển lại cho Buaa AI.

Thiết kế đích quy định thời hạn giữ ghế, đối soát thanh toán và phát hành vé có thể xác minh. [Luồng kiến trúc và ranh giới giao dịch](docs/05-specs/004-service-decomposition/spec.md#5-luồng-kiến-trúc-quan-trọng)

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
