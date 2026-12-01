# Implementation Plan: Customer Email Verification (A-02)

**Branch**: `feat/email-verification` | **Date**: `2026-11-30` | **Spec**: [spec.md](./spec.md)  
**Input**: Feature specification from `docs/05-specs/009-email-verification/spec.md`

## Summary

Triển khai trọn vẹn tính năng **A-02 — Xác minh email** cho **Customer Web** (đợt 1; giữ đặc tả sẵn sàng cho Customer Mobile đợt 2) trên nền tảng **Identity Service**, **Notification Service**, chuỗi **Transactional Outbox → Debezium PostgreSQL CDC → Apache Kafka KRaft**, tích hợp email thật **Resend** (`dev`/`prd`, cô lập không gửi thư thật trong CI theo `OBS-06`) và giao diện Ferrari Dark Cinema (`DESIGN.md` / `motion-design.md`). Bảo đảm chặt chẽ: OTP 6 chữ số hiệu lực 15 phút, khóa cứng tại lần sai thứ 5 (`REVOKED`), một mốc `SUPERSEDED` chung tách khỏi delivery retry Claim Check (`TECH-PROP-03`), chỉ cho phép tài khoản `ACTIVE`, chống dò Anti-enumeration trên toàn bộ điểm chạm công khai, phân tách phiên sau xác minh (`3.1A`), lưu bền kiểm toán nguồn `NFR-SEC-02` Phương án A và chuẩn trợ năng WCAG 2.2 A/AA ở 320 CSS px & 200% zoom.

## Technical Context

**Language/Version**: TypeScript `6.0.3` / Node.js `24.19.0-slim` (Native TS type stripping cho `services/*`, ESM + Next.js 16 App Router cho `apps/customer-web`)  
**Primary Dependencies**: Zod `4.6.7` (`@platform/contracts`), Drizzle ORM + `pg` (`identity-service`, `notification-service`), `ioredis`, `better-auth` (tương thích phiên), `kafkajs`, `resend` (`Resend` Node SDK + Svix webhook verification), React 19 / Next.js 16 (`lucide-react`, CSS Modules)  
**Storage**: PostgreSQL 16 (`postgres` với `wal_level=logical` + `identity_outbox_pub`; `notification-db` tách biệt hoàn toàn không chứa PII), Redis (Lua atomic rate limits + cooldown fail-closed)  
**Event Streaming / CDC**: Apache Kafka KRaft (`apache/kafka:3.9.0`), Debezium Connect (`quay.io/debezium/connect:3.0`) với `io.debezium.transforms.outbox.EventRouter`  
**Testing**: Vitest `5.1.2`, Testcontainers (`@testcontainers/postgresql`, `@testcontainers/redis`, Docker Kafka/CDC/HTTP integration), Node `node:test`, Playwright + `@axe-core/playwright`  
**Target Platform**: Customer Web (Desktop & Mobile Browser — đợt 1); Linux Node containers (`identity-service:4010`, `notification-service:4020`)  
**Project Type**: Monorepo (Workspace Packages + Microservices + Next.js BFF Web App)  
**Performance Goals**: Độ trễ cân đối trên điểm chạm công khai chống dò thời gian phản hồi; giao nhận Outbox -> Resend < 5 giây khi khỏe  
**Constraints**: `0` byte email/OTP rõ trên Outbox/Kafka/Notification DB/logs/URL/DLQ; fail-closed khi thiếu Redis hoặc lưu bền audit nguồn thất bại; `0` gửi email thật ra internet trong CI (`OBS-06`); không hộp thư giả lập Mailpit/MailHog trong Compose  
**Scale/Scope**: Full A-02 end-to-end backend + CDC + notification + Customer Web (`/auth/register`, `/auth/verify-email`, `/profile`, `/booking/*` gate)

## Constitution Check

*GATE: Evaluated against `.specify/memory/constitution.md` (v2.0.1).*

1. **Authoritative Service Ownership (Principle I):** Identity Service giữ thẩm quyền `emailVerified`, OTP challenges, `emailVersion` và encrypted Claim Check payloads; Notification Service quản lý vòng đời gửi thư; Client Web & BFF không tự ghi nhận trạng thái xác minh cục bộ. **PASS.**
2. **Security, Anti-Enumeration & Conversational Safety (Principle II):** Public request/resend có cùng bước tiếp nhận bền vững cho 6 ca. Public verify giữ xử lý đồng bộ và kiểm riêng độ trễ của 11 ca từ chối. Cả hai giữ quy tắc fail-closed và audit nguồn. Claim Check `TECH-PROP-03` bảo vệ PII.
3. **Shared Contracts (`@platform/contracts`, Principle III):** Toàn bộ schema OTP, error codes (`EMAIL_VERIFICATION_REJECTED`, `USER_MISMATCH`, `SERVICE_DEGRADED`, v.v.) và Claim Check nội bộ xuất từ `packages/contracts`. **PASS.**
4. **Ferrari Dark Cinema & Motion Standards (Principle IV):** Tuân thủ `DESIGN.md` (`#000000`/`#181818`/`#303030`/`#DA291C`, `0px` sharp corners), `S31` `AuthStageFrame`, `motion-design.md#L259` (`data-sakuga-button` không dùng `done()` trên nút gửi lại), mục tiêu WCAG 2.2 A/AA. Playwright/axe kiểm tra reflow 320 CSS px. Kiểm trình đọc màn hình và thu phóng trình duyệt 200% thuộc nghiệm thu thủ công.
5. **Verification Discipline (Principle V):** Có đủ unit tests, Testcontainers PostgreSQL/Redis/Kafka, Resend SDK nối đích HTTP cục bộ, smoke CDC trong CI, Playwright E2E + `@axe-core/playwright`, Docker Compose validation và `check-kit.ps1`. **PASS.**

*Post-Design Re-Check:* Mọi thiết kế trong `data-model.md`, `contracts/` và `research.md` giữ nguyên tuân thủ tuyệt đối các bất biến trên; không phát sinh vi phạm cần xin miễn trừ.

## Project Structure

### Documentation (this feature)

```text
docs/05-specs/009-email-verification/
├── spec.md                              # Đặc tả nghiệp vụ A-02 (Web + Mobile)
├── sources.md                           # Đối chiếu nguồn và quyết định đã chốt
├── plan.md                              # File này
├── research.md                          # Nghiên cứu SDK, Debezium, bảo mật OTP & UI
├── data-model.md                        # Schema Identity DB, Notification DB & máy trạng thái
├── quickstart.md                        # Hướng dẫn cấu hình env thật, Compose & test
├── checklists/
│   └── requirements.md                  # Bảng kiểm chất lượng đặc tả
├── contracts/
│   ├── email-verification.contract.ts   # Shared Zod 4 contract draft
│   └── endpoints.md                     # HTTP BFF, Identity internal & Webhook specs
└── tasks.md                             # Phân rã công việc ($speckit-tasks)
```

### Source Code (repository root)

```text
packages/contracts/src/auth/
├── email-verification.ts                # Shared Zod 4 schemas, error codes, OTP normalizers
└── index.ts                             # Re-export email-verification contracts

services/identity-service/
├── drizzle/0004_email_verification_a02.sql  # users, challenges, Claim Check, audit outbox
├── drizzle/0005_outbox_pub_and_retention.sql # Publication chỉ INSERT và chỉ notification
├── drizzle/0006_public_verification_request_receipts.sql
├── src/
│   ├── config.ts                        # OTP_HMAC_SECRET, CLAIM_CHECK_ENCRYPTION_KEY, cooldown/quotas
│   ├── db/schema.ts                     # Drizzle schema extensions
│   ├── http-boundary.ts                 # Allowlist routes cho verification + internal claim-check
│   ├── verification-crypto.ts           # CSPRNG 6-digit OTP, HMAC-SHA256 verify, AES-256-GCM Claim Check
│   ├── verification-limiter.ts          # Fail-closed Redis Lua quota & cooldown rate limiter
│   ├── verification-request-intake.ts   # Tiếp nhận mã hóa và phát hành OTP nền
│   ├── audit-relay.ts                   # Chuyển tiếp audit và dọn dữ liệu hết hạn
│   ├── routes/register-customer.ts      # Phát hành OTP A-02 + Claim Check + Outbox khi tạo mới (A-01 -> A-02)
│   └── routes/email-verification.ts     # Public request, authenticated send, verify OTP, claim-check consume
└── tests/
    ├── email-verification-unit.test.ts
    └── email-verification.integration.test.ts

services/notification-service/           # Dịch vụ mới (thay thế placeholder README)
├── package.json
├── Dockerfile
├── tsconfig.json
├── drizzle.config.ts
├── drizzle/                             # 0000–0003: khởi tạo, hardening, webhook và đối soát
└── src/
    ├── config.ts                        # RESEND_*, KAFKA_*, IDENTITY_INTERNAL_URL, CLAIM_CHECK_SERVICE_KEY
    ├── db/schema.ts                     # inbox_consumer_dedupes, email_dispatch_intents, email_delivery_attempts, webhook_events
    ├── db/client.ts & db/migrate.ts
    ├── providers/resend-client.ts       # Wrapper Resend SDK + Svix webhook verify (no-PII logging)
    ├── claim-check-client.ts            # Gọi Identity mỗi lượt gửi với X-Claim-Check-Key và X-Service-Id
    ├── kafka-consumer.ts                # KafkaJS consumer topic outbox.event.notification -> idempotent DB
    ├── worker.ts                        # Lease + CAS worker loop (`R2-N03`), retries, EXHAUSTED alert
    ├── alert-relay.ts                   # Chuyển tiếp cảnh báo vận hành từ hàng chờ bền
    ├── server.ts                        # Health + POST /api/v1/notifications/webhooks/resend
    └── runtime.ts                       # Startup migrations + HTTP + Kafka + worker lifecycle

infra/
└── debezium/
    ├── identity-outbox-connector.json   # EventRouter, snapshot chỉ chứa sự kiện notification
    ├── register-connectors.mjs          # Bootstrap connector, kiểm trạng thái task
    └── provision-identity-cdc.sql        # Vai trò replication riêng
docker-compose.dev.yml                   # Postgres wal_level=logical, Kafka KRaft, Debezium Connect, notification-db, notification-service (NO Mailpit)
docker-compose.prod.yml                  # Tương tự cho prd với restart policy & env bắt buộc
.env.dev.example & .env.prod.example     # Khai báo env cho Resend, Kafka, Claim Check, HMAC

apps/customer-web/
├── src/
│   ├── server/
│   │   ├── identity-client.ts           # Proxy calls + forward session cookies & client IP
│   │   └── verification-bff.ts          # Xử lý dual-mode unauthenticated / authenticated + 0 Set-Cookie
│   ├── app/
│   │   ├── api/auth/verification/request/route.ts
│   │   ├── api/auth/verification/send/route.ts
│   │   ├── api/auth/verification/verify/route.ts
│   │   └── (cinema)/auth/verify-email/page.tsx
│   ├── lib/auth-client.ts               # requestVerification, sendAuthenticatedVerification, verifyEmailOtp
│   └── features/
│       ├── auth/components/
│       │   ├── VerifyEmailView.tsx      # 6 ô OTP S31, paste 0-leading, 320px/200%, a11y
│       │   ├── RegisterView.tsx         # Mở resendCapability thật ('available'|'cooldown') + link verify
│       │   └── RegistrationSuccessView.tsx
│       ├── profile/components/ProfileView.tsx   # Nút Gửi mã xác minh & điều hướng /auth/verify-email
│       └── booking/components/SeatSelectionView.tsx # Chặn/hướng dẫn khi EMAIL_VERIFICATION_REQUIRED
└── tests/
    ├── verification-bff.test.ts
    ├── verify-email-view.test.tsx
    └── (update) register-view.test.tsx, auth-profile.test.tsx
# Playwright + Axe: apps/customer-web/e2e/email-verification.e2e.spec.ts
```

## Phase & Verification Gates

1. **Contracts Foundation:** Viết `@platform/contracts` `email-verification.ts` + unit tests trước khi viết service/BFF.
2. **Identity Service Domain & Schema:** Migrations `0004`–`0006`, crypto + fail-closed limiter + `email-verification.ts` + hook `A-01 -> A-02`; kiểm chứng bằng Vitest + Testcontainers (`postgres`, `redis`) cho 6 ca request parity, 11 ca reject parity, ngưỡng 5 lần sai đồng thời, `A-04 emailVersion`, `NFR-SEC-02` Option A rollback khi lỗi audit nguồn vs collector down.
3. **Notification Service & Debezium/Kafka Pipeline:** Xây dựng `notification-service` + migration + unit/integration test (`resend` SDK nối local test HTTP endpoint + Svix webhook test + `kafka` / CDC verification) chứng minh `0` byte PII trên Kafka/DB/logs.
4. **Docker Topology & Env:** Cập nhật `docker-compose.dev.yml`, `docker-compose.prod.yml`, `infra/debezium/`, `.env.*.example` (không Mailpit); kiểm `docker compose config`.
5. **Customer Web & E2E/A11y:** Tạo `/auth/verify-email`, 3 route BFF, cập nhật `RegisterView`, `ProfileView`, `SeatSelectionView`; kiểm `npm test`, `npm run typecheck`, `npm run build`, Playwright E2E + `@axe-core/playwright` tại `320 CSS px` & `200%` zoom.

### Tiếp nhận gửi lại công khai và TLS nội bộ

- **Gửi lại mã công khai.** Áp migration Identity trước khi bật xử lý nền. Ghi một yêu cầu mã hóa trong PostgreSQL của Identity sau khi kiểm cú pháp và quota, rồi phản hồi. Tác vụ nền xét điều kiện trên dữ liệu đã khóa và dùng chung giao dịch phát hành OTP, audit, Claim Check và Outbox. Kiểm phản hồi khi tác vụ nền tạm dừng, hai yêu cầu cùng tài khoản, lỗi ghi, retry và dọn bản ghi hết hạn.
- **Nhập OTP.** Giữ một yêu cầu đồng bộ. Khi lỗi chỉ nằm ở audit từ chối, vẫn phải bảo toàn việc đếm và vô hiệu lần sai thứ năm. Khi không xác nhận được ghi bền bộ đếm, trả `503`. Identity áp ngưỡng phản hồi mặc định 100 ms cho xác minh công khai, tránh khóa dùng chung khi email không tồn tại và trả kết nối sau giao dịch trước khi chờ. Đo riêng 11 ca từ chối ở tải tuần tự và đồng thời theo [quickstart](quickstart.md).
- **TLS-B.** Identity trực tiếp phục vụ HTTPS nội bộ trong production. Web và Notification dùng cùng tên máy chủ, xác minh chứng thư bằng CA nội bộ do Ops phân phối. Kiểm luồng Web, Claim Check và healthcheck với CA đúng, rồi kiểm từ chối với CA hoặc tên máy chủ sai.
