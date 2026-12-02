# Technical Research: Customer Email Verification (A-02)

**Feature**: `009-email-verification`  
**Date**: `2026-11-30`  
**Spec**: [spec.md](./spec.md)

## 1. Resend Node.js SDK, Idempotency & Signed Webhooks (`ADR-0018`, Q4.1)

- **Decision:** Sử dụng gói chính thức `resend` (`Resend` Node.js SDK) trong `services/notification-service` cho cả môi trường phát triển (`docker-compose.dev.yml`) và sản phẩm (`docker-compose.prod.yml`), tuyệt đối không thêm container hộp thư giả lập (Mailpit/MailHog).
- **Verified API & Idempotency (Context7 `/websites/resend`):**
  - Gửi thư qua `resend.emails.send({ from, to, subject, html, text }, { idempotencyKey })`.
  - `idempotencyKey` có độ dài 1–256 ký tự và hiệu lực 24 giờ trên Resend API (`email-verification/${intentId}` hoặc `email-verification/${intentId}/r${attemptNumber}`). Chọn **`email-verification/${intentId}`** theo cùng một ý định chuyển phát hợp lệ để nếu Node/DB sập ngay sau khi Resend nhận lệnh thì lượt chạy phục hồi gửi cùng `idempotencyKey` không phát sinh email trùng lặp (`409 concurrent_idempotent_requests` được xếp vào nhánh thử lại an toàn).
  - Bắt buộc phân biệt `{ data, error }` từ Resend SDK: `429` và `5xx` thuộc lỗi tạm thời retryable (`FAILED_RETRYABLE`); lỗi `4xx` cấu hình/địa chỉ không hợp lệ (`422`/`400`) xử lý đúng trạng thái lỗi không lặp vô hạn.
- **Signed Webhook Verification (`POST /api/v1/notifications/webhooks/resend`):**
  - Đọc **raw UTF-8 request body trước khi `JSON.parse`** (parsed + re-stringified JSON làm gãy chữ ký Svix).
  - Đọc bắt buộc ba header `svix-id`, `svix-timestamp`, `svix-signature` (thiếu -> `400`).
  - Xác thực chữ ký bằng `resend.webhooks.verify({ payload: rawBody, headers: { id, timestamp, signature }, webhookSecret })`; lỗi chữ ký -> `400`/`401` và ghi cảnh báo bảo mật không chứa payload thô/email.
  - Chống phát lại & nhảy lùi trạng thái: khóa theo `(provider_event_id)` duy nhất trong `notification_webhook_events` và áp máy trạng thái đơn điệu trên `email_dispatch_intents`.
  - Resend trả tag gửi thư trong `data.tags` của webhook. A-02 chỉ dùng UUID ý định chuyển phát để liên kết bằng chứng khi mất phản hồi gửi. Khi thử lại, giữ nội dung ban đầu cùng khóa idempotency. [Webhook Resend](https://resend.com/docs/webhooks/emails/delivered) · [Idempotency của Resend](https://resend.com/docs/dashboard/emails/idempotency-keys)
- **Test Isolation (`OBS-06`):**
  - Không bao giờ cấu hình khóa Resend thật hoặc phát email ra Internet trong Vitest / Testcontainers / Playwright CI.
  - `NotificationService` tiêm cấu hình `RESEND_BASE_URL` (mặc định `https://api.resend.com`; chỉ ghi đè sang `http://127.0.0.1:<testPort>` trong harness test để chạy thật SDK HTTP + header `Idempotency-Key` + test tạo chữ ký `svix` với `resend.webhooks.verify`) hoặc test provider cục bộ rõ ràng khi chạy mock unit test.

## 2. Transactional Outbox -> Debezium PostgreSQL CDC -> Apache Kafka KRaft -> Notification Consumer (`ADR-0007`, Q4.2B)

- **Decision:** Hoàn thiện trọn chuỗi bất đồng bộ từ `Identity Service` tới `Notification Service` theo mô hình **Claim Check (`TECH-PROP-03`)**:
  - PostgreSQL (`postgres`, `postgres:16-alpine`) chạy với `-c wal_level=logical -c max_wal_senders=4 -c max_replication_slots=4`.
  - Migrations `0004`–`0005` của Identity chốt publication `identity_outbox_pub` với `publish = 'insert'` và bộ lọc `aggregate_type = 'notification'`. Connector dùng thêm truy vấn snapshot với cùng bộ lọc.
    - *Lý do chọn PostgreSQL Publication row filter:* `A-01` (`register-customer.ts`) hiện đang ghi sự kiện `CUSTOMER_REGISTERED` (`aggregate_type = 'USER'`) vào cùng bảng `outbox_events` (và test `register.integration.test.ts` đang kiểm bảng này). Bộ lọc publication và snapshot giữ các sự kiện A-01 ngoài luồng Kafka dành cho Notification. Phạm vi quyền đọc bảng của vai trò CDC được mô tả tại [ADR-0007](../../06-decisions/0007-transactional-outbox-debezium-kafka.md).
  - **Debezium Connect (`quay.io/debezium/connect:3.0`)**: chạy trên Kafka KRaft (`apache/kafka:3.9.0`). [Cấu hình connector](../../../infra/debezium/identity-outbox-connector.json) dùng `EventRouter` để phát payload sang `outbox.event.notification`. `aggregate_id` là mã Claim Check. Mốc phát hành và hết hạn nằm trong payload sự kiện.
  - **Notification Consumer (`kafkajs`):**
    - Dùng `kafkajs` consumer group `notification-service-email-dispatcher`, `autoCommit: false` (hoặc commit sau khi ghi bền idempotent vào `inbox_consumer_dedupes` + `email_dispatch_intents` trong một PostgreSQL transaction).
    - Nếu sự kiện đã tồn tại trong `inbox_consumer_dedupes` (`ON CONFLICT DO NOTHING`), bỏ qua sạch sẽ không tạo intent thứ hai.
- **Internal Claim Check & Worker Fencing (`R2-N03`):**
  - Notification DB (`email_dispatch_intents`, `email_delivery_attempts`) không bao giờ lưu `toEmail` hay `otp`.
  - Worker chu kỳ lấy tối đa N intent tới hạn (`PENDING` hoặc `FAILED_RETRYABLE` với `next_retry_at <= now()`), cướp quyền xử lý bằng `UPDATE ... SET status = 'SENDING', lease_token = $token, lease_expires_at = now() + interval '30 seconds' WHERE id = $id AND (lease_token IS NULL OR lease_expires_at < now()) RETURNING *`.
  - Ở **mỗi lượt gửi**, worker gọi `POST /api/internal/claim-check/consume` với `X-Claim-Check-Key` và `X-Service-Id: notification-service`. Production xác thực CA nội bộ và tên máy chủ Identity qua HTTPS (TLS-B). Chi tiết nằm trong [hợp đồng endpoint](contracts/endpoints.md).
  - Identity giữ khóa ngoại mã hóa `CLAIM_CHECK_ENCRYPTION_KEY` (AES-256-GCM trên `claim_check_payloads.encrypted_payload`), xác minh lại nguyên tử điều kiện hiện hành (`user.status = 'ACTIVE'`, `emailVerified = false`, `user.emailVersion === challenge.emailVersion`, `challenge.status = 'PENDING'`, `challenge.expiresAt > now`). Nếu không thỏa, Identity trả `410` (`deliver: false`), Notification đánh dấu intent `CANCELLED` (chốt CAS theo `lease_token`) và hủy gửi ngay. Nếu mất liên lạc Identity, worker **không** dùng dữ liệu cũ (không giữ trong bộ nhớ giữa các lượt!), cập nhật `FAILED_RETRYABLE` với `next_retry_at` backoff tới `maxAttempts` (`5`), quá ngưỡng chuyển `EXHAUSTED` + log cảnh báo vận hành `BR-33`.

## 3. OTP Security, Anti-Enumeration, Concurrency & Fail-Closed Rate Limiting (`A-02` Core Invariants)

- **Decision (Storage & Hashing):**
  - Sinh mã OTP 6 chữ số bằng `crypto.randomInt(0, 1_000_000).toString().padStart(6, '0')` (CSPRNG, giữ nguyên `0` ở đầu).
  - Băm OTP bằng `HMAC-SHA256` có `OTP_HMAC_SECRET` trên thông điệp gắn ngữ cảnh: `${challengeId}:${purpose}:${userId}:${emailVersion}:${otp}`, so khớp bằng `crypto.timingSafeEqual`. Lộ DB không thể thử ngoại tuyến mà không có pepper bí mật máy chủ.
  - Lưu thử thách trong bảng riêng **`email_verification_challenges`** kèm partial unique index `(user_id, purpose) WHERE status = 'PENDING'`. Mọi phát hành OTP `A-02` (`EMAIL_VERIFICATION`) khóa theo `pg_advisory_xact_lock(hashtext(userId || ':EMAIL_VERIFICATION'))`, chuyển bản ghi `PENDING` cũ -> `SUPERSEDED` (và đánh dấu các Claim Check liên kết không còn hiệu lực) rồi tạo đúng một bản ghi `PENDING` mới (hạn `now + 15 minutes`). `A-02` không động chạm `PASSWORD_RESET` (`A-05`).
- **Two-Layer Rate Limiting & Cooldown (Fail-Closed on Verify):**
  - **Public Request / Resend (`POST /api/v1/identity/email-verification/request`):**
    - Redis Lua kiểm hạn mức IP `ev:req:ip:${hmacIp}` (`10 / 15 phút`) và email `ev:req:id:${hmacEmail}` (`5 / 15 phút`). Sau đó Identity lưu yêu cầu đã mã hóa trước khi tra tài khoản. Tác vụ nền kiểm khoảng cách 60 giây từ lần phát hành trước theo mốc tiếp nhận.
    - **Uniformity rule:** Bất kể email có tồn tại hay thuộc trạng thái `ACTIVE verified` / `LOCKED` / `PENDING_CLOSURE` / `DELETED`, đều kiểm tra/cập nhật hạn mức và trả chung `200 OK` `{ accepted: true, message: UNIFIED_VERIFICATION_RESEND_MESSAGE, cooldownSeconds: 60 }` (hoặc `429` nếu chạm quota chung trên `ev:req:ip` / `ev:req:id`, hoặc `503 SERVICE_DEGRADED` nếu Redis/DB bắt buộc gặp lỗi — không bao giờ rò lỗi chỉ xuất hiện ở nhánh có tài khoản).
  - **Verify OTP (`POST /api/v1/identity/email-verification/verify`):**
    - Lua atomic Redis checks trên IP key `ev:ver:ip:${hmacIp}` (`20 / 15m`) và Identity email key `ev:ver:id:${hmacEmail}` (`15 / 60m` xuyên mọi lần phát hành OTP/tab/IP).
    - **Fail-Closed:** Khi `requireStrictLimiter` bật (production / Redis configured) mà Redis lỗi -> trả `503 SERVICE_DEGRADED` trước khi chạm nhánh tài khoản, giữ đồng nhất 100% giữa email thật và không tồn tại.
    - Xác thực OTP bên trong transaction khóa `SELECT ... FOR UPDATE`:
      - Nếu OTP sai, tăng `failed_attempts` và chuyển `REVOKED` nguyên tử ở lần thứ năm. Lỗi riêng ở audit từ chối vẫn giữ việc đếm đã lưu. Không xác nhận được ghi bền bộ đếm thì trả `503 SERVICE_DEGRADED`. 11 ca từ chối nghiệp vụ trả `400 EMAIL_VERIFICATION_REJECTED` theo hợp đồng chung. Xem [cách đo độ trễ](quickstart.md).
      - Nếu OTP đúng (và `user.status = 'ACTIVE'`, `!user.emailVerified`, `user.emailVersion === challenge.emailVersion`, `challenge.expiresAt > now`): cập nhật `challenge.status = 'CONSUMED'`, `users.emailVerified = true`, `users.emailVerifiedAt = now`, và chèn bản ghi vào **`audit_outbox_events`** trong cùng transaction (`NFR-SEC-02` Option A — nếu chèn bảng audit nguồn lỗi, cả transaction rollback giữ `emailVerified = false`!).
- **Dual Session Semantics (`3.1A`):**
  - Unauthenticated (`POST /api/auth/verification/verify` không có session cookie): `0 Set-Cookie` headers; UI xác nhận thành công + điều hướng `/auth/login`.
  - Authenticated (`POST /api/auth/verification/verify` kèm session cookie hợp lệ): BFF phân giải phiên qua `identity-client.getSession()`, kiểm tra/khóa chặt `email` đích bằng `session.user.email` (nếu client gửi email khác session -> `403 USER_MISMATCH`), giữ nguyên cookie phiên hiện tại, gọi Identity cập nhật `emailVerified = true`, sau đó client gọi `session.refresh()` (`GET /api/auth/get-session`) nhận ngay `user.emailVerified = true` -> mở khóa đặt vé tức thì!

## 4. Customer Web UI & Accessibility (`5A`, `DESIGN.md`, `motion-design.md`, `NFR-ACC-01`)

- **Decision:** Sử dụng hoàn toàn CSS Modules + token `DESIGN.md` (`#000000`, `#181818`, `#303030`, `#DA291C`, góc `0px`, font-variant-numeric `tabular-nums`), khung `AuthStageFrame` / `AuthStageLeft` / `AuthSecurityPledge` giống `ForgotPasswordView` tại route mới `/auth/verify-email`.
- **OTP 6-Box Component & Accessibility:**
  - 6 `<input inputMode="numeric" autoComplete="one-time-code" maxLength={1} />` có `aria-label="Chữ số OTP thứ N trên 6"` nằm trong `<fieldset>` / `role="group"`, hỗ trợ dán (`onPaste`) chuỗi 6 chữ số (kể cả `012345` hoặc `012-345` với khoảng trắng/gạch nối), tự động lùi focus khi nhấn `Backspace`, hỗ trợ mũi tên Trái/Phải.
  - Bộ đếm cooldown `60s` hiển thị bằng văn bản tĩnh `Gửi lại sau 60s` ngoài vùng `aria-live` — chỉ thông báo `aria-live="polite"` một lần khi chuyển trạng thái ("Đã gửi yêu cầu mã xác minh..." hoặc "Bạn đã có thể gửi lại mã") để tránh trình đọc màn hình đọc chen mỗi giây (`FR-013`).
- **Sakuga Motion Rule (`motion-design.md#L259`):** Nút gửi lại ở `RegistrationSuccessView` (và nút gửi/gửi lại tương ứng) được phép dùng `data-sakuga-button` khi trạng thái là `'available'` nhưng **tuyệt đối không gọi `done()`** (không khẳng định hoàn tất giao dịch cho thao tác gửi lại trung tính). Tôn trọng `@media (prefers-reduced-motion: reduce)`.
- **Booking Unverified Gate (`FR-008`):** Trong `SeatSelectionView`, khi tài khoản đã đăng nhập chưa xác minh tiếp tục đặt vé hoặc API giữ ghế trả `403 EMAIL_VERIFICATION_REQUIRED`, hiển thị cảnh báo Ferrari Dark Cinema ngay tại màn hình kèm nút `<Link href="/auth/verify-email?returnTo=...">Xác minh email ngay</Link>` (kiểm tra `returnTo` chỉ cho phép path nội bộ bắt đầu bằng `/` và không bắt đầu bằng `//` để chặn open redirect).
