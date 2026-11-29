# @platform/contracts

Nguồn thẩm quyền duy nhất (Single Source of Truth) cho các kiểu dữ liệu, DTOs, Enums và Hợp đồng giao tiếp API dùng chung trong Monorepo Movie Booking Platform:
- `apps/customer-web` (Web Client Next.js 16 — đã tích hợp)
- `services/identity-service` (Identity & Access — đã tích hợp phần A-03)
- `apps/customer-mobile`, `apps/organizer-web`, `apps/organizer-mobile`, `services/cinema-core`, `services/agent-service`, `services/catalog-service`, `services/notification-service`, `services/community-service`, `services/reporting-service` (hiện mới có tài liệu định vị / chưa tích hợp runtime).

Chỉ hợp đồng giao tiếp công khai dùng chung thuộc package này: DTO, schema xác thực biên, định danh và sự kiện theo chủ sở hữu.
Mô hình nghiệp vụ nội bộ, ORM/schema lưu trữ (`services/identity-service/src/db/schema.ts`) và migration giữ riêng trong từng service.

**Ranh giới hiện trạng/mục tiêu:** Thư viện này sở hữu hợp đồng code hiện hành, không sở hữu chính sách sản phẩm ([mô hình use case](../../docs/03-product/use-cases.md) và [đặc tả nghiệp vụ](../../docs/05-specs/domain-context.md)).
- Hợp đồng Auth A-03 đã chuyển sang schema **Zod 4** tại [`src/auth/schemas.ts`](src/auth/schemas.ts) (`AccountStatus`, `SessionMode`, `LogoutState`, `AuthErrorCode`, `LoginIdentifierRequestSchema`, `LoginEmailRequestSchema`, `AuthSnapshotSchema`, cùng `VIETNAMESE_PHONE_REGEX`, `CANONICAL_VN_PHONE_REGEX`, `normalizePhoneNumber`, `parseLoginIdentifier`, `parseLoginIdentifierRequestInput`). Các interface cũ trong [`src/auth/types.ts`](src/auth/types.ts) (gồm `AuthSessionDto`, `LoginRequest`, `RegisterRequest`) được giữ lại tạm thời cho các phần chưa migrate ngoài phạm vi A-03; không dùng `AuthSessionDto` để cấp token ra ngoài Web JS ở A-03.
- `CreateHoldRequest`, `ReleaseHoldRequest` ([`src/inventory/types.ts`](src/inventory/types.ts)) và `CreateOrderRequest` ([`src/orders/types.ts`](src/orders/types.ts)) đã loại bỏ trường `userEmail`; chủ sở hữu hold/đơn được xác định phía máy chủ từ `AuthContext`.
- Ba giá trị role hiện có (`CUSTOMER`, `CINEMA_STAFF`, `ORGANIZER_ADMIN`) vẫn chưa ánh xạ đầy đủ vai trò vận hành mục tiêu; pipeline xuất JSON Schema / sinh Pydantic v2 cho Python Agent theo [ADR-0014](../../docs/06-decisions/0014-zod-json-schema-and-pydantic-contracts.md) mới có Zod 4 ở nhóm hợp đồng A-03, chưa chạy codegen sang Pydantic.

---

## 1. Cấu trúc Module

```text
packages/contracts/
├── src/
│   ├── index.ts                  # Central barrel export
│   ├── common/                   # Enums (as const), Generic API Response, Pagination
│   ├── auth/                     # schemas.ts (Zod 4 A-03 boundary & AuthSnapshot) + legacy types.ts
│   ├── movies/                   # Movie metadata, Cast, Formats, Organizer CRUD DTOs
│   ├── cinemas/                  # Cinemas, Auditoriums, Seat layouts
│   ├── showtimes/                # Showtime slots, Schedules, Collision check DTOs
│   ├── inventory/                # Live SeatMap, Hold DTOs (owner từ AuthContext)
│   ├── orders/                   # Orders, Combos, Vouchers, Payment intents, Webhook verification
│   ├── tickets/                  # E-Tickets, Cryptographic QR Payload (HMAC-SHA256), Door Scanner
│   └── agent/                    # AI Agent tool calling interface (cần hòa giải thêm khi tách Agent)
└── tests/
    ├── contracts.test.ts         # Suite node:test hiện hành
    └── auth-contracts.test.ts    # Suite Vitest kiểm chứng Zod 4 schemas A-03
```

---

## 2. Tiêu chuẩn Kỹ thuật

- **Node.js ESM & Type Stripping**: Tương thích cờ `erasableSyntaxOnly: true` (Node 24 / TypeScript 6). Dùng `as const` object constants thay cho `enum` cũ.
- **Dependencies**: Khai báo `zod` (`4.6.7`) cho schema biên A-03 và `vitest` (`5.1.2`) cho kiểm thử schema. Các domain DTO khác chưa chuyển sang Zod vẫn là TypeScript interfaces thuần.
- **Type Safety**: TypeScript và Vitest kiểm chứng hợp đồng trong hệ sinh thái Node/TS; khi triển khai Python Agent Service cần bổ sung bước xuất JSON Schema + kiểm chứng tương thích Pydantic.

---

## 3. Chạy kiểm thử

```bash
# Kiểm tra riêng thư viện contracts (gồm node:test và Vitest)
npm run test:contracts

# Kiểm tra TypeScript types
npm run typecheck --workspace=@platform/contracts
```
