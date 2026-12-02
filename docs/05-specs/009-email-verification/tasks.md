# Tasks: Customer Email Verification (A-02)

**Input**: Design documents from `docs/05-specs/009-email-verification/` (`spec.md`, `plan.md`, `research.md`, `data-model.md`, `contracts/*`, `quickstart.md`)  
**Phase Scope**: Giai đoạn 1 triển khai đầy đủ **Backend (`identity-service`, `notification-service`) + Debezium PostgreSQL CDC / Apache Kafka KRaft / Resend + `packages/contracts` + `apps/customer-web`**; **Customer Mobile (`apps/customer-mobile`)** nằm ở Giai đoạn 2 (đã chốt theo phương án `1A` khi chưa có scaffold app Mobile).

---

## Phase 1: Setup (Shared Infrastructure & Dependencies)

**Purpose**: Khởi tạo phụ thuộc workspace, scaffold dịch vụ mới `services/notification-service` và khai báo cấu hình môi trường an toàn.

- [x] T001 Cài đặt dependencies trong worktree `C:/Developer/Projects/movie-booking-agent-worktrees/feat-email-verification` (`npm ci`) và kiểm tra đường nền workspace packages.
- [x] T002 Tạo scaffold `services/notification-service/` (`package.json` gồm `resend`, `kafkajs`, `drizzle-orm`, `pg`, `@platform/contracts`; `tsconfig.json`, `vitest.config.ts`, `drizzle.config.ts`, `Dockerfile`) và thêm script `test:notification` trong `package.json` gốc.
- [x] T003 [P] Cập nhật mẫu biến môi trường `.env.dev.example` và `.env.prod.example` với `OTP_HMAC_SECRET`, `CLAIM_CHECK_ENCRYPTION_KEY`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `RESEND_WEBHOOK_SECRET`, `NOTIFICATION_DATABASE_URL`, `IDENTITY_INTERNAL_URL`, `KAFKA_BROKERS` (tuyệt đối không lưu khóa thật và không thêm Mailpit/MailHog).

---

## Phase 2: Foundational Contracts, Schemas, Migrations & Security Primitives

**Purpose**: Hạ tầng dùng chung bắt buộc hoàn thành trước mọi User Story.

- [x] T004 Xây dựng shared Zod 4 schemas, helper chuẩn hóa OTP/email (`EMAIL_VERIFICATION_OTP_REGEX`, `normalizeVerificationOtpInput`), mã lỗi & thông điệp chống rò thông tin trong `packages/contracts/src/auth/email-verification.ts`, export từ `packages/contracts/src/auth/index.ts`, và bổ sung unit test tại `packages/contracts/tests/email-verification-contracts.test.ts`.
- [x] T005 Cập nhật `services/identity-service/src/db/schema.ts` và tạo Drizzle SQL migration `services/identity-service/drizzle/0004_email_verification_a02.sql` (kèm `drizzle/meta/_journal.json` & `0004_snapshot.json`): thêm `users.email_version`, `users.email_verified_at`; tạo bảng `email_verification_challenges` (partial unique `idx_evc_one_pending_per_user`), `claim_check_payloads`, `audit_outbox_events`; tạo PostgreSQL Publication `identity_outbox_pub` lọc `WHERE (aggregate_type = 'notification')`.
- [x] T006 [P] Xây dựng schema CSDL Notification không chứa PII/OTP tại `services/notification-service/src/db/schema.ts`, `src/db/client.ts`, `src/db/migrate.ts` và migration `services/notification-service/drizzle/0000_crazy_jazinda.sql` (`inbox_consumer_dedupes`, `email_dispatch_intents`, `email_delivery_attempts`, `notification_webhook_events`).
- [x] T007 [P] Mở rộng `services/identity-service/src/config.ts` và `services/identity-service/src/http-boundary.ts` để cấu hình khóa HMAC/encryption Claim Check, tham số cooldown/quota fail-closed và mở allowlist route cho `/api/v1/identity/email-verification/{request,send-authenticated,verify}` và `/api/internal/claim-check/consume`.
- [x] T008 [P] Tạo `services/identity-service/src/verification-crypto.ts` (sinh OTP CSPRNG giữ số `0` đầu, băm HMAC-SHA256 kèm `emailVersion`, so khớp `timingSafeEqual`, mã hóa/giải mã AES-256-GCM Claim Check) và `services/identity-service/src/verification-limiter.ts` (Redis Lua atomic IP + identity quota + 60s cooldown + chế độ fail-closed).

**Checkpoint**: Contracts, DB migrations và lớp bảo mật nền sẵn sàng cho các luồng nghiệp vụ.

---

## Phase 3: User Story 1 & 3 Backend — Identity OTP Lifecycle, Anti-Enumeration & Audit (`US1`, `US3`)

**Goal**: Bảo đảm phát hành OTP `A-02` từ `A-01` & gửi lại, xác thực OTP nguyên tử 5 lần thử sai, đồng nhất tuyệt đối phản hồi công khai (6 ca request / 11 ca reject), lưu bền kiểm toán nguồn `NFR-SEC-02` Phương án A và giải mã Claim Check nội bộ.

**Independent Test**: Chạy Testcontainers PG/Redis integration tests xác nhận trọn vòng đời phát hành/xác thực, khóa cứng lần sai thứ 5 dưới đồng thời, `SUPERSEDED` đơn nhất, `A-04 emailVersion`, `ACTIVE`-only, `fail-closed` limiter và `NFR-SEC-02` rollback khi lỗi audit nguồn.

### Tests (Write First)

- [x] T009 [P] [US1] Viết unit tests cho crypto OTP/AES-GCM Claim Check và rate limiter fail-closed tại `services/identity-service/tests/email-verification-unit.test.ts`.
- [x] T010 [P] [US1] [US3] Viết Testcontainers PostgreSQL + Redis integration tests tại `services/identity-service/tests/email-verification.integration.test.ts` kiểm chứng: phát hành tự động từ `A-01` (và không phát hành khi đăng ký trùng), parity 6 ca gửi/gửi lại công khai, parity 11 ca từ chối công khai, lần sai thứ 5 chuyển `REVOKED` (tuần tự & song song), `SUPERSEDED` chung, vô hiệu khi đổi email `A-04`, chặn `LOCKED`/`PENDING_CLOSURE`/`DELETED`, lỗi Redis fail-closed `503`, `NFR-SEC-02` Option A rollback khi lỗi audit nguồn vs hoàn tất giữ hạn 30 ngày khi collector lỗi, và `POST /api/internal/claim-check/consume`.

### Implementation

- [x] T011 [US1] [US3] Tạo `services/identity-service/src/routes/email-verification.ts` gồm helper giao dịch phát hành OTP (khóa `pg_advisory_xact_lock`, `PENDING -> SUPERSEDED`, challenge mới, encrypted Claim Check, outbox `aggregate_type = 'notification'`, source `audit_outbox_events`) và các handler `/request`, `/send-authenticated`, `/verify`, `/api/internal/claim-check/consume`.
- [x] T012 [US1] Cập nhật `services/identity-service/src/routes/register-customer.ts` để phát hành OTP `A-02` ban đầu + Claim Check + notification outbox + audit trong cùng transaction chỉ khi tạo khách hàng mới (giữ nguyên toàn bộ test `register.integration.test.ts` hiện hành).
- [x] T013 [US1] [US2] [US3] Kết nối handler mới vào `services/identity-service/src/runtime.ts`, bảo đảm session `/get-session` phản ánh tức thì `emailVerified = true` sau khi xác thực thành công.

**Checkpoint**: Identity Service sẵn sàng và toàn bộ `test:identity:unit` + `test:identity` xanh.

---

## Phase 4: User Story 3 Pipeline — Kafka KRaft, Debezium CDC, Notification Service & Resend (`US3`)

**Goal**: Chuyển phát email OTP thật qua Resend thông qua chuỗi Outbox PostgreSQL -> Debezium CDC -> Apache Kafka KRaft -> Notification Consumer bảo đảm `0` byte PII/OTP trên hàng đợi, DB Notification và logs.

**Independent Test**: Bộ test `services/notification-service` dùng Resend SDK thật nối HTTP endpoint test `127.0.0.1` (`OBS-06`) + PostgreSQL/Kafka kiểm tra deduplication, `R2-N03` lease CAS, re-fetch Claim Check từng lượt retry, hủy ngay khi OTP hết hạn/thu hồi, xác thực chữ ký Svix raw body và kiểm chứng `0` byte PII/OTP trong DB/Kafka/logs.

### Tests

- [x] T014 [P] [US3] Viết unit & integration tests tại `services/notification-service/tests/notification-delivery.test.ts` và `services/notification-service/tests/notification-pipeline.integration.test.ts` kiểm tra Resend SDK HTTP (`Idempotency-Key`), xác thực chữ ký Svix raw-body, chống replay/nhảy lùi webhook, `inbox_consumer_dedupes`, `R2-N03` CAS fencing, re-fetch Claim Check mỗi lượt retry, `EXHAUSTED` alert và xác nhận `0` byte email/OTP trên Kafka/DB/logs.

### Implementation

- [x] T015 [P] [US3] Cài đặt `services/notification-service/src/config.ts`, `src/providers/resend-client.ts` (Resend SDK + Svix verify + dựng template email OTP tiếng Việt chuẩn Cinora chỉ trong RAM), và `src/claim-check-client.ts` (gọi `POST /api/internal/claim-check/consume`).
- [x] T016 [US3] Cài đặt `services/notification-service/src/kafka-consumer.ts` (KafkaJS manual commit + dedupe idempotent), `src/worker.ts` (vòng lặp lease + CAS `R2-N03`, backoff retry, hủy `CANCELLED` khi Claim Check từ chối, đánh dấu `EXHAUSTED` phát cảnh báo vận hành `BR-33`), `src/server.ts` (`/health`, `/api/v1/notifications/webhooks/resend` đọc raw body), và `src/runtime.ts`.
- [x] T017 [US3] Tạo cấu hình Debezium connector `infra/debezium/identity-outbox-connector.json` + script `infra/debezium/register-connectors.mjs` và cập nhật `docker-compose.dev.yml`, `docker-compose.prod.yml` bổ sung PostgreSQL `wal_level=logical`, `notification-db`, Apache Kafka KRaft, Debezium Connect, `debezium-init` và `notification-service` (không dùng hộp thư giả lập).

**Checkpoint**: Chuỗi sự kiện Outbox CDC -> Kafka -> Notification -> Resend chạy xuyên suốt và sạch PII.

---

## Phase 5: User Story 1, 2 & 4 Frontend — Customer Web BFF, `/auth/verify-email`, Registration Resend, Profile & Booking Gate (`US1`, `US2`, `US4`)

**Goal**: Cung cấp đầy đủ trải nghiệm Customer Web cho ngữ cảnh chưa đăng nhập & đã đăng nhập chuẩn Ferrari Dark Cinema (`DESIGN.md`), `motion-design.md` và WCAG 2.2 A/AA.

**Independent Test**: Unit/component tests (`verification-bff.test.ts`, `verify-email-view.test.tsx`, `register-view.test.tsx`, `auth-profile.test.tsx`) xanh sạch và thao tác trên trình duyệt thật hoạt động mượt cho cả unauthenticated flow, authenticated flow và booking gate.

### Tests

- [x] T018 [P] [US1] [US2] Viết unit/BFF route tests tại `apps/customer-web/tests/verification-bff.test.ts` kiểm tra `/api/auth/verification/request` (`0 Set-Cookie`), `/send` (khóa phiên `ACT-CUST`), `/verify` (tách `unauthenticated` vs `authenticated` + `USER_MISMATCH`) và `authClient`.
- [x] T019 [P] [US1] [US2] [US4] Viết component test `apps/customer-web/tests/verify-email-view.test.tsx` (dán 6 chữ số có số `0` đầu, Backspace/Arrows, trạng thái unauthenticated dẫn `/auth/login`, trạng thái authenticated làm mới phiên + quay lại `returnTo`) và cập nhật `apps/customer-web/tests/register-view.test.tsx`, `apps/customer-web/tests/auth-profile.test.tsx`.

### Implementation

- [x] T020 [US1] [US2] Tạo `apps/customer-web/src/server/verification-bff.ts`, 3 Next.js API routes `apps/customer-web/src/app/api/auth/verification/{request,send,verify}/route.ts`, và bổ sung hàm gọi API vào `apps/customer-web/src/lib/auth-client.ts` (cùng `ApiClientError` trong `apps/customer-web/src/lib/api-client.ts`).
- [x] T021 [US1] [US2] [US4] Tạo `apps/customer-web/src/features/auth/components/VerifyEmailView.tsx` (cụm 6 ô OTP trợ năng, khung `AuthStageFrame` `S31`, `auth.module.css` responsive 320px/200% zoom, đếm ngược tách khỏi `aria-live`, validate an toàn `returnTo`) và trang `apps/customer-web/src/app/(cinema)/auth/verify-email/page.tsx`.
- [x] T022 [US1] [US2] [US4] Cập nhật `RegisterView.tsx` & `RegistrationSuccessView.tsx` (bật `resendCapability` `'available' | 'cooldown'` gọi thật `/api/auth/verification/request`, giữ `data-sakuga-button` không dùng `done()`, thêm link tới `/auth/verify-email`), `ProfileView.tsx` (nút gửi mã & điều hướng `/auth/verify-email`) và `SeatSelectionView.tsx` (hiển thị hướng dẫn trực tiếp tới `/auth/verify-email?returnTo=...` khi chưa xác minh email hoặc gặp `403 EMAIL_VERIFICATION_REQUIRED` từ `/api/hold`).

**Checkpoint**: Toàn bộ luồng Web và BFF hoạt động hoàn chỉnh và đạt kiểm thử unit/component.

---

## Phase 6: Polish, Accessibility Audit, Documentation Sync & Verification (`US1`–`US4`)

**Purpose**: Kiểm chứng liên thông E2E, WCAG 2.2 A/AA, cấu hình Docker và đồng bộ mục lục đặc tả.

- [x] T023 Kiểm thử Playwright + `@axe-core/playwright` (`apps/customer-web/e2e/email-verification.e2e.spec.ts`) cho hành trình A-02, dán OTP có số `0` đầu, điều hướng bàn phím và reflow tại các viewport `1440`, `640` và `320 CSS px`. Nghiệm thu `SC-006` còn cần lượt kiểm riêng ở mức thu phóng thật `200%` và với trình đọc màn hình.
- [x] T024 Cập nhật bảng chỉ mục `docs/05-specs/README.md` cho `009-email-verification`; chạy `npm test`, `npm run test:identity:unit`, `npm run test:identity`, `npm run test:notification`, `npm run typecheck`, `npm run build`, `docker compose -f docker-compose.dev.yml config`, `docker compose -f docker-compose.prod.yml config`, `check-kit.ps1` và kiểm chứng trình duyệt trực tiếp. *(Ghi chú phạm vi: bộ kiểm thử xác nhận Resend SDK qua HTTP cục bộ theo `OBS-06`; chuyển phát vào hộp thư thật thuộc [bước nghiệm thu](quickstart.md#4-kiểm-chứng-trước-khi-nghiệm-thu)).*

---

## Phase 7: Customer Mobile (iOS/Android) — Giai đoạn 2 *(Hoãn triển khai theo quyết định `1A`)*

- [ ] T025 [US4] Triển khai luồng xác minh email native trên `apps/customer-mobile` (khi thư mục Mobile app được khởi tạo): đồng bộ vòng đời chuyển app Mail & đếm ngược theo thời gian thực, gợi ý bàn phím one-time code, và kiểm chứng trợ năng VoiceOver/TalkBack.

---

## Dependencies & Execution Order

- **Phase 1 -> Phase 2**: Cài đặt & scaffold hoàn tất trước khi sinh schema/contracts.
- **Phase 2 -> Phase 3, 4, 5**: `packages/contracts`, `0004` Identity schema & `0000` Notification schema khóa đường biên trước khi code route/worker/BFF.
- **Phase 3 <-> Phase 4**: `Identity` Claim Check (`POST /api/internal/claim-check/consume`) và Outbox schema (`notification`) là hợp đồng giao tiếp giữa Phase 3 và Phase 4; có thể triển khai song song sau khi chốt T004–T008.
- **Phase 5**: Phụ thuộc contracts `T004` và endpoint hợp đồng Phase 3 (`T020` -> `T021`/`T022`).
- **Phase 6**: Chạy sau khi Phases 3, 4, 5 hoàn tất.
- **Phase 7**: Đánh dấu rõ thuộc đợt triển khai tiếp theo khi `apps/customer-mobile` được khởi tạo.
