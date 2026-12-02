# @platform/contracts

Nguồn thẩm quyền duy nhất (Single Source of Truth) cho các kiểu dữ liệu, DTOs, Enums và Hợp đồng giao tiếp API dùng chung trong Monorepo Movie Booking Platform:
- `apps/customer-web` (Web Client Next.js 16 — đã tích hợp `A-03` & Wave 1 `A-05`/`008`)
- `services/identity-service` (Identity & Access — đã tích hợp `A-03` & Wave 1 `A-05`/`008`)
- `services/notification-service`, `services/cinema-core`, `services/edge-signer`, `services/agent-service` (đã tích hợp phần hợp đồng/kiểm thử Wave 1 `008`: Notification Claim Check/webhook, Core revocation projection/guard, Edge IP signer, Pydantic v2 schema `008`; chưa có Core booking handlers `R5` hay Agent runtime)
- `apps/customer-mobile`, `apps/organizer-web`, `apps/organizer-mobile`, `services/catalog-service`, `services/community-service`, `services/reporting-service` (hiện mới có tài liệu định vị / chưa tích hợp runtime).

Chỉ hợp đồng giao tiếp công khai dùng chung thuộc package này: DTO, schema xác thực biên, định danh và sự kiện theo chủ sở hữu.
Mô hình nghiệp vụ nội bộ, ORM/schema lưu trữ (`services/identity-service/src/db/schema.ts`) và migration giữ riêng trong từng service.

**Ranh giới hiện trạng/mục tiêu:** Thư viện này sở hữu hợp đồng code hiện hành, không sở hữu chính sách sản phẩm ([mô hình use case](../../docs/03-product/use-cases.md) và [đặc tả nghiệp vụ](../../docs/05-specs/domain-context.md)).
- Hợp đồng Auth A-03 đã chuyển sang schema **Zod 4** tại [`src/auth/schemas.ts`](src/auth/schemas.ts) (`AccountStatus`, `SessionMode`, `LogoutState`, `AuthErrorCode`, `LoginIdentifierRequestSchema`, `LoginEmailRequestSchema`, `AuthSnapshotSchema`, cùng `VIETNAMESE_PHONE_REGEX`, `CANONICAL_VN_PHONE_REGEX`, `normalizePhoneNumber`, `parseLoginIdentifier`, `parseLoginIdentifierRequestInput`). Hợp đồng **A-05 (`008-password-recovery`)** cũng dùng **Zod 4** tại [`src/auth/password-recovery.ts`](src/auth/password-recovery.ts) (4 tuyến OTP, dedup `24h`, verify intake states, Core sync health 4 điều kiện + `/since` query + `authorize-core-action`, MAC/IP canonical helpers, BFF dispatchers & fixtures), xuất JSON Schema Draft-07 sang [`generated/password-recovery.schemas.json`](generated/password-recovery.schemas.json) qua [`scripts/export-password-recovery-schemas.ts`](scripts/export-password-recovery-schemas.ts) và ánh xạ Pydantic v2 tại [`services/agent-service/src/schemas/password_recovery.py`](../../services/agent-service/src/schemas/password_recovery.py). Các interface cũ trong [`src/auth/types.ts`](src/auth/types.ts) được giữ lại cho phần chưa migrate ngoài A-03/A-05.
- `CreateHoldRequest`, `ReleaseHoldRequest` ([`src/inventory/types.ts`](src/inventory/types.ts)) và `CreateOrderRequest` ([`src/orders/types.ts`](src/orders/types.ts)) đã loại bỏ trường `userEmail`; chủ sở hữu hold/đơn được xác định phía máy chủ từ `AuthContext`.
- Ba giá trị role hiện có (`CUSTOMER`, `CINEMA_STAFF`, `ORGANIZER_ADMIN`) vẫn chưa ánh xạ đầy đủ vai trò vận hành mục tiêu; pipeline xuất JSON Schema / kiểm chứng Pydantic v2 theo [ADR-0014](../../docs/06-decisions/0014-zod-json-schema-and-pydantic-contracts.md) đã chạy cho nhóm hợp đồng `008-password-recovery`, còn các nhóm domain DTO khác chưa migrate.

---

## 1. Cấu trúc Module

```text
packages/contracts/
├── generated/
│   └── password-recovery.schemas.json # JSON Schema Draft-07 xuất từ Zod 4 cho A-05 (008)
├── scripts/
│   └── export-password-recovery-schemas.ts
├── src/
│   ├── index.ts                  # Central barrel export
│   ├── common/                   # Enums (as const), Generic API Response, Pagination
│   ├── auth/                     # schemas.ts (A-03), password-recovery.ts (A-05/008) + legacy types.ts
│   ├── movies/                   # Movie metadata, Cast, Formats, Organizer CRUD DTOs
│   ├── cinemas/                  # Cinemas, Auditoriums, Seat layouts
│   ├── showtimes/                # Showtime slots, Schedules, Collision check DTOs
│   ├── inventory/                # Live SeatMap, Hold DTOs (owner từ AuthContext)
│   ├── orders/                   # Orders, Combos, Vouchers, Payment intents, Webhook verification
│   ├── tickets/                  # E-Tickets, Cryptographic QR Payload (HMAC-SHA256), Door Scanner
│   └── agent/                    # AI Agent tool calling interface (cần hòa giải thêm khi tách Agent)
└── tests/
    ├── contracts.test.ts                # Suite node:test hiện hành
    ├── auth-contracts.test.ts           # Suite Vitest kiểm chứng Zod 4 schemas A-03
    └── password-recovery.contract.test.ts # Suite Vitest kiểm chứng hợp đồng A-05 (008)
```

---

## 2. Tiêu chuẩn Kỹ thuật

- **Node.js ESM & Type Stripping**: Tương thích cờ `erasableSyntaxOnly: true` (Node 24 / TypeScript 6). Dùng `as const` object constants thay cho `enum` cũ.
- **Dependencies**: Khai báo `zod` (`4.6.7`) cho schema biên A-03/A-05 và `vitest` (`5.1.2`) cho kiểm thử schema. Các domain DTO khác chưa chuyển sang Zod vẫn là TypeScript interfaces thuần.
- **Type Safety**: TypeScript, Vitest và bộ kiểm Pydantic v2 tương đương (`pytest` tại `services/agent-service/tests/test_password_recovery_schemas.py`) kiểm chứng hợp đồng `008`; khi mở rộng sang các domain DTO khác của Python Agent tiếp tục áp dụng cùng pipeline JSON Schema.

---

## 3. Chạy kiểm thử

```bash
# Kiểm tra riêng thư viện contracts (gồm node:test và Vitest)
npm run test:contracts

# Kiểm tra TypeScript types
npm run typecheck --workspace=@platform/contracts
```
