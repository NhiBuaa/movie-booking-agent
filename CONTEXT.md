---
status: active
last_verified: 2026-12-01
---

# Current Project Context

## Current Phase

- **Stage:** Customer Web và Identity có đăng nhập (`A-03`), đăng ký (`A-01`) và [A-02 Giai đoạn 1](docs/05-specs/009-email-verification/spec.md) trên `main`. Wave 1 [A-05](docs/05-specs/008-password-recovery/spec.md) và Sakuga đã vào `main` qua [PR #25](https://github.com/NhiBuaa/movie-booking-agent/pull/25).
- **B-02:** [Hồ sơ SDD](https://github.com/NhiBuaa/movie-booking-agent/pull/33) đã qua Pre-implementation Readiness và được bàn giao với [baseline bàn giao #41](https://github.com/NhiBuaa/movie-booking-agent/commit/d1a11d5fd5da344bdde7b697ef5fd605ce226e03). B-01/Core giữ đường tích hợp chung. Phạm vi Implement B-02 cần quyền thực thi riêng. Các ca kiểm trên môi trường đích thuộc Milestone B.
- **Active Playbook:** [Phát triển tính năng](docs/07-guides/feature-development-playbook.md) cho phần
  triển khai tiếp theo, trên nền [mô hình use case](docs/03-product/use-cases.md) đã chốt.
- **Work Tracking:** Phạm vi, tiến độ và kế hoạch nằm trong Issues; thay đổi và kiểm chứng nằm trong PR.

## Boundary & Surface

- **Project Name:** movie-booking-agent
- **Has UI Surface:** True
- **Platform Architecture:** Bốn app `customer-web`, `customer-mobile`, `organizer-web`, `organizer-mobile`
  theo [ADR-0002](docs/06-decisions/0002-customer-organizer-app-boundaries.md); backend đích gồm 7 service
  theo [thiết kế microservices](docs/05-specs/004-service-decomposition/spec.md): Cinema Core, Agent,
  Catalog, Identity & Access, Notification, Community và Reporting. Ở mốc Wave 1 A-05 khi merge #25, `services/identity-service`
  đã có runtime `node:http`, Drizzle schema/migrations PostgreSQL, Redis rate limiter và `Dockerfile` cho `A-03`, `A-01` (`007`) và A-02 (`009`) và Wave 1 A-05 (`008`);
  `services/notification-service` (Claim Check, Kafka và webhook Resend), `services/cinema-core`
  (migration `0004`, consumer/sync worker/guard thu hồi phiên chờ 3 handler `R5`), `services/agent-service`
  (Pydantic v2 schema `008` + `pytest`, chưa có FastAPI/LangGraph runtime) và `services/edge-signer` đã có mã nguồn và test
  cho Wave 1 `008`; 3 service còn lại (`catalog-service`, `community-service`, `reporting-service`) vẫn chỉ có README trách nhiệm.
  Hai app Mobile nhắm iOS/Android; phần nhân viên soát vé thuộc Organizer Mobile. Chỉ `apps/customer-web` có mã nguồn + `Dockerfile`;
  ba app còn lại (kể cả `customer-mobile` cho phần `US4` của `A-03`) mới có tài liệu mục tiêu, chưa có build/runtime được xác nhận.
- **Target Product:** Một đơn vị/chuỗi rạp; actor, phạm vi, BR và OPEN do mô hình use case sở hữu.
  Cấu trúc thư mục không chứng minh mọi phân hệ đã vận hành.

## Current State

Các ghi nhận dưới đây lấy từ lần đọc mã tại `549d7b2f76e63aefe34e0c3799c3d28495cdf868` và bộ tài liệu
use case ngày 2026-11-16. Đây là mốc đối chiếu đã ghi nhận, không tái xác nhận code ở commit mới hơn;
không dùng trạng thái checkout khác làm bằng chứng của bản này.

- Web có Route Handlers và adapter mô phỏng; chưa phải tích hợp Cinema Core runtime đã xác nhận.
- Hợp đồng hiện có nằm tại `packages/contracts`. Vai trò, vòng đời vé và phạm vi phương thức thanh toán
  trong code chưa đồng nhất đầy đủ với sản phẩm mục tiêu.
- `DESIGN.md` và `packages/design-tokens/tokens.css` sở hữu thiết kế; `.specify/` chứa hiến pháp/template.
- [Mục 7 của mô hình use case](docs/03-product/use-cases.md#7-hiện-trạng-và-chênh-lệch-so-với-mục-tiêu)
  ghi nguồn và chênh lệch với code. Xác nhận tài liệu không thay cho kiểm thử hoặc chạy ứng dụng.
- Các kết quả kiểm thử từng được báo cáo trước đợt này không được tái xác nhận như kết quả hiện tại.
  Bằng chứng theo đúng bản code thuộc PR tương ứng.

## Active Direction

Dùng mô hình mục tiêu và [bản NFR cơ sở cho demo portfolio](docs/05-specs/nfr/README.md) làm đầu vào cho đặc tả từng tính năng.
Bản NFR ghi các quyết định đã duyệt và [phần cần hoàn thiện trước nghiệm thu](docs/05-specs/nfr/README.md#9173-phần-còn-mở-và-điều-kiện-hoàn-tất-trước-nghiệm-thu).
Trạng thái thực thi và số đo thuộc bằng chứng của từng phiên bản.
Các ranh giới service/dữ liệu/giao tiếp đã chốt được sở hữu bởi
[thiết kế](docs/05-specs/004-service-decomposition/spec.md) và
[quyết định](docs/05-specs/004-service-decomposition/decisions.md) ngày 2026-11-17.
Bản tổng hợp vẫn chờ chủ sản phẩm đọc lại; việc đồng bộ tài liệu không thay trạng thái chấp thuận đó.
Các đặc tả feature tại `docs/05-specs/<feature>/` giữ phạm vi kỹ thuật riêng; thay đổi contracts, phân quyền, giữ ghế và vòng đời vé
phải được thiết kế/kiểm thử theo workflow Spec Kit, không suy ra là đã thực hiện từ lần đồng bộ docs.
[Thiết kế dữ liệu Feature 005](docs/05-specs/005-data-design/spec.md) đã có ERD, từ điển dữ liệu cho
7 database logic, luồng giao dịch và cấu trúc kho hỗ trợ. Xem Mục 1 và 7 của đặc tả để biết phạm vi đã
review, các quyết định kỹ thuật đã duyệt và phần còn chờ nghiệm thu. Migration và kiểm chứng vận hành thuộc giai đoạn triển khai.

## Mốc lịch sử BFF và xác thực khi merge Wave 1 A-05

Tiếp nối mốc [tài liệu BFF gốc `002-web-bff-routes`](docs/05-specs/002-web-bff-routes/spec.md) (`2ce4893d66fa002f88a2208492f9aff19b4252f2`), [đặc tả A-03 (`006-customer-login`)](docs/05-specs/006-customer-login/spec.md) phần **Web + Identity + Docker (`208c2ec0cfd5d7e704c414e5bda62b0e62643790`, PR #12 và bản mở rộng S31 + Email/SĐT `c62949a`, PR #15)** cùng **Wave 1 [đặc tả A-05 (`008-password-recovery`)](docs/05-specs/008-password-recovery/spec.md) (`T001`–`T017`, `T019`–`T044`, merge qua PR #25)** đã thay thế định danh và luồng quên mật khẩu mô phỏng:

- **Identity & Access (`services/identity-service`):** sở hữu Better Auth (`1.7.26`), Drizzle ORM (`0.45.4`), Argon2id (`@node-rs/argon2`), PostgreSQL migrations `0000`–`0002` của `A-03`, migration [`0003_abnormal_mister_fear.sql`](services/identity-service/drizzle/0003_abnormal_mister_fear.sql) của `A-01` (`007`) và migration [`0007_password_recovery_foundation.sql`](services/identity-service/drizzle/0007_password_recovery_foundation.sql) của `A-05` (`008`) (`email_version` + trigger đổi email, `outbox_events` dùng chung cho `CUSTOMER_REGISTERED` / `SECURITY_EMAIL_DISPATCH` / `USER_SESSION_REVOCATION`, bộ bảng MFA `two_factors`/`two_factor_backup_codes`/`two_factor_challenges`, `verifications` OTP, `password_recovery_intake_requests`, `password_recovery_verify_intakes`, `password_recovery_reset_grants`, `password_recovery_claim_check_payloads`, `identity_revocation_watermarks`, `identity_revocation_consumer_checkpoints`, `password_recovery_audit_outbox_events`). Allowlist `node:http` (`src/runtime.ts`) gồm các route `A-03` (`sign-in/identifier`, `sign-in/email`, `get-session`, `session/touch`, `logout-current` đã phát `SESSION_SID_REVOKED`/`SESSION_LOGOUT_COMPLETED`), `A-01` (`POST /api/v1/identity/register` trong [`register-customer.ts`](services/identity-service/src/routes/register-customer.ts) với [`blocklist.ts`](services/identity-service/src/blocklist.ts)/[`data/blocklist/manifest.json`](services/identity-service/data/blocklist/manifest.json) và [`register-limiter.ts`](services/identity-service/src/register-limiter.ts)) và **khi cấu hình `PASSWORD_RECOVERY_OTP_HMAC_KEYS`** sẽ bật 4 route OTP (`POST /api/v1/identity/password-recovery/{request,resend,verify-otp,confirm}`), 6 route nội bộ VPC (`claim-check/:claimId`, `auth/issue-core-assertion`, `auth/authorize-core-action`, `revocations/{watermark,since,ack}`) cùng workers Pha B/heartbeat/cleanup và blocklist fail-secure [`assets/blocklists/manifest.json`](services/identity-service/assets/blocklists/manifest.json). A-02 dùng [các route xác minh email](services/identity-service/src/routes/email-verification.ts) và worker riêng. Đổi mật khẩu (`A-04`), đồng bộ hội viên, MFA cho vai trò vận hành và JWT/JWKS độc lập còn mở.
- **Notification (`services/notification-service`):** đã triển khai migration [`0003_recovery_email_delivery.sql`](services/notification-service/src/infrastructure/db/migrations/0003_recovery_email_delivery.sql), worker Claim Check + MAC `H2` ([`claim-check-email.worker.ts`](services/notification-service/src/application/claim-check-email.worker.ts)), lease reaper, mẫu email HTML/text OTP Ferrari Dark Cinema ([`otp-email-template.ts`](services/notification-service/src/infrastructure/otp-email-template.ts)), adapter [`resend-mailer.ts`](services/notification-service/src/infrastructure/resend-mailer.ts) (tự chuyển sang `https://api.resend.com` khi có `RESEND_API_KEY`, mặc định lùi về `dev-mailbox` ở `dev`), webhook handler Svix `email.failed` ([`resend-webhook.controller.ts`](services/notification-service/src/presentation/http/resend-webhook.controller.ts)) và [`src/runtime.ts`](services/notification-service/src/runtime.ts); A-02 nhận tham chiếu qua Debezium/Kafka, còn A-05 dùng relay và hộp thư thử ở `dev`.
- **Customer Web (`apps/customer-web`):** `AuthSessionProvider` + `/api/auth/[...path]` + [`identity-client.ts`](apps/customer-web/src/server/identity-client.ts) nối tới Identity cho `A-03`; lớp motion dùng chung [`AuthMotionScope.tsx`](apps/customer-web/src/features/auth/components/AuthMotionScope.tsx) và [`ForgotPasswordWizardView.tsx`](apps/customer-web/src/features/auth/components/ForgotPasswordWizardView.tsx) áp dụng Sakuga **Input** (tất cả ô nhập liệu & 6 ô OTP), **Button – Primary** (các CTA gửi form chính, có impact burst + `ドン!` nhưng không gọi `.done()` để bảo toàn chống dò tài khoản), **Button – Secondary** (SSO, hiện/ẩn mật khẩu, *Thay đổi địa chỉ email* và nút gửi lại khả dụng), **Tabs** và **Checkbox** theo [ADR-0037](docs/06-decisions/0037-sakuga-vfx-for-interface-motion.md). Trang `/auth/login` đã đồng bộ Figma S31 (`598:1160`) và logo Cinoragent (`#20`); `/auth/register` (`A-01` / `007`) đã nối Identity qua `POST /api/auth/register`; `/auth/forgot-password` (`A-05` / `008`) đã nối Identity qua BFF + [`recovery-bff-guard.ts`](apps/customer-web/src/server/recovery-bff-guard.ts) + [`session-cache-fence.ts`](apps/customer-web/src/features/auth/utils/session-cache-fence.ts) + [`src/proxy.ts`](apps/customer-web/src/proxy.ts) + `services/edge-signer` (hop nội bộ sau Caddy trong cả hai cấu hình Compose). A-02 hỗ trợ `/auth/verify-email`, Hồ sơ và cổng xác minh trước khi giữ ghế theo `BR-02`. Các route private (`hold`, `orders`, `payment/intent`, `tickets`) xác minh `AuthContext` ở máy chủ và dùng `ownerUserId`.
- **Cinema Core & Adapter giao dịch:** `services/cinema-core` đã triển khai migration [`0004_identity_revocations.sql`](services/cinema-core/src/infrastructure/migrations/0004_identity_revocations.sql), `IdentityRevocationConsumer`, `RevocationSyncWorker` và `SessionFreshnessGuard` + `acquireUserRevocationAdvisoryLock` (`pg_advisory_xact_lock`); tuy nhiên **3 handler đặt giữ/đơn/thanh toán thật (`R5`) và server HTTP Core độc lập vẫn chưa triển khai** (`CINEMA_CORE_URL` chưa đấu nối), nên `apps/customer-web` vẫn giữ in-memory adapter (HMAC webhook + ký vé).
- **Phần A-01 (`007`), A-03 (`006`) & A-05 (`008`) còn mở:** phần Customer Mobile (`US4` `006`, `007`, và Wave 2 `008` `T047`–`T054`, chặn bởi `Mobile API Gateway` `R11` và Gate 1); đồng bộ `loyalty_members` qua Debezium/Kafka CDC; cổng Figma `S31` (`T018`, tạm miễn cho Gate 1); và **đóng Gate 1 `008` (`T045`–`T046`, chặn bởi thiếu 3 handler `R5` của Cinema Core)**.
- **Hợp đồng dữ liệu (`packages/contracts`) & Agent Schemas (`services/agent-service`):** đã có Zod 4 cho `A-03` ([`src/auth/schemas.ts`](packages/contracts/src/auth/schemas.ts)), `A-01` ([`src/auth/registration.ts`](packages/contracts/src/auth/registration.ts)) và `A-05` (`008`) ([`src/auth/password-recovery.ts`](packages/contracts/src/auth/password-recovery.ts)), script xuất JSON Schema Draft-07 ([`export-password-recovery-schemas.ts`](packages/contracts/scripts/export-password-recovery-schemas.ts) -> `generated/password-recovery.schemas.json`) và model Pydantic v2 tương đương tại [`password_recovery.py`](services/agent-service/src/schemas/password_recovery.py) kèm `pytest`; các nhóm DTO domain ngoài auth/recovery và runtime FastAPI/LangGraph của Agent chưa triển khai.

## Xác minh email A-02

- Identity phát hành OTP khi tạo tài khoản qua A-01, tiếp nhận yêu cầu gửi lại công khai trước khi tra tài khoản và kiểm OTP đồng bộ. Khách giữ trạng thái chưa đăng nhập sau khi xác minh. Người đang đăng nhập có thể làm mới `emailVerified` trong phiên hiện hành.
- Notification nhận tham chiếu Claim Check qua Debezium/Kafka, lấy nội dung từ Identity cho mỗi lần gửi và chuyển phát qua Resend. Production dùng HTTPS nội bộ theo TLS-B. Xem [quickstart A-02](docs/05-specs/009-email-verification/quickstart.md).
- Customer Web có `/auth/verify-email`, gửi lại từ màn sau đăng ký và hồ sơ, cùng luồng quay lại chọn ghế khi xác minh xong. Cổng `BR-02` tại API Web áp dụng trên adapter mô phỏng. Customer Mobile (`T025`) thuộc Giai đoạn 2.

## Known Limitations

- Adapter ghế/đơn/thanh toán trong Web dùng dữ liệu in-memory và fixture; chưa có bằng chứng giao dịch thật.
- Mẫu ghế và UI fixture hiện chưa thống nhất; mục tiêu là sơ đồ theo phòng, không cố định 64 ghế.
- `ETicketDto` còn trạng thái chung và yêu cầu soát chưa chọn tập ghế; chưa đại diện đầy đủ soát/hủy một phần.
- Ba role hiện tại chưa xác định ánh xạ cho các vai trò vận hành mục tiêu.
- Logic chat hiện ở client theo quy tắc; Cloudflare Workers AI + GPT-OSS 120B đã được chọn tại
  [ADR-0012](docs/06-decisions/0012-cloudflare-workers-ai-and-gpt-oss-120b.md), chưa xác nhận tích hợp runtime.
  A-02 và A-05 dùng Resend theo [ADR-0018](docs/06-decisions/0018-resend-for-transactional-email.md). Bộ kiểm thử dùng đích HTTP cục bộ. Nghiệm thu chuyển phát thật, cụm CDC/TLS-B và đích nhận audit/cảnh báo còn mở.
  A-05 có mẫu email OTP Ferrari Dark Cinema và đường gửi qua `dev-mailbox` để kiểm thử cục bộ.
- R2 Standard và Cloudflare Images đã chọn cho ảnh danh mục tại
  [ADR-0019](docs/06-decisions/0019-r2-and-cloudflare-images-for-catalog-media.md);
  Catalog sở hữu nội dung/metadata ảnh phim, Core giữ snapshot theo suất; chưa cấu hình upload/biến thể/cache hoặc xác nhận runtime. Trailer dùng URL/embed nguồn ngoài.
- OpenTelemetry + Grafana Alloy + Grafana Cloud đã chọn cho quan sát nền tảng tại
  [ADR-0020](docs/06-decisions/0020-opentelemetry-alloy-and-grafana-cloud.md), giữ LangSmith riêng cho Agent.
  Chưa chọn gói/topology hoặc xác nhận instrumentation, dashboard/cảnh báo và telemetry runtime.
- Bộ kiểm thử mục tiêu đã chọn tại [ADR-0021](docs/06-decisions/0021-layered-testing-stack-for-platform.md).
  Đã cài và kích hoạt **Vitest, React Testing Library, Playwright (`@axe-core/playwright`) và Testcontainers (Node)** cho
  `packages/contracts`, `services/identity-service`, `services/notification-service`, `services/cinema-core`, `services/edge-signer`,
  `packages/test-harness` và `apps/customer-web` cùng suite `node:test`, đồng thời đã cài và chạy **`pytest` + Pydantic v2** trong `.venv` cho
  `services/agent-service/tests` (phần schema `008`); đã có kịch bản tải [`recovery-timing-equivalence.k6.js`](scripts/perf/recovery-timing-equivalence.k6.js)
  nhưng chưa chạy CLI `k6` trực tiếp; phần Jest/jest-expo/RNTL/Maestro (Mobile) và Testcontainers Python chưa cài đặt hoặc chạy.
- GitHub Actions với GitHub-hosted Linux, Buildx/BuildKit và GHCR đã chọn tại
  [ADR-0022](docs/06-decisions/0022-github-actions-buildx-and-ghcr-for-ci.md).
  [Workflow CI nền](.github/workflows/ci.yml) kiểm `test:all`, `test:identity:unit`, `test:identity` (Testcontainers), kiểu TypeScript,
  build Customer Web, cấu hình/build Docker Compose và tài liệu (`check-kit.ps1`) cho PR vào `main`/push `main`.
  Đã có [`apps/customer-web/Dockerfile`](apps/customer-web/Dockerfile), [`services/identity-service/Dockerfile`](services/identity-service/Dockerfile),
  [`docker-compose.dev.yml`](docker-compose.dev.yml) và [`docker-compose.prod.yml`](docker-compose.prod.yml);
  publish image GHCR, hosting và CD vẫn giữ quyết định hoãn.
- MMKV bật mã hóa + SecureStore giữ khóa đã chọn cho snapshot vé offline trên Customer Mobile tại
  [ADR-0023](docs/06-decisions/0023-encrypted-mmkv-for-offline-mobile-tickets.md).
  Chưa cài/build hoặc kiểm mã hóa/native lifecycle; thiết bị nhân viên vẫn cần Core online khi soát.
- Browser fetch trên Web, expo/fetch trên Mobile và eventsource-parser chung đã chọn cho SSE client tại
  [ADR-0024](docs/06-decisions/0024-fetch-and-eventsource-parser-for-sse-clients.md).
  Chưa viết adapter/kiểm streaming runtime; auth delivery, lifecycle và phục hồi còn cần đặc tả.
- React Hook Form + resolvers + Zod 4 đã chọn cho form nghiệp vụ tại
  [ADR-0025](docs/06-decisions/0025-react-hook-form-and-zod-for-frontend-forms.md), giữ React state cho form nhỏ.
  Chưa cài/migrate form hoặc kiểm SSR/native; Core vẫn kiểm payload/quyền và quyết định giao dịch.
- React Aria Components đã chọn cho nền tương tác Web/Organizer tại
  [ADR-0026](docs/06-decisions/0026-react-aria-components-for-web-ui-primitives.md); giữ CSS modules/tokens
  và component native riêng trên Mobile. Chưa cài, migrate UI hoặc kiểm accessibility/SSR/runtime.
- HTTP trực tiếp + Node fetch/crypto, adapter MoMo/VNPAY riêng đã chọn tại
  [ADR-0027](docs/06-decisions/0027-direct-http-and-node-crypto-for-payment-gateways.md).
  Chưa viết adapter, gọi sandbox/production, xác nhận merchant/phí hoặc vectors; giữ chính sách hoàn còn mở.
- Groq Free GPT-OSS 120B đã chọn làm dự phòng cho primary Cloudflare Free tại
  [ADR-0028](docs/06-decisions/0028-groq-free-for-agent-provider-fallback.md).
  Nếu cả hai không dùng được, mục tiêu là báo Agent gián đoạn/giữ booking trực tiếp; chưa triển khai routing/UI
  hoặc xác minh quota/runtime. Không chấp thuận trả phí; free fallback không là bảo đảm AI 24/7.
- Core SSE + Query snapshot, Redis Pub/Sub fanout, polling fallback/resync đã chọn tại
  [ADR-0029](docs/06-decisions/0029-core-sse-and-query-for-seat-map-synchronization.md).
  Chưa viết endpoint/consumer/client, chọn chu kỳ/freshness hoặc kiểm realtime/multi-replica/runtime;
  PostgreSQL/Core vẫn quyết định ghế và TTL, không chờ Kafka để xác nhận hold.
- Typesense OSS đã chọn làm chỉ mục tìm kiếm phim lexical/vector dẫn xuất tại
  [ADR-0030](docs/06-decisions/0030-typesense-for-movie-search-and-discovery.md), bổ sung ngoại lệ search của ADR-0003.
  Model embedding theo ADR-0033; chưa cài server/client, tạo index, viết consumer, chọn công thức rank hoặc kiểm chất lượng Việt/tải/runtime.
  BFF/UI search hiện vẫn dùng fixture; quyết định không xác nhận nâng cấp đã tích hợp hoặc tracking đã triển khai.
- Phương pháp content-based + hồ sơ phiên/tài khoản đã chọn tại
  [ADR-0031](docs/06-decisions/0031-content-based-and-profile-scoring-for-personalization.md).
  Chưa triển khai profile/ranker/tracking; collaborative chỉ xem xét sau khi có dữ liệu/bằng chứng,
  LLM không là phụ thuộc bắt buộc. Model embedding theo ADR-0033; trọng số và chính sách dữ liệu còn mở.
  Quyền bật/tắt cá nhân hóa và đặt lại dữ liệu đã học được chọn tại
  [BR-40](docs/03-product/use-cases.md#4-quy-tắc-đã-thống-nhất); không xóa đơn/vé.
  Khi đăng nhập không nhập hành vi phiên khách vào hồ sơ tài khoản, giữ hồ sơ hiện có và học tiếp
  sau đăng nhập khi cá nhân hóa được bật theo [BR-41](docs/03-product/use-cases.md#4-quy-tắc-đã-thống-nhất).
  Chưa triển khai control/chuyển phiên hoặc chốt retention, thời hạn phiên khách và xử lý tín hiệu cũ khi đặt lại/bật lại.
  Thứ hạng tìm kiếm ưu tiên truy vấn và tên/alias chính xác; cá nhân hóa giữa kết quả phù hợp tương đương,
  mạnh hơn ở trang khám phá nhưng giữ bộ lọc theo [BR-42](docs/03-product/use-cases.md#4-quy-tắc-đã-thống-nhất).
  Công thức/trọng số/ngưỡng và chất lượng thực tế chưa được xác minh.
- Cloudflare Workers AI API đã chọn làm provider embedding tại
  [ADR-0032](docs/06-decisions/0032-cloudflare-workers-ai-for-managed-embeddings.md), trong allocation miễn phí
  dùng chung với chat. Model `@cf/qwen/qwen3-embedding-0.6b` được chọn tại
  [ADR-0033](docs/06-decisions/0033-qwen3-embedding-for-movie-retrieval.md); chiều vector/preprocessing và adapter chưa kiểm chứng.
  [ADR-0034](docs/06-decisions/0034-backend-orchestrated-external-embeddings.md) chọn backend điều phối API
  và Typesense nhận vector ngoài, không dùng auto-embedding.
  [ADR-0035](docs/06-decisions/0035-search-module-in-cinema-core.md) chọn module Search thuộc Core,
  BullMQ indexing nền từ hợp đồng/sự kiện Catalog, Community và owner liên quan; không SQL chéo. Agent gọi API Core. Cấu trúc module/adapter, giới hạn tài nguyên và cách tách worker còn mở.
  Chưa gọi API, tạo vector/index hoặc cấu hình quota/billing/runtime.
- Thiết kế đích giữ Agent đề xuất → app/BFF thực thi bằng quyền khách và mã thao tác ổn định;
  Notification chuyển phát bất đồng bộ, email bảo mật dùng Claim Check theo mục 4 của thiết kế.
  Identity giữ Better Auth, Notification giữ Resend, Catalog giữ media phim; checkpoint thuộc database Agent. Các lựa chọn này chưa chứng minh đã tích hợp các ranh giới hoặc chọn framework cho năm service bổ trợ.
- [OPEN-01–OPEN-10](docs/03-product/use-cases.md#6-các-quyết-định-còn-mở) được giữ nguyên;
  OPEN-11 giữ phần thiết kế và kiểm chứng còn mở sau [Clarifications của D-01](docs/05-specs/009-movie-cinema-showtime-discovery/spec.md#clarifications) và BR-40–43. Phần còn thiếu bằng chứng tiếp tục được ghi khi đánh giá sẵn sàng vận hành.

## Canonical References

- [Nền tảng dự án](PROJECT-OVERVIEW.md) và [bản đồ tài liệu](docs/README.md).
- [Mô hình sản phẩm](docs/03-product/use-cases.md), [mô tả](docs/03-product/use-case-descriptions.md),
  [thuật ngữ](GLOSSARY.md) và [quy chuẩn UML](docs/04-standards/use-case-modeling.md).
- [Hiến pháp](.specify/memory/constitution.md), [ranh giới hệ thống](docs/02-architecture/system-boundaries.md)
  và [đặc tả nghiệp vụ](docs/05-specs/domain-context.md).
- [Kiến trúc microservices](docs/05-specs/004-service-decomposition/spec.md) và
  [nguồn chấp thuận/lý do](docs/05-specs/004-service-decomposition/decisions.md).
- [Cấu hình agent](.agents/README.md), [chuẩn UI](docs/04-standards/ui-quality.md),
  [chuẩn chuyển động](docs/04-standards/motion-design.md) và [điều phối skill UI](.agents/rules/ui-skill-routing.md).
- [Công cụ phát triển](docs/07-guides/development-tools.md): chọn PRODUCT theo app, quy trình Impeccable/live
  và CodeGraph theo worktree. Cài công cụ/có index không xác nhận code hoặc giao dịch đã vận hành.
- Quản lý công việc và bằng chứng kiểm chứng: GitHub Issues/PRs.

## Chính sách UML đã đồng bộ

Q32–Q172 và xác nhận Q173 đã được đồng bộ trong mô hình/mô tả/BR và PRODUCT. Các nhóm OPEN-01…10
đã có lựa chọn sản phẩm và còn phần đặc tả/kiểm chứng. OPEN-11 về dữ liệu cá nhân hóa vẫn mở.
OPEN-12 đã có [quyết định chuyển dự phòng inference](docs/05-specs/nfr/ai-agent.md#9112-chính-sách-thử-lại-inference-và-chuyển-provider), còn thiết kế và kiểm chứng routing. BR-40…BR-43 là mã mới của bốn BR cá nhân hóa upstream, nội dung giữ nguyên.
Chính sách email lỗi/gửi lại đã chọn ở Q149; gửi email OTP live qua Resend đã smoke test thành công ở `dev`, còn đối soát webhook Svix trên domain `prd` công khai và cấu hình chuyển tiếp `prd` vẫn chưa kiểm chứng.
