# Implementation Plan: A-05 — Khôi phục mật khẩu (Customer Web và Customer Mobile)

**Branch**: `docs/password-recovery` (`C:\Developer\Projects\movie-booking-agent-worktrees\docs-password-recovery`)  
**Date**: 2026-11-30  
**Status**: Wave 1 Implementation Approved (**`v0.4.1` — Ngày `2026-11-30` đã duyệt chốt `H1` (`400 INVALID_OR_EXPIRED_OTP` + dấu phong tỏa PostgreSQL `R2` trên `FR-003` Row 4), `R7` `24h`, `Bảng A v0.4.1`, `Q4` hậu mở khóa, trần `+60m`, hợp đồng nội bộ Identity/Core, tạm miễn cổng Figma `T018` và mở Đợt 1 `T001–T044` + `.venv`; giữ khóa `T045` chờ `cinema-core` `R5` và `T047–T052` chờ Gate 1 + `Mobile API Gateway` `R11`**)  
**Spec**: [spec.md](spec.md) (`v0.4.0` — Email OTP 6 chữ số, SHA-256: `AE6A6A0730F17DDECC03ED9C06787A76274AD4E695CBE501C61729CEF53D420F`)  
**Input**: [spec.md](spec.md) `v0.4.0` (chốt `Q1–Q5` + 8 finding), [sources.md](sources.md) `v0.4.0` + đồng bộ `a660147` (SHA-256 hiện hành: `2B3EB22881BF84B4BCDDF424A02FD2EA8243A49C29E2634F4B451AAD84CA3A99`; bản gốc `3ac2dfa`: `A5CC9F8AEDD435855EC581B1A48A29ABC3339A6B0FFD837A64CF89CAB285BF46`), [checklists/requirements.md](checklists/requirements.md) (`2A71012A80F50B8C87D7F85A85ADAACBCC3519F36D3353F1A0FC8B4E9AD98380`), [Constitution v2.0.1](../../../.specify/memory/constitution.md), [004-service-decomposition](../004-service-decomposition/spec.md), [005-data-design](../005-data-design/spec.md).

---

## Summary

Thiết kế triển khai luồng **A-05 — Khôi phục mật khẩu 3 bước qua mã OTP 6 chữ số gửi qua Email** cho **Customer Web** (Next.js 16 App Router) và **Customer Mobile** (Expo Router iOS/Android), dùng chung nền tảng **Identity & Access Service**, **Notification Service** (Resend + Claim Check) và đồng bộ thu hồi sang **Cinema Core** (Debezium CDC + Kafka KRaft + Watermark Reconciliation):

- **Khớp `Q1–Q5` của `spec v0.4.0` và phân ranh giới `005`/`006`/`007`**:
  - Hỗ trợ duy nhất **Email** cho khôi phục mật khẩu `A-05` (`Q1`/`Q163`, `A-03` đăng nhập giữ Email/SĐT theo `Q1`); giữ nguyên `emailVerified = false` (`Q3`), giữ `two_factors` & `PENDING_CLOSURE` (`BR-38`), **dừng hoàn toàn khôi phục khi tài khoản `LOCKED` (`Q4`)** và chặn dùng lại OTP/grant phát hành trước lần khóa gần nhất (`issued_at > COALESCE(users.security_locked_at, '-infinity')`).
  - Thay hoàn toàn mô hình liên kết đặt lại (`?token=`, Universal/App Links) bằng **OTP 6 chữ số (`000000`–`999999`, giữ số `0` đầu dạng chuỗi)**, hiệu lực **`15 phút`**, **tối đa `5` lần sai mỗi mã**, xác thực Bước 2 cấp **`resetGrantToken` (`256-bit`, `5 phút`, `UNIQUE(otp_verification_id)`)** truyền qua HTTPS JSON chỉ vào React RAM cho Bước 3 (`POST /confirm`).
  - UI Bước 2 giữ nút *"Khám phá phim với tư cách Khách"* chỉ để xem phim `D-01` (**0 đặt vé E2E**); card **Hotline CSKH `1900-CINORA`** hiện diện cố định theo `Q5` với nội dung hỗ trợ chung `Q163`; Bước 3 giữ **`PWD-001…004` (`15–128` NFC)** và CTA **"Lưu mật khẩu mới"** → `/auth/login` (`A-03`, `0 Set-Cookie`). Bám bố cục Figma `S31` (`973:5686`) và đánh dấu đủ **7 điểm sửa Figma (`Low`)** khớp [sources.md](sources.md) dòng 48 bắt buộc trước cổng code UI.
- **Bảo vệ Ngoại tuyến OTP (`otp_hmac` + `R7`), Anti-enumeration 2 Bước, Dấu Bền DB (`R2`) & Một mốc `SUPERSEDED`**:
  - OTP 6 chữ số không bao giờ lưu bare `SHA-256`: Identity lưu **`otp_hmac = HMAC-SHA-256(PASSWORD_RECOVERY_OTP_HMAC_KEYS[otp_hmac_key_id], "pwd-reset-otp-v1:" + verificationId + ":" + rawOtp)`** (`PASSWORD_RECOVERY_OTP_HMAC_KEYS` ngoài DB) kèm `attempt_count (0..5)` và `max_attempts = 5`. Dưới khóa `users FOR UPDATE`, Pha B kiểm **chống trùng mã 6 chữ số qua nhiều lần phát hành (`R7`)** trong `otpDedupWindow = 24h` (`<= 8` lần sinh CSPRNG, 0 lưu OTP thô, hủy an toàn nếu cạn lượt/thiếu khóa — trình PO/Security chốt cửa sổ `24h`).
  - **Bước 1 (`request`/`resend`)**: Anti-enumeration 4 chiều (`200`, 3 trường cố định, cooldown `60s` tách rời hạn `15m`, timing), **Mốc Tiếp nhận Chung Pha A (`password_recovery_intake_requests` + `audit_outbox_events`) + `Identity Intake Processor` Pha B**; **một mốc `SUPERSEDED` chung** (phát hành OTP mới ở `request` HOẶC `resend` vô hiệu cùng tx cả OTP cũ `PENDING`, Claim Check cũ lẫn `password_recovery_reset_grants` `ACTIVE`, đồng thời giữ nguyên OTP đã `CONSUMED`). Worker dọn riêng cho cả 2 bảng intake (`R10`).
  - **Bước 2 (`verify-otp`) (`H1`, `R2`, `R3`)**: Redis fail-closed (`503`) với hạn mức kép **`15 req/15m/IP` & `10 req/15m/HMAC(email)`** cho cả email chưa tồn tại; **một schema thống nhất `password_recovery_verify_intakes`** phục vụ cả tiếp nhận chung `'RECEIVED'` (Tx A1) lẫn **dấu đang xử lý bền vững `'PROCESSING_OTP'` / `'QUARANTINED'` tại PostgreSQL (Tx A2 — tối đa `1` dấu chưa giải quyết mỗi `verificationId`, gắn `request_id`, tách khỏi `attempt_count`, ghi bền TRƯỚC khi so OTP và kiểm lại trong Tx B)**; **9 ca từ chối trả cùng `400 INVALID_OR_EXPIRED_OTP`** (`0` lộ số lần sai còn lại, dummy `HMAC` giữ $|\Delta p50|, |\Delta p95| \le 15\%$); `SAVEPOINT audit_denial` bảo toàn `attempt_count` (`1..5`) & thu hồi Claim Check lần 5; **khi rollback/mất ACK Tx B, dấu bền PostgreSQL tiếp tục chặn xác thực mới tới khi đối soát hoặc hết hạn (Redis chỉ là bộ tăng tốc — hết TTL Redis KHÔNG tự mở lại chu kỳ DB)** và trả **`400 INVALID_OR_EXPIRED_OTP` trung tính theo `H1` đã chốt ngày `2026-11-30`** (`FR-003` Row 4 [spec.md](spec.md)).
- **Topology `Caddy → Edge Signer → Web BFF` (`H6`), Claim Check & MAC Payload (`H2`/`M2`)**:
  - Giữ nguyên topology **`Client → Caddy (infra/caddy/Caddyfile, trusted_proxies_strict) → Internal Edge Signer → Next.js App Router Web BFF`**: Caddy ghi đè trường đơn trị **`X-Caddy-Verified-Client-IP`**; Edge Signer chỉ nhận peer được phép & header đó rồi chuẩn hóa **`normalizeCanonicalIpLiteral`** trước khi ký `EDGE_PROXY_HMAC_SECRET`; Web BFF fail-closed **`503` + `0` gọi Identity trên cả 4 route** khi chứng cứ sai; Identity chuẩn hóa lại IP trước khi tạo khóa quota Redis.
  - Notification bắt buộc gọi mới `GET /api/v1/internal/claim-check/:claimId` (`mTLS + Key`) ở **mỗi lượt thử `1..5`** (`otpCode`/`recipientEmail` RAM-only), dựng lại payload Resend chuẩn & kiểm **`payload_mac` (`HMAC-SHA-256` có phiên bản `'hmac-sha256-v1'` + `payload_mac_key_id`, khóa `NOTIFICATION_PAYLOAD_MAC_KEYS` ngoài DB giữ khóa cũ `>= 120m` khi luân chuyển)**. Thiếu khóa hoặc lệch MAC dừng ngay `0` gọi Resend; webhook `email.failed` hợp lệ chỉ cập nhật `delivery_outcome` (`PROVIDER_FAILED`) bảo toàn HTTP ACK/stop-reason và không mở lại vượt quá 5 lượt.
- **Thu hồi theo Epoch + `logout sid` (`H5`/`M4`/`R9`), Quyền Core (`H4`/`R5`), `node:http` (`R4`), Cache Fence (`H3`/`R6`) & Mobile Gateway (`R11`)**:
  - Thống nhất `sessions` chuẩn `006` (`DELETE ... RETURNING id, token`) và triển khai trên **`node:http` runtime `006` (`http-boundary.ts`, `server.ts`, `runtime.ts` — chặn query `400` trừ `/revocations/since` `R4`)**, kèm DDL bổ sung `outbox_events`, bộ bảng MFA từ `005` & trigger `users.email_version` trong migration `0003` (`R3`, nối tiếp `0000`–`0002` gồm `0002_empty_black_tarantula.sql`).
  - Identity xuất **`InternalIdentityConfirmResponseSchema` (`revokedClientSessionMatched`)**, Web BFF (và Mobile API Gateway ở Đợt 2 `R11`) ánh xạ sang **`currentClientSessionInvalidated`** (`0 Set-Cookie`); **`logout-current <= 5s`**; `identity_revocation_consumer_checkpoints` (`POST /revocations/ack`, `410` giữ `DEGRADED_SYNCING`); Core freshness dùng **heartbeat nguồn `5s` (`source_emitted_at` tại Identity DB, 0 tăng `last_seq`) + `10s` `/watermark` + `15s` stale + đủ `4` điều kiện hồi phục `HEALTHY` (`R9`)**; **3 lệnh ghi Core (`CREATE_HOLD`/`CREATE_ORDER`/`CREATE_PAYMENT_INTENT`) gắn trực tiếp vào Core handlers (chờ dependency handler thật trước Gate 1 `T045` `R5`)** chỉ qua khi `200 + ALLOWED` + shared `pg_advisory_xact_lock(user_id)`; Web UI `ForgotPasswordWizardView.tsx` gọi `session-cache-fence.ts` dùng chung `AUTH_LOCK_NAME`, khi thiếu Web Locks chỉ khóa/dọn theo **`(subject + old SID)` và hoãn dọn cấp tài khoản** để bảo toàn **`B` và `A_new`** (`R6`).

---

## Technical Context

**Language/Version**: TypeScript 5.x–6.0 (`package.json`: Web `TypeScript 6.0.3`, `Node >=24.19.0 <25`), React `19.3.1` (Customer Web), Expo SDK `58.x` candidate / React `19.3.0` / React Native `0.88.x` (Customer Mobile — cần qualification trước code).  
**Primary Dependencies**:
- **Identity Service**: **`node:http` runtime của `006` (`src/http-boundary.ts`, `src/server.ts`, `src/runtime.ts` — KHÔNG dùng Fastify; `ADR-0036` chỉ áp dụng cho `services/cinema-core`)**, `better-auth` (`1.7.26` candidate đồng bộ `006`, Drizzle adapter `drizzleAdapter`, tắt toàn bộ route mặc định reset/signup), `@node-rs/argon2` (`2.2.2`, Argon2id `m=65536 KiB, t=3, p=1`), `node:crypto` HMAC-SHA-256 (`PASSWORD_RECOVERY_OTP_HMAC_KEYS`), `drizzle-orm`, `postgres`/`pg`, `ioredis` + `lru-cache`.
- **Notification Service**: Worker / Node HTTP, `resend` Node SDK (`idempotencyKey` 24h, `resend.webhooks.verify`), AES-256-GCM Claim Check client HTTPS (lấy lại mới mỗi lượt thử), **`NOTIFICATION_PAYLOAD_MAC_KEYS` (`HMAC-SHA-256` `hmac-sha256-v1` + `key_id` ngoài DB)**.
- **Cinema Core**: NestJS + Fastify (`ADR-0036`), Drizzle ORM (`ADR-0005`), Kafka KRaft consumer (`identity.session-revoked`); *(lưu ý `R5`: hiện mới có `README.md` ở `a660147`/`HEAD`, nối guard vào 3 handler ghi thật phụ thuộc gói handler Core)*.
- **Shared Contracts**: Zod 4 (`z.toJSONSchema(schema, { target: 'draft-07', io: 'input' })`) + `datamodel-code-generator` (`Pydantic v2`) theo `ADR-0014`.
- **Customer Web**: Next.js `16.4.5` App Router, Lucide Icons, CSS Modules (`*.module.css`) + `src/styles/tokens.css` (**loại bỏ Tailwind CSS**).
- **Customer Mobile**: Expo Router, `expo-secure-store`, `react-native-mmkv` (mã hóa `ADR-0023`), `AppState` & non-secret flow recovery state (**không** dùng Universal/App Links `?token=` cho `A-05`), gọi qua **Mobile API Gateway** *(dependency Đợt 2 chưa hiện hữu ở `a660147`/`HEAD` — `R11`)*.

**Storage**: PostgreSQL logic riêng từng service (Identity DB mở rộng từ `0000`–`0002` qua `0003`: `outbox_events` & bộ bảng MFA từ `005`, trigger `email_version`, bảng thống nhất `password_recovery_verify_intakes` `R2`/`R3`, `password_recovery_reset_grants`, `verifications.otp_hmac`/`otp_hmac_key_id`/`attempt_count`; Notification DB lưu `payload_mac_version`/`key_id`/`payload_mac` không lưu raw OTP hay hash không khóa; Cinema Core DB), Redis (rate-limit/cooldown HMAC IP chuẩn hóa + gợi ý phụ trợ phong tỏa chu kỳ OTP + cache phụ), React RAM (Web/Mobile `resetGrantToken`), SecureStore + Encrypted MMKV (Mobile).  
**Testing**: Duy trì regression suite `node:test`/`vitest` hiện hữu (`vitest 5.1.2` tại `services/identity-service`); suite mới theo `ADR-0021`: Vitest + React Testing Library (Web), Testcontainers + **`node:http` `createIdentityHttpServer`/`startConfiguredIdentityRuntime` thật (Identity `006`)** + Notification/Core harnesses, Playwright + `@axe-core/playwright` (**đủ tags `['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa']` (`M6`)**, kiểm tách biệt reflow `320 CSS px` & zoom `200%`), k6 OSS (timing equivalence cả Bước 1 & Bước 2 trên 9 nhóm cohort tách rời, worst-case propagation $\le 5\text{ s}$ + `logout-current <= 5s`), Jest/`jest-expo`/RNTL + Maestro (Mobile gồm ma trận 4 ca Mail, đổi đồng hồ, OS kill Bước 3, xoay màn hình, Dynamic Type/Font Scaling), và kiểm thủ công Bộ tham chiếu A (`Edge+Narrator Windows`, `Chrome`, `Safari+VoiceOver iPhone 11 Pro Max`, `iOS+VoiceOver iPhone 11 Pro Max`, `Android+TalkBack Emulator`, công bố khoảng trống Android thật `NFR-PERF-02`).  
**Target Platform**: Customer Web (Desktop Windows Edge/Chrome & Mobile iPhone Safari) và Customer Mobile Native (iOS & Android).  
**Project Type**: Monorepo multi-app & event-driven microservices (`apps/*`, `services/*`, `packages/*`).  
**Performance Goals**: Lan truyền thu hồi phiên tới Core $\le 5\text{ s}$ khi khỏe (`NFR-SEC-01 §9.14.11`, gồm cả `confirm` và `logout-current`); cân đối timing Anti-enumeration Bước 1 & Bước 2 ($|\Delta p50|, |\Delta p95| \le 15\%$, $N \ge 1000$ mẫu k6); trạng thái/focus/điều hướng giữ `Level 1 Minimal` `60 fps` (`100ms–200ms` hoặc tức thời) kèm lớp Sakuga `Button – Secondary` không chặn thao tác cho 2 nút ẩn/hiện mật khẩu Bước 3 theo [ADR-0037](../../06-decisions/0037-sakuga-vfx-for-interface-motion.md) và [motion-design.md](../../04-standards/motion-design.md), tuân thủ `prefers-reduced-motion`.  
**Constraints**: Không gọi SQL chéo database; không lưu secret/OTP/`resetGrantToken`/mật khẩu/email thô hay dấu kiểm OTP không khóa trên Kafka, Redis key, DB, URL, Web storage, MMKV hay nhật ký; không dùng `Set-Cookie` cấp phiên sau reset; mọi tham số candidate, điểm mở `H1` và **7 điểm sửa Figma `S31`** phải hoàn tất qua cổng trước khi viết code.  
**Scale/Scope**: 4 User Stories (`US1–US4`), `FR-001…FR-021`, `SC-001…SC-008`; phân kỳ triển khai độc lập **Customer Web + Backend trước (Gate 1)**, **Customer Mobile sau (Đợt 2)** (`FR-021`).

---

## Constitution Check

*GATE: Đánh giá tuân thủ Constitution v2.0.1 trước Phase 0 và xác nhận lại sau Phase 1 (`v0.4.0`).*

| Nguyên tắc Constitution | Gate Trước Phase 0 | Gate Sau Phase 1 (`v0.4.0`: `research`, `data-model`, `contracts`, `quickstart`) |
|---|---|---|
| **I. Cinema Core as SSoT** | PASS — Thu hồi không tự hủy vé/đơn hợp lệ trước đó | **PASS** — Core sở hữu `core_identity_revocations`, `core_identity_session_revocations` và `core_revocation_sync_state`; kiểm `sessionEpoch` & `sid` ngay trong tx ghi Core (`§9.14.15`) và trả `503` khi thiếu căn cứ (`§9.14.14`). |
| **II. Conversational Booking Safety** | PASS — Không mở luồng reset qua LLM/Agent | **PASS** — Toàn bộ 3 bước OTP diễn ra trực tiếp qua app/BFF ↔ Identity; OTP, `resetGrantToken` (chỉ nằm ở RAM), mật khẩu và session tuyệt đối không đi qua Agent/checkpoint; nút Khách ở Bước 2 chỉ khám phá phim `D-01`. |
| **III. Monorepo Type Safety & Shared Contracts** | PASS — Dùng Zod 4 `packages/contracts` theo ADR-0014 | **PASS** — [password-recovery.contract.ts](contracts/password-recovery.contract.ts) dùng Zod 4 thuần cấu trúc cho cả 4 route OTP (`/request`, `/resend`, `/verify-otp`, `/confirm`), `draft-07` / `io: 'input'`, tách Normalization OTP/Password khỏi Wire Schema. |
| **IV. Design System Consistency** | PASS — Bám `DESIGN.md` & `PRODUCT.md` | **PASS** — Bám `S31` (`973:5686`), dùng CSS Modules + `tokens.css` (`#000000`, `#181818`, `#DA291C`, `0px radius`), `Level 1 Minimal` cho trạng thái/focus/điều hướng kèm Sakuga `Button – Secondary` không chặn thao tác cho 2 nút hiện/ẩn mật khẩu Bước 3 ([ADR-0037](../../06-decisions/0037-sakuga-vfx-for-interface-motion.md)); ghi nhận rõ **7 điểm sửa Figma `S31`** theo [sources.md](sources.md) dòng 48 phải xong ở cổng Figma trước khi code UI Web/Mobile. |
| **V. Verification Before Completion** | PASS — Yêu cầu chạy test và kiểm Bộ tham chiếu A | **PASS** — [quickstart.md](quickstart.md) phủ đủ 8 kịch bản (`v0.4.0`: HMAC dump, 5th race, 9-case Bước 2 + k6, unified `SUPERSEDED`, fresh Claim Check retry, reflow `320px`/zoom `200%` tách biệt, ma trận 4 ca Mail Mobile), công bố rõ giới hạn chưa chạy runtime & khoảng trống Android thật. |

---

## Project Structure

### Documentation (Feature `008-password-recovery`)

```text
docs/05-specs/008-password-recovery/
├── spec.md                                     # Đặc tả v0.4.0 (PO đã duyệt pass; KHÔNG sửa trong plan)
├── sources.md                                  # Dấu kiểm nguồn & bảng sai lệch code nền v0.4.0
├── plan.md                                     # Tệp này (Implementation Plan v0.4.1)
├── research.md                                 # Phase 0 (v0.4.1): node:http 006, HMAC+R7 dedup, R2 DB marker, Grant 5m, Core R5/R9, Mobile R11
├── data-model.md                               # Phase 1 (v0.4.1): 006->0003 (outbox+005 MFA+trigger), verify_intakes R2/R3, reset_grants, worker R10
├── quickstart.md                               # Phase 1 (v0.4.1): 8 kịch bản E2E, k6, test R2-R11 & benchmark Low
├── contracts/
│   ├── password-recovery.contract.ts           # Phase 1 (v0.4.1): Zod 4 wire schemas, R7 dedup & R9 sync evaluators, fixtures
│   └── endpoints.md                            # Phase 1 (v0.4.1): node:http 006, 4 tuyến OTP, R6 Cache Fence, Core R5, Mobile Gateway R11
├── tasks.md                                    # Bản dự thảo v0.4.1 chờ chốt — CHƯA cấp quyền triển khai
└── checklists/
    └── requirements.md                         # Checklist tự kiểm spec v0.4.0 (giữ nguyên)
```

### Source Code (Target Paths in Monorepo — chỉ sửa sau khi `/speckit-tasks` & cấp quyền triển khai)

```text
packages/contracts/src/auth/
├── password-recovery.ts                        # Đồng bộ từ contracts/password-recovery.contract.ts (v0.4.0)
└── index.ts                                    # Export contract A-05

services/identity-service/src/                   # Kế thừa baseline 006 trên main (a660147, từ b55e189 + PR #15 — thuần node:http)
├── auth.ts & config.ts & http-boundary.ts & server.ts & runtime.ts  # node:http AllowedRouteId + ROUTE_ALLOWLIST + query block 400 (chỉ mở /revocations/since R4), route blocker 404
├── routes/logout-current.ts                    # Mở rộng 008: ghi SESSION_SID_REVOKED + SESSION_LOGOUT_COMPLETED cùng ACID tx xóa S1
├── password-hash.ts & password-policy.ts & infrastructure/crypto/otp-crypto.ts # pwd2-nfc: + verifyCustomerPassword + HMAC-SHA-256 OTP (`PASSWORD_RECOVERY_OTP_HMAC_KEYS` & dedup R7)
├── db/
│   ├── schema.ts                               # Mở rộng verifications (otp_hmac, otp_hmac_key_id, 0..5) + grants + verify_intakes (R2/R3) + outbox_events + MFA (005)
│   └── migrations/ & drizzle/0003_*.sql        # Migration tiến từ 006 (0000–0002 -> 0003 gồm outbox_events, MFA 005 & trigger email_version R3, giữ users_phone_number_* idx)
├── domain/ & application/                      # Request/Resend Pha A-B (dedup R7), VerifyOtp (Tx A1/A2/B R2), Confirm, ClaimCheckCleanupWorker & RecoveryIntakeCleanupWorker (R10)
├── infrastructure/                             # AES-256-GCM Claim Check, Redis Lua fail-closed 503 (IP canonical + email HMAC + grant + quarantine hint), Pino redactor
└── presentation/http/                          # password-recovery.controller.ts, claim-check-internal.controller.ts, revocation-internal.controller.ts, auth-assertion-internal.controller.ts

services/notification-service/src/              # Dựng khung tại bước setup workspace
├── application/                                # claim-check-email.worker.ts (lấy lại Claim Check mới mỗi lượt 1..5), reaper, webhook-reconciliation
├── infrastructure/resend-mailer.ts             # Resend SDK: email mẫu OTP 6 số, đóng băng senderIdentity + kiểm payload_mac, tách 409 variants
└── infrastructure/db/schema.ts                 # email_dispatch_intents (payload_mac_version/key_id/payload_mac), email_delivery_attempts, email_webhook_events

services/cinema-core/src/                       # Hiện a660147/HEAD mới có README.md — dựng khung + nối 3 handler Core (R5)
├── auth/
│   ├── identity-revocation.consumer.ts         # Kafka identity.session-revoked + source heartbeat 5s/15s (R9) + shared pg_advisory_xact_lock + durable ACK
│   ├── revocation-sync-worker.ts               # Pull bù /revocations/since + 10s /watermark + ACK (service_principal) + 4 điều kiện HEALTHY (R9) + giữ DEGRADED nếu 410
│   └── session-freshness.guard.ts              # Nối vào CREATE_HOLD/ORDER/PAYMENT_INTENT (R5): 401 > 401 > 503 > 403; 200 ALLOWED (0 fallback) + lock re-check
└── infrastructure/revocations.schema.ts        # core_identity_revocations, core_identity_session_revocations (24h), seqs, sync_state

services/agent-service/                         # Dựng khung + pytest/Pydantic runner
├── src/schemas/password_recovery.py            # Sinh Pydantic v2 từ JSON Schema Draft-07 (v0.4.0)
└── tests/test_password_recovery_schemas.py     # Kiểm tương đương Pydantic v2 với contract TS (gồm VerifyOtp & Confirm grant)

infra/caddy/Caddyfile & services/edge-signer/   # Hop Caddy (trusted_proxies_strict TCP peer) -> Internal Edge Signer -> customer-web BFF

apps/customer-web/src/
├── app/(cinema)/auth/forgot-password/
│   └── page.tsx                                # Lộ trình duy nhất 3 bước OTP S31 (no-store, Referrer-Policy: no-referrer; /reset* trả 404)
├── app/api/auth/forgot-password/
│   ├── request/route.ts, resend/route.ts       # BFF Proxy + Edge Proof + allowlist 200/429/400/503/500
│   ├── verify-otp/route.ts                     # BFF Proxy + Edge Proof + allowlist verifyOtp (0 Set-Cookie)
│   └── confirm/route.ts                        # BFF Proxy (forward Cookie) + ZERO Set-Cookie + Confirm/Get-Session Generation Guard 006
└── features/auth/components/
    ├── ForgotPasswordWizardView.tsx            # Điều phối 3 bước + recoveryFlowSeq + F4 trung thực (không auto-resend ngầm)
    ├── ForgotPasswordStepEmail.tsx             # Bước 1: chỉ Email, Hotline CSKH 1900-CINORA (Q5/Q163), Header ACT-GUEST
    ├── ForgotPasswordStepOtp.tsx               # Bước 2: 6 ô chuỗi OTP giữ '0' đầu, dán 6 số, cooldown 60s tách 15m, nút Khách D-01
    └── ForgotPasswordStepNewPassword.tsx       # Bước 3: resetGrantToken chỉ RAM, PWD-001..004 (15-128 NFC), nút "Lưu mật khẩu mới" -> A-03

apps/customer-mobile/
├── app/_layout.tsx & app/auth/forgot-password.tsx # Expo Router 3 bước native (KHÔNG khai báo Universal/App Links ?token= cho A-05)
└── src/features/auth/
    ├── screens/ForgotPasswordScreen.tsx        # Controller 3 bước native (emailAddress / oneTimeCode / newPassword; 0 lưu bí mật)
    └── utils/
        ├── recovery-flow-storage.ts            # Chỉ giữ state phi bí mật { flowStep, emailInput, resendAvailableAtMs, estimatedOtpWindowEndMs } (không khóa submit)
        ├── telemetry-sanitizer.ts              # Lọc body/OTP/resetGrantToken/mật khẩu khỏi router/Sentry breadcrumbs
        └── session-cache-fence.ts              # Chụp confirmSendAuthGen/Subject/Sid + SecureStore user_{uid}_session_{sid} & MMKV scope A (Gate 2)
```

**Structure Decision**: Duy trì ranh giới 3 backend service độc lập (`identity-service`, `notification-service`, `cinema-core`) + `packages/contracts` + 2 bề mặt app (`customer-web`, `customer-mobile`), không đặt DB auth trong Web BFF, không thêm service thứ tám (`edge-signer` là hop ingress nội bộ), và **gỡ bỏ hoàn toàn route `/auth/forgot-password/reset*` + Universal/App Links `?token=`** khỏi `A-05`.

---

## Kiến trúc & Quyết định Kỹ thuật Trọng tâm

### 1. Luồng 3 Bước OTP 6 Chữ số, Bảo vệ Ngoại tuyến & Hợp đồng `006`

1. **Bước 1 (`request`/`resend`), Topology `Caddy → Edge Signer → Web BFF` (`H6`) & Pha A/B**:
   - Web qua **`Client → Caddy (infra/caddy/Caddyfile, trusted_proxies_strict) → Internal Edge Signer → Next.js Web BFF`**: Caddy xóa sạch header giả mạo và **ghi đè đúng một trường đơn trị `X-Caddy-Verified-Client-IP`**; Edge Signer chỉ nhận peer thuộc `EDGE_SIGNER_ALLOWED_PEER_CIDRS` và trường đơn trị đó, **chuẩn hóa IP bằng `normalizeCanonicalIpLiteral` (RFC 5952 + IPv4-mapped `::ffff:`)** trước khi ký `EDGE_PROXY_HMAC_SECRET`; Web BFF kiểm trên **đủ 4 route OTP** (`/request`, `/resend`, `/verify-otp`, `/confirm`, fail-closed `503` + `0` gọi Identity); Identity chuẩn hóa lại IP trước khi tạo khóa quota Redis.
   - Bước 1 (`request`/`resend`) kiểm Redis (`10 req/15m/HMAC(canonicalIp)`, `3 req/15m/HMAC(email)`, `60s` cooldown tách rời hạn `15m`; fail-closed `503`), ghi Pha A (`password_recovery_intake_requests` + `audit_outbox_events`) trả `200 OK` đồng nhất trước khi `Identity Intake Processor` (Pha B) chạy **chống trùng OTP 6 số dưới khóa `users FOR UPDATE` trong `otpDedupWindow = 24h` (`R7`, `<= 8` lần sinh CSPRNG `crypto.randomInt`, hủy an toàn nếu cạn lượt/thiếu khóa)**, sinh OTP giữ số `0` đầu, tính **`otp_hmac` (`HMAC-SHA-256` với `PASSWORD_RECOVERY_OTP_HMAC_KEYS[otp_hmac_key_id]`)**, áp **một mốc `SUPERSEDED` chung** cho mọi OTP `PENDING`, Claim Check `ACTIVE` và `password_recovery_reset_grants` `ACTIVE` trước đó (giữ nguyên OTP đã `CONSUMED`), rồi phát Claim Check lên Kafka (**0 OTP, 0 email thô**). Worker dọn riêng cho cả 2 bảng `intake` (`R10`: chuyển `intake_requests` `'ACCEPTED'`/`'PROCESSING'` quá `clock_timestamp()` → `'EXPIRED'` + `NULL`; chỉ xóa `verify_intakes` đã giải quyết và chu kỳ kết thúc).
2. **Notification Claim Check (`H2` MAC có khóa & `M2` Webhook `email.failed`)**:
   - Worker Notification giành CAS lease + ghi `email_delivery_attempts` cùng tx, và **trước MỌI lượt gửi/retry `1..5` đều phải gọi mới `GET /api/v1/internal/claim-check/:claimId` (`mTLS + Key`)**, chỉ giữ `otpCode` (6 chữ số) & `recipientEmail` trong biến RAM cục bộ của lượt đó (`0` dùng lại payload cũ khi mất liên lạc Identity).
   - Thay `payload_sha256` bằng **`payload_mac` (`HMAC-SHA-256`, `payload_mac_version = 'hmac-sha256-v1'`, `payload_mac_key_id`, khóa `NOTIFICATION_PAYLOAD_MAC_KEYS` ngoài DB giữ khóa cũ `>= 120m` khi luân chuyển)**. Worker dựng lại biểu diễn chuẩn Resend cuối cùng (`buildCanonicalNotificationDispatchString`, giữ nguyên `idempotencyKey`, `senderIdentity`, `tags`, `subject`, `html`, `text`) và kiểm MAC: thiếu khóa (`FAILED` / `DELIVERY_UNCERTAIN`) hoặc lệch MAC (`FAILED_INVARIANT_MISMATCH` + `DELIVERY_UNCERTAIN`) đều dừng `0` gọi Resend.
   - Giữ nguyên `claim_check_payloads_pwd_reset_cipher_chk`, `GET` quá hạn `UPDATE ... EXPIRED + NULL → 410`/`503`, trần đề xuất `+60m` (`404`), tách `409`, `200` replay; `email.failed` hợp lệ chuyển `delivery_outcome` sang `'PROVIDER_FAILED'` (bảo toàn HTTP ACK/attempt & lý do dừng `CANCELLED_BY_SOURCE`/`EXPIRED`, tối đa `5` lượt không mở gửi lại); `attempt_id` chỉ gán khi có đúng `1` ứng viên.
3. **Bước 2 (`POST /verify-otp`) — Tiếp nhận chung, Dấu bền PostgreSQL (`R2`/`R3`), Ma trận lỗi (`H1`), Grant `5m` & Timestamp (`M5`)**:
   - Pre-DB Redis fail-closed (`503`): **`15 req/15m/HMAC(canonicalIp)` & `10 req/15m/HMAC(normalizedEmail)`** (cộng gợi ý phụ trợ `ident:otpcycle:quarantined:{verificationId}`; **PostgreSQL luôn là SSoT — hết TTL Redis KHÔNG tự mở lại chu kỳ DB**). Cú pháp `INVALID_EMAIL_FORMAT` / `INVALID_OTP_FORMAT` trả `400` không đốt `attempt_count` và không ghi dấu. Trước khi phân nhánh, Tx A1 ghi bền `password_recovery_verify_intakes` (`marker_status = 'RECEIVED'`, thống nhất tên cột `email_hmac`, `request_id` `R3`; `503` nếu lỗi PG/HMAC trước rẽ nhánh).
   - Khóa **`(1) users FOR UPDATE → (2) verifications → (3) claim_check_payloads → (4) password_recovery_reset_grants → (5) accounts → (6) two_factor_challenges`**: Tx A2 ghi bền dấu **`PROCESSING_OTP`** (tối đa `1` dấu chưa giải quyết mỗi `verificationId`, gắn `request_id`, tách khỏi `attempt_count`) và `COMMIT` **TRƯỚC khi so OTP**. Trong Tx B: lấy lại đủ khóa, kiểm lại `verificationId`/`request_id`/`marker_status = 'PROCESSING_OTP'`/`clock_timestamp()`, rồi mới so `otp_hmac`; hoàn tất dấu `'RESOLVED'` cùng lượt sai `1..4` (`SAVEPOINT audit_denial`), sai lần `5` + revoke Claim Check `NULL` (`SAVEPOINT`), hoặc tiêu thụ OTP + cấp `1` grant + `AUD-03` (`503` rollback nếu lỗi nguồn). Nếu rollback/mất ACK Tx B → dấu bền PostgreSQL còn nguyên chặn mọi xác thực mới tới khi đối soát (`RECONCILED_REVOKED_UNCERTAIN` + `REVOKED ATTEMPT_TRACKING_UNCERTAIN`) hoặc hết hạn (`RECONCILED_EXPIRED`); **theo `H1` đã chốt ngày `2026-11-30`** (`FR-003` Row 4 [spec.md](spec.md)), nhánh lỗi cục bộ này trả đồng nhất **`400 INVALID_OR_EXPIRED_OTP`** trung tính.
   - Khi đúng OTP: cùng 1 ACID tx đánh dấu OTP `CONSUMED`, revoke Claim Check (`NULL`), tạo `password_recovery_reset_grants` (`256-bit` SHA-256, `5m`, `UNIQUE(otp_verification_id)`), ghi bền `AUD-03` (`503` rollback nếu lỗi nguồn). Trả `{ success, verified, resetGrantToken, grantExpiresAt }` với validator lịch thực `parseStrictIsoUtcTimestamp` (`M5`, fail-safe `500` tại BFF nếu upstream lệch lịch) + `recoveryFlowSeq`; mật khẩu/MFA/phiên giữ nguyên (`FR-012`).
4. **Bước 3 (`POST /confirm`), Audit `logout-current` & Client Cache Fence `006` (`H3`, `R6`, `R11`)**:
   - `POST /confirm` giữ nguyên kiểm Redis `5/15m/HMAC(canonicalIp)` & `5/15m/HMAC(grantPrefix)`, `validateResetPasswordPairServer` (`PWD-001..004`, `503`), Argon2id ngoài tx, re-check `(1)..(6)` sau khóa, `DELETE FROM sessions WHERE user_id = $uid RETURNING id, token` (`006`, `0 Set-Cookie`), tăng `session_epoch + 1`, `last_seq + 1`, `outbox_events` + `audit_outbox_events`.
   - Identity xuất **`InternalIdentityConfirmResponseSchema` (`revokedClientSessionMatched`)**, Web BFF (và Mobile API Gateway ở Đợt 2 `R11`) tách schema nội bộ → public ánh xạ sang **`currentClientSessionInvalidated`** (`500` nếu thiếu cờ); Web UI `ForgotPasswordWizardView.tsx` gọi `session-cache-fence.ts` (`executeWebConfirmCacheFence`) dùng chung khóa **`AUTH_LOCK_NAME`** với `signIn`/`performLogout`/`store.refresh()`, đọc thuần `authClient.getSession()` (`no-store`); **khi thiếu Web Locks, CHỈ khóa/dọn dữ liệu phân vùng theo `(confirmSendSubject, confirmSendSid)` cũ và HOÃN dọn cấp tài khoản không tách `SID`**, tái kiểm `(generation, subject, sid)` ngay trước xóa trong `[getSession(), cleanup)` để bảo toàn cả **`B` lẫn `A_new`** (`503`/timeout giữ riêng trạng thái chờ xác minh). Mobile đồng bộ Gate 2 dùng `SecureStore`/`MMKV` namespace `user_{uid}_session_{sid}` qua **Mobile API Gateway** (`R11`).

### 2. Đồng bộ thu hồi Identity ↔ Core (`H4`, `H5`, `M4`, `R5`, `R9`, `NFR-SEC-01 §9.14.11–15`)

- **Độ mới tuyến CDC/Watermark, Heartbeat Nguồn (`R9`) & Đo riêng `logout-current` (`M4`)**: Identity PostgreSQL phát **`REVOCATION_STREAM_HEARTBEAT` (`5s`, gắn `sourceEmittedAt = clock_timestamp()` tại Identity DB, 0 tăng `last_seq`)** qua `Identity DB → Debezium CDC → Kafka → Core Projection`, kết hợp polling `/watermark` **`10s`** và ngưỡng stale `15s` (không dùng clock nhận tại Core). Hồi phục **`HEALTHY`** bắt buộc đủ **cả `4` điều kiện**: (1) `last_applied_source_seq >= target_source_watermark`, (2) heartbeat nguồn CDC `<= 15s`, (3) cache mọi instance Core cập nhật + `POST /revocations/ack` bền vững, (4) `0` sự cố `410` chưa reseed. Đo riêng **`logout-current` $\le 5\text{ s}$** (`S1` chặn `401`, `S2` hợp lệ, `session_epoch` không đổi, cùng tx ghi `SESSION_SID_REVOKED` + `SESSION_LOGOUT_COMPLETED` + watermark).
- **ACK & Dọn lịch sử (`H5`)**: `POST /api/v1/internal/revocations/ack` ràng buộc danh tính dịch vụ với logical consumer `ACTIVE` (`service_principal`), Core chỉ ACK **sau khi đã commit projection + `last_applied_source_seq`**, Identity kiểm trong tx `0 <= ackedContiguousSeq <= watermark.last_seq` (từ chối tương lai `409 ACK_SEQ_AHEAD_OF_SOURCE`, lặp/cũ idempotent `GREATEST`, từ chối `UNKNOWN_CONSUMER`/`UNAUTHORIZED_CONSUMER`/`CONSUMER_RETIRED`), job dọn ACID giữ `>= 24h` và `<= MIN(ACTIVE)` cập nhật `earliest_retained_seq`; `410 REVOCATION_HISTORY_PRUNED` giữ `DEGRADED_SYNCING` chờ reseed.
- **Quyết định quyền & Điểm nối Handler Core (`H4`, `R5`)**: Gắn trực tiếp vào đầu 3 handler Core (`CREATE_HOLD` / `CREATE_ORDER` / `CREATE_PAYMENT_INTENT` — **còn chờ dependency handler thật từ gói Core trước Gate 1 `T045`**): **`401 INVALID_AUTH_CLAIM → 401 SESSION_REVOKED → 503 AUTH_VERIFICATION_DEGRADED → 403 owner / status / email`** (`200 + ALLOWED` khớp `(action, sub, sid, sessionEpoch)`, `0` fallback claim cũ, sai ngữ cảnh → `503` trước `403 owner`), sau đó trong tx ghi Core giữ **shared `pg_advisory_xact_lock(user_id)`** và re-check `epoch`/`sid`/`sync_health === 'HEALTHY'` trước `COMMIT`.

### 3. Cổng Duyệt Đề xuất A-05 (`H1` + `Bảng A v0.4.1` + `Q4`) & Định hướng Chung (`Bảng B`)

> **Tình trạng phê duyệt tại mốc `v0.4.1` (`R1`, cập nhật `2026-11-30`)**: Chủ sở hữu dự án đã phê duyệt sửa `H1` (`FR-003` Row 4 [spec.md](spec.md) sang `400 INVALID_OR_EXPIRED_OTP` trung tính + phong tỏa bền vững `R2` trên PostgreSQL), chốt `Bảng A v0.4.1`, `otpDedupWindow = 24h` (`R7`), `Q4` hậu mở khóa, hợp đồng nội bộ `authorize-core-action`/`/revocations/ack`/`reseed`, trần `+60m`, `SESSION_LOGOUT_COMPLETED`, **tạm miễn cổng Figma `T018`**, và cấp quyền triển khai **Đợt 1 (`T001–T044` + cài `.venv` Python)** trên nhánh `chore/sakuga-motion-alignment` (giữ khóa `T045` chờ `cinema-core` `R5` và `T047–T052` chờ Gate 1 + `Mobile API Gateway` `R11`).

#### Nhóm 1 (Bảng A `v0.4.1`) — Tham số & Hành vi Nội bộ riêng của Plan `A-05`

| Hạng mục đề xuất riêng của A-05 (`v0.4.1`) | Giá trị / Cơ chế thiết kế | Trạng thái & Căn cứ | Nguồn tham chiếu |
|---|---|---|---|
| **Định dạng, Lưu OTP & Chống trùng qua nhiều lần phát hành (`R7`)** | **`[0-9]{6}`** (`crypto.randomInt`, giữ `'0'` đầu); **`HMAC-SHA-256(PASSWORD_RECOVERY_OTP_HMAC_KEYS[otp_hmac_key_id], ...)`** ngoài DB; dưới khóa `users FOR UPDATE` chống trùng trên các chu kỳ trong **`otpDedupWindow = 24h`** (`<= 8` lượt RNG, 0 lưu thô; cạn/thiếu khóa thì hủy phát hành an toàn) | *Cập nhật `v0.4.1` — chờ PO & Security Lead chốt `24h` (nếu yêu cầu vô hạn phải đổi cơ chế bằng chứng email ở Spec)* | [research.md R-02, R-03](research.md) |
| **Dấu kiểm Payload Notification (`H2`)** | **`payload_mac_version = 'hmac-sha256-v1'`**, **`payload_mac_key_id`**, **`payload_mac`** (`HMAC-SHA-256` trên biểu diễn chuẩn Resend `buildCanonicalNotificationDispatchString`), khóa ngoài DB **`NOTIFICATION_PAYLOAD_MAC_KEYS`** (giữ khóa luân chuyển `>= 120 phút`) | *Vá `H2` — trình duyệt cùng Plan*: thay hoàn toàn `payload_sha256` để DB Notification không chứa dấu kiểm OTP không khóa | [research.md R-05](research.md), [data-model.md §2.6](data-model.md) |
| **TTL OTP & Giới hạn sai mỗi OTP** | **`15 phút` (`900 giây`)** từ `clock_timestamp()`; **tối đa `5` lần sai/OTP** (`ATTEMPTS_EXCEEDED` ở lần 5; phong tỏa `ATTEMPT_TRACKING_UNCERTAIN` nếu lỗi ghi lượt sai `H1`) | *`spec v0.4.0` (`Q2`) + **H1 MỞ chờ PO/Security** cho nhánh lỗi ghi lượt sai cục bộ* | [spec.md](spec.md), [research.md R-03, R-04](research.md) |
| **Hạn mức Bước 2 (`verify-otp`)** | **`15 req/15m/HMAC(canonicalIp)` VÀ `10 req/15m/HMAC(normalizedEmail)`** (áp dụng cả email không tồn tại); **Fail-closed `503`** nếu Redis lỗi | *Mở rộng `v0.4.0` — trình duyệt cùng Plan*: chặn thử xuyên nhiều lần xin mã / nhiều tab / Web-Mobile / đổi IP chuẩn hóa (`H6`, `Finding #1, #2`) | [research.md R-03, R-04](research.md) |
| **Bằng chứng Bước 2 → Bước 3 (`resetGrantToken`)** | **`256 bits`** (`32 bytes` CSPRNG `base64url`), lưu `SHA-256` hex vào `password_recovery_reset_grants`, **`grant_ttl = 5 phút` (`300s`)**, `UNIQUE(otp_verification_id)`, truyền HTTPS JSON vào **React RAM** (`0 Set-Cookie`, 0 storage/URL) | *Mở rộng `v0.4.0` — trình duyệt cùng Plan*: tách Bước 2/3, dùng 1 lần, ngắn hơn 15m (`OWASP Forgot Password`) | [research.md R-02, R-03](research.md) |
| **Thời gian chờ gửi lại & Quota Bước 1/Bước 3** | **`cooldown = 60 giây`** tách rời hạn 15m (Mobile ước tính `estimatedOtpWindowEndMs` không khóa submit); Bước 1 `10/15m/IP` & `3/15m/HMAC(email)`; Bước 3 `5/15m/IP` & `5/15m/HMAC(grantPrefix)`; Redis fail-closed `503` | *Kế thừa từ Plan `v0.3.0` + `H6` chuẩn hóa IP + `M1` tách đồng hồ* | [research.md R-03, R-08](research.md) |
| **Giới hạn retry Notification (`max_attempts`)** | **`5` lần** (`15s, 45s, 120s, 240s` + jitter); **mỗi lượt `1..5` gọi mới `GET /claim-check/:claimId`**, kiểm MAC `H2`; `email.failed` chỉ đổi `delivery_outcome` giữ nguyên `<= 5` lượt (`M2`) | *Kế thừa + vá `H2`, `M2`* | [research.md R-03, R-05](research.md) |
| **Độ mới Core & Thời hạn ACK/Watermark (`M4`, `H5`)** | Poll `/watermark` **`10s`**, ngưỡng stale heartbeat CDC **`15s`**, tối thiểu giữ lịch sử outbox **`24h` & `<= MIN(ACTIVE acked)`**, ACK xác thực `service_principal` + `<= last_seq` | *Bổ sung ngưỡng vận hành `M4`/`H5` từ `v0.3.0`/`v0.4.0`* | [research.md R-07](research.md), [data-model.md §2.5](data-model.md) |
| **Timing Anti-enumeration (`Bước 1` + `Bước 2`)** | Trên $N \ge 1000$/nhánh bằng các **cohort IP+email tách rời (`M3`)** cho Bước 1 (`200` tách `429`) **VÀ đủ 9 nhóm Bước 2 (`400` tách `429`)**: $\Delta p50 \le 0.15$, $\Delta p95 \le 0.15$ + MWU / KS ($\alpha = 0.05$) | *Mở rộng `v0.4.0` cho Bước 2 (`Finding #2`, `M3`)* | [research.md R-03, R-04](research.md) |
| **Chặn hậu mở khóa (`Q4` Post-Unlock Guard)** | Kiểm sau khóa **`issued_at > COALESCE(users.security_locked_at, '-infinity')`** tại Claim Check, Bước 2 và Bước 3 (+ revoke OTP/grant khi `LOCKED`) | *Đề xuất từ `spec v0.4.0` — xác nhận tường minh cùng Plan `v0.4.0`* | [spec.md](spec.md), [data-model.md](data-model.md) |

#### Nhóm 2 (Bảng B) — Định hướng Chung toàn Identity Service & Cinema Core (`005` / `006` / `007` / `008`)

*(Bảo toàn định hướng đã duyệt ngày `2026-11-29T15:03:55+07:00`, cập nhật mục 7 phản ánh bảng OTP + `password_recovery_reset_grants`; benchmark `p=4`/`p=1`, qualification `Expo SDK 58` và DDL hợp nhất thực hiện khi triển khai).*

| Quyết định chung liên dịch vụ | Hiện trạng đối chiếu giữa `005` / `006` / `007` / `008` | Định hướng & Việc thực thi ở bước Qualification/Triển khai |
|---|---|---|
| **1. Tham số `Argon2id` `parallelism` (`PWD-007`)** | `TECH-PROP-09` (`p=4`) đã duyệt thiết kế còn chờ benchmark sản xuất; `006`/`007`/candidate `008` ghi `p=1` | Benchmark sản xuất trước code để chốt 1 bộ tham số `p` toàn Identity Service |
| **2. Tiền tố chuỗi lưu mật khẩu (`PWD-007`)** | `007` lưu `$argon2id$...`; `006` & `008` ghi `pwd2-nfc:$argon2id$...` | Dùng `pwd2-nfc:` ở `A-05`/`006`, giữ `verifyCustomerPassword` của `A-03` đọc cả hai |
| **3. Phiên bản UUID (`UUIDv7`)** | `005 §4.1`, `006` (`generateUUIDv7` + fallback `gen_random_uuid()` từ PR `#15`), `007`, `008` đều dùng `UUIDv7` | Thống nhất `UUIDv7` cho khóa chính mới sinh tại Identity Service |
| **4. Kiểu dữ liệu cột DB (`VARCHAR(36)` vs `UUID`)** | `005 §4.1` ghi `VARCHAR(36)`; `006`, `007`, `008` dùng `UUID` PostgreSQL | Định hướng native `UUID` PostgreSQL cho migration `006`/`007`/`008` |
| **5. Biểu diễn ID tầng Ứng dụng/API** | `005 §4.1` cho phép prefix ở tầng API/log; `007` & `008` dùng canonical 36 ký tự | Định hướng chuỗi canonical 36 ký tự trên Zod/Pydantic API contracts |
| **6. Hòa giải `sessions` (`006`), `sessionEpoch` Identity → Core & Cầu nối** | `006` pin Better Auth `sessions.token` + xóa row (0 `revoked_at`) | Giữ `sessions.token` + xóa row; assertion JWKS (`exp <= 120s`, `aud = 'cinema-core'`); cầu nối `issue-core-assertion` khóa `users FOR SHARE → sessions FOR SHARE`; `A-03` kiểm `FOR SHARE` |
| **7. Lược đồ mở rộng Identity & Đồng bộ `A-04` (`R3`)** | `008 v0.4.1` bổ sung `outbox_events` + bộ bảng MFA (`005`), trigger `BEFORE UPDATE OF email ON users` (`email_version`), `users` (`status`, `security_locked_at`, `session_epoch`, `email_version`, `last_processed_recovery_intake_seq`), `accounts.password_compromised_at`, `verifications` (`otp_hmac`, `otp_hmac_key_id`, `0..5`, `target_email_version`), `password_recovery_reset_grants`, `password_recovery_verify_intakes` (`R2`/`R3`), `password_recovery_intake_requests` | Gộp migration `0003` (`0003_password_recovery_foundation.sql`) nối tiếp `0000`–`0002` (`0002_empty_black_tarantula.sql`) của `006` (giữ nguyên 5 bảng `006` & chỉ mục `users_phone_number_*`), đồng bộ trigger `email_version + 1` (`E1 → E2 → E1`) |
| **8. Ranh giới kiểm MFA & Qualification Mobile (`R11`)** | `006` khách không mở UI MFA; `005`/`008` tạo/giữ `two_factors` vận hành; Mobile `Expo SDK 58` + **Mobile API Gateway** *(dependency)* | Khách không bắt buộc MFA, vận hành giữ MFA; qualification `Expo SDK 58`, Figma Mobile & Gateway trước Đợt 2 |

---

## Ma trận Phủ Thiết kế (`FR-001`…`FR-021` → Thiết kế → `SC`)

| FR | Thành phần thiết kế sở hữu (`v0.4.0`) | SC / Kịch bản kiểm chứng (`quickstart.md`) |
|---|---|---|
| **FR-001, FR-002** | `ForgotPasswordWizardView.tsx` (3 bước `S31`), `apps/customer-mobile/app/auth/forgot-password.tsx`, Route Allowlist chặn `404` cả route mặc định Better Auth lẫn `/auth/forgot-password/reset*` | SC-001, SC-008 / Kịch bản 1, 8 (form rỗng Email only, không SĐT, Hotline CSKH `1900-CINORA`, nút Khách chỉ `D-01`, hết link `?token=`) |
| **FR-003** | Unconditional Redis HMAC/IP chuẩn hóa ở Bước 1 & 2 (`503`), Pha A/B, **`password_recovery_verify_intakes` trước phân nhánh (`H1`)**, `SAVEPOINT audit_denial`, phong tỏa `ident:otpcycle:quarantined:{verificationId}` + `ATTEMPT_TRACKING_UNCERTAIN`, **k6 `9` nhóm cohort tách rời (`M3`)**, dummy `HMAC` + **điểm MỞ `H1`** | SC-002 / Kịch bản 2 (`Ca 2.3a–2.3f`, đối chiếu cặp `CUSTOMER_ACTIVE` vs email chưa tồn tại qua lỗi ghi lượt sai/Claim Check lần 5/mất ACK `COMMIT` + `H1` MỞ, `k6` 9 nhóm tách rời) |
| **FR-004, FR-006** | `verifications` (`purpose='PASSWORD_RESET'`, `otp_hmac` + `PASSWORD_RECOVERY_OTP_HMAC_KEY`, `attempt_count 0..5`, `max_attempts=5`), `password_recovery_reset_grants` (`256-bit`, `5m`, **`parseStrictIsoUtcTimestamp` `M5`**), lock `(1)..(6)` + `clock_timestamp()`, **`X-Caddy-Verified-Client-IP` + `normalizeCanonicalIpLiteral` `H6`** | SC-003 / Kịch bản 1, 3, 4, 8 (chống băm $10^6$, sai lần 5 đồng thời, IPv4-mapped/IPv6 gộp chung 1 Redis quota, `E1→E2→E1` Bước 2 & 3, `clock_timestamp()`, `LOCKED`/hậu mở khóa) |
| **FR-005, FR-007** | **Một mốc `SUPERSEDED` tách bạch (`M3`)** (thay `PENDING` OTP vs `CONSUMED` giữ nguyên + `ACTIVE grant → SUPERSEDED`), Claim Check gọi mới mỗi lượt `1..5`, **`payload_mac` (`H2` `hmac-sha256-v1` + `key_id` + `NOTIFICATION_PAYLOAD_MAC_KEYS`)**, **`email.failed` tách `delivery_outcome` max 5 attempts (`M2`)**, trần `+60m` & `404` | SC-003 / Kịch bản 3 (2 fixture `SUPERSEDED` riêng cho `request` & `resend`, mất Identity / mất khóa / lệch MAC / luân chuyển khóa `>= 120m` + quét 0 raw OTP, `email.failed` & 9 ca Svix, `UPDATE→410`/`503`) |
| **FR-008, FR-009, FR-010** | Tách `validateResetPasswordPairClient` vs `validateResetPasswordPairServer` (`503` fail-secure giữ mật khẩu + `grant 'ACTIVE'`), `pwd2-nfc:` + `A-03` đọc cả PHC `007`, xóa `password_compromised_at` | SC-004, SC-001 / Kịch bản 1, 5 (biên 14/15/128/129, NFC/NFD, fail-secure `503` Bước 3, `A-03` tương thích `007`+`008`+`PWD-005`) |
| **FR-011, FR-012, FR-020** | Bảo toàn mật khẩu/MFA/phiên qua Bước 2 (`FR-012`); Bước 3 `DELETE sessions RETURNING id, token`, **`revokedClientSessionMatched → currentClientSessionInvalidated` (`H3`)**, `AUTH_LOCK_NAME` + guard `[getSession(), cleanup)` khi thiếu Web Locks, **`logout-current <= 5s` (`M4`)**, **CDC/10s watermark/15s heartbeat (`M4`)**, **`POST /revocations/ack` (`H5`)**, **`authorize-core-action` 0 fallback + lock contention (`H4`)**, Gate 2 Mobile `user_{uid}_session_{sid}` (`M1`) | SC-005 / Kịch bản 1, 6 (kiểm `revokedClientSessionMatched`, cửa sổ `[getSession(), cleanup)` B & `A_new`, dừng CDC khi Kafka UP, `logout-current <= 5s`, `ack` 409/403/404 & `410` giữ `DEGRADED_SYNCING`, `authorize-core-action` sai ngữ cảnh/cặp `503` & 2 thứ tự tranh chấp lock) |
| **FR-013, FR-014** | Re-check sau khóa `users.status`, `email`, `email_version`, `issued_at > security_locked_at`, `intake_seq`; giữ nguyên `emailVerified`, `two_factors`/`two_factor_backup_codes`, `PENDING_CLOSURE`, `Q163` | SC-001, SC-004, SC-005 / Kịch bản 1, 4 (`Pha B` đảo `I1`/`I2`, bảo toàn `A-02`/`A-04`, hậu mở khóa Bước 2 & 3) |
| **FR-015, FR-016** | `audit_outbox_events` bắt buộc tại nguồn cho Bước 2 (`PASSWORD_RESET_OTP_VERIFIED`), Bước 3 (`PASSWORD_RESET_COMPLETED`), `SESSION_LOGOUT_COMPLETED`, `no-referrer`/`no-store`, lọc telemetry, `Caddy → Edge Signer → BFF` 4 route, **`confirm` `429` bucket `< 5m` (`M3`)**, **`F4-3` Bước 2 & 3 (`M3`)**, `parseStrictIsoUtcTimestamp` (`M5`) | SC-006 / Kịch bản 7, 8 (audit fail Bước 2 rollback + `503`; `F4-3` Bước 2 & Bước 3; `confirm` `429` tách `IP`/`grantPrefix` TTL `< 5m` + DB nguyên; `grantExpiresAt` sai lịch `500`; direct-to-BFF `503` + `0` sentinel) |
| **FR-017, FR-018, FR-019, FR-021** | Semantic autocomplete theo bước, CSS Modules `S31`, nút Khách `D-01`, **Mobile tách cooldown vs `estimatedOtpWindowEndMs` (`M1`)**, **full `@axe-core/playwright` WCAG 2.0–2.2 A/AA + tách `320px`/`200%` + dán/focus/live (`M6`)**, Mobile rotation/Dynamic Type/Font Scaling + khoảng trống Android thật `NFR-PERF-02`, **Gate 1 trước Đợt 2 Mobile** | SC-007, SC-008 / Kịch bản 8 (full axe tags `wcag2a..wcag22aa`, `320px` & `200%` tách biệt, Đợt 2 Mobile 4 ca Mail + phát hành trễ + no-issue + đổi đồng hồ + OS kill Bước 3 + Gate 2 `SecureStore`/`MMKV` + rotation/Dynamic Type/Font Scaling + báo khoảng trống Android thật) |

---

## Complexity Tracking

*Không phát hiện vi phạm Constitution nào cần xin ngoại lệ.* Toàn bộ thiết kế tuân thủ database riêng từng service, Outbox CDC + HTTP nội bộ thay cho 2PC/SQL chéo. Các bảng/cơ chế bổ sung (`password_recovery_intake_requests`, `password_recovery_verify_intakes`, `password_recovery_reset_grants`, `claim_check_payloads`, `identity_revocation_consumer_checkpoints`, `core_applied_revocation_seqs`, `core_revocation_sync_state`, `audit_outbox_events`, `email_webhook_events`) đều xuất phát trực tiếp từ `004-service-decomposition`, `NFR-SEC-01 §9.14.11–15`, `NFR-SEC-02`, bảo vệ OTP 6 số, Anti-enumeration 2 bước và đối soát webhook idempotent.

---

## Cổng Kiểm soát trước Bước `/speckit-tasks` & Triển khai

1. **Trạng thái các Cổng Quyết định (`R1`, `H1`, `R5`, `R7`, `R11` — đã chốt Đợt 1 ngày `2026-11-30`)**:
   - **Cổng 0 — Điểm `H1` ĐÃ CHỐT ngày `2026-11-30` (`FR-003` Row 4 [spec.md](spec.md))**: Chủ sở hữu dự án phê duyệt trả **`400 INVALID_OR_EXPIRED_OTP`** trung tính (đạt parity hoàn toàn với nhánh không tồn tại tài khoản) kết hợp dấu phong tỏa bền vững PostgreSQL (`PROCESSING_OTP` / `QUARANTINED` → `ATTEMPT_TRACKING_UNCERTAIN`) cho lỗi cục bộ sau phân nhánh khi ghi lượt sai `1..4`, thu hồi Claim Check lần `5` hoặc mất ACK lượt sai; giữ `503` cho lỗi trước phân nhánh và lỗi sau khi khớp đúng OTP (`CONSUMED`/grant/`AUD-03`).
   - **Tình trạng Phê duyệt Plan & Tasks (`R1`)**: Ngày `2026-11-30`, Chủ sở hữu dự án duyệt mở triển khai **Đợt 1 (`T001–T044` + cài `.venv` Python)** trên nhánh `chore/sakuga-motion-alignment` kèm chốt `Bảng A v0.4.1`, `otpDedupWindow = 24h` (`R7`), `Q4` hậu mở khóa, trần `+60m` Claim Check, hợp đồng nội bộ `authorize-core-action`/`/revocations/ack`/`reseed`, `SESSION_LOGOUT_COMPLETED`, `DDL 006 -> 008`, và **tạm miễn cổng Figma `T018`** để dựng Web UI bám thẳng `spec.md` + 7 điểm [sources.md](sources.md). Vẫn khóa `T045` (chờ 3 handler `cinema-core` `R5`) và Đợt 2 Mobile `T047–T052` (chờ Gate 1 + `Mobile API Gateway` `R11`).
   - **Benchmark & Artifact Qualification (`Low` — `T001`)**: Lệnh benchmark `Argon2id p=4` (`TECH-PROP-09`) vs `p=1` chạy qua Vitest/Node trên **`services/identity-service`** (`node --experimental-strip-types services/identity-service/scripts/benchmark-argon2id.ts` hoặc `vitest run tests/password-hash-benchmark.test.ts` trên `Node >=24.19.0 <25`, `@node-rs/argon2 2.2.2`, `m=65536 KiB, t=3`), **ghi nhận kết quả & bằng chứng qualification vào báo cáo PR triển khai / báo cáo Gate 1** (không lưu tiến độ thực thi vào `tasks.md`).
2. **Sửa Figma `S31` (`7` điểm `sources.md:48`), Dependency Core (`R5`) & Phân tách Gate 1 → Đợt 2 (Mobile Gate 2 `R11`)**:
   - **Cổng Figma Web (`S31`, node `973:5686`) trước khi code UI Web**: Hoàn tất đủ **7 đầu việc Figma `S31`** khớp `sources.md:48`:
     1. Bước 1–2 bỏ *Số điện thoại* → **chỉ Email (`ACT-MAIL`)**, sửa nút quay lại thành ***"Thay đổi địa chỉ email"***;
     2. Bỏ toàn bộ nhãn/nút **`DEMO` / `ĐIỀN 6 SỐ MẪU` / `MÔ PHỎNG`** (`973:5820`), **bổ sung nút Gửi lại mã OTP + đếm ngược**;
     3. Đổi *"[ Bỏ qua bước này và tiếp tục đặt vé với tư cách Khách ]"* → ***"Khám phá phim với tư cách Khách"*** (chỉ mở `D-01`, `0` đặt vé E2E);
     4. Giữ card Hotline **`1900-CINORA`** theo `Q5`, **thay tiêu đề & nội dung *"Cần hỗ trợ đổi mật khẩu khẩn cấp?"* (`973:5786`, `973:5791`–`973:5792`) bằng hỗ trợ CSKH chung khớp `Q163`** (không cấp OTP / đặt lại hộ qua tổng đài);
     5. Đổi quy tắc & thanh đo `8 ký tự` (`973:5785`, `973:5801`, `973:5805`) → **`15–128` ký tự NFC theo `PWD-001…004`**;
     6. Sửa `973:5779` & `973:5827` bỏ *"& Đăng nhập ngay"* / *"& Đăng Nhập"* → CTA ***"Lưu mật khẩu mới"***, vô hiệu mọi phiên cũ & về **`A-03`** (`NFR-SEC-01 §9.14.9`);
     7. **Header ở `A-05` giữ ngữ cảnh chưa đăng nhập (`ACT-GUEST`)** (bỏ badge `3 mới / Tài khoản`), email hiển thị ở Bước 2 chỉ lấy từ chuỗi client vừa nhập ở Bước 1.
   - **Gate 1 (Web + Backend MVP)** → hoàn tất deadlock chaos, Kịch bản 1–8 cho Web + Backend (**`T045` bị chặn thêm bởi dependency gói Core booking handlers thật `CREATE_HOLD` / `CREATE_ORDER` / `CREATE_PAYMENT_INTENT` `R5`** do `a660147`/`HEAD` chưa có code Core runtime) và regression `apps/customer-web` (`npm test`, `npm run test:contracts`, `npm run test:all`, `typecheck`, `build`).
   - **Đợt 2 (Mobile Native — Gate 2 `M1`, `R11`)** → chỉ mở sau Gate 1 (`T046`), sau **dependency thượng nguồn `Mobile API Gateway`** *(chưa hiện hữu tại `a660147`/`HEAD`)* và chốt 4 đầu vào bắt buộc Mobile: (i) Mobile API Gateway chuẩn hóa canonical IP (`X-Original-Client-IP` + `mTLS`/`INTERNAL_SERVICE_KEY`/`TRUSTED_MOBILE_GATEWAY_CIDRS`), (ii) credential `SecureStore` cho Native `/confirm`, (iii) đối chiếu `DELETE ... RETURNING id, token` tại Identity xuất nội bộ `revokedClientSessionMatched` để **Mobile API Gateway** ánh xạ sang `currentClientSessionInvalidated` (`500` nếu thiếu, `0 Set-Cookie`), (iv) dọn riêng namespace `user_{uid}_session_{sid}` trong `SecureStore`/`MMKV` (**cộng thêm quyết định PO tùy chọn nếu về sau Spec muốn đồng hồ Bước 1 chính xác từ server thay cho `estimatedOtpWindowEndMs`**); nghiệm thu `Expo SDK 58.x`, Figma Mobile, 4 ca Mail + đổi đồng hồ + OS kill Bước 3, xoay màn hình, Dynamic Type, Font Scaling, VoiceOver/TalkBack và báo rõ khoảng trống thiết bị Android thật (`NFR-PERF-02`).
3. **Các Đề xuất Liên dịch vụ & Vận hành Còn Chờ Chốt trước khi bật thực thi / production**:
   - **Cổng 1 — Hợp đồng nội bộ mới Core ↔ Identity (`POST /api/v1/internal/auth/authorize-core-action`)**: Thay hoàn toàn fallback `007` (`0` fallback cho `CREATE_HOLD`/`CREATE_ORDER`/`CREATE_PAYMENT_INTENT`), `mTLS + Key + CIDR` & `HTTP 200 + ALLOWED` khớp `(action, sub, sid, sessionEpoch)`.
   - **Cổng 2 — Hợp đồng `POST /api/v1/internal/revocations/ack` (`service_principal` + `0 <= acked <= last_seq`) & Giao thức `reseed` sau `410 REVOCATION_HISTORY_PRUNED`**.
   - **Cổng 3 — Trần giữ metadata cấu hình `claim_check_payloads`**: Đề xuất **`expires_at + 60 phút`** trước xóa cứng (`404 CLAIM_PURGED_OR_UNKNOWN`) — cần **PO & Security / Data Governance Lead** xác nhận trước khi bật job xóa ở production.
   - **Cổng 4 — Bộ tham số `Bảng A v0.4.1` + `H1` (`FR-003` Row 4) + `R7` (`otpDedupWindow = 24h`) + Quy tắc hậu mở khóa (`Q4`) + `SESSION_LOGOUT_COMPLETED` + Hợp nhất DDL `006 -> 008` (`R3`)**: Chờ xác nhận trước mở triển khai tương ứng.
   - **Cổng 5 — Hạng mục Bảng B còn bước Qualification**: Benchmark sản xuất `Argon2id p=4` (`TECH-PROP-09`) vs `p=1` (`T001` PR report) và qualification `Expo SDK 58` (`T047`).
4. **Quản lý bằng chứng & phạm vi**: Chỉ kết luận đạt cho từng nền tảng khi đã chạy đầy đủ kiểm chứng theo [quickstart.md](quickstart.md), phân tách rạch ròi kết quả kiểm tra tài liệu/contract chạy được ngay với các kịch bản runtime chờ triển khai, và giữ nguyên quy tắc không tự mở Issue/PR hoặc commit/push khi chưa được giao.
