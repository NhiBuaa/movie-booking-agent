# Data Model: A-05 — Khôi phục mật khẩu (Customer Web và Customer Mobile)

**Feature**: `008-password-recovery`  
**Date**: 2026-11-30  
**Status**: Phase 1 Design (đồng bộ **`spec v0.4.0` + vá vòng review `v0.4.1`** — `R2` dấu bền PostgreSQL trên `verify_intakes`, `R3` đầy đủ DDL từ baseline `006`/`007` + `005` MFA/`outbox_events` + trigger `email_version`, `R7` `otp_hmac_key_id` chống trùng OTP, `R9` heartbeat nguồn 4 điều kiện, `R10` worker dọn hai bảng intake; **Wave 1 migrations & mã nguồn (`Identity 0004`, `Notification 0003`, `Cinema Core 0004`) đã triển khai và kiểm chứng cục bộ trên nhánh `chore/sakuga-motion-alignment`**, Gate 1 `T045`–`T046` và Wave 2 Mobile `T047`–`T054` còn mở)  
**Authority**: Kế thừa [spec.md](spec.md) `v0.4.0`, [sources.md](sources.md) `v0.4.0`, [Constitution v2.0.1](../../../.specify/memory/constitution.md), [004-service-decomposition](../004-service-decomposition/spec.md), [005-data-design](../005-data-design/spec.md), [006-customer-login/data-model.md](../006-customer-login/data-model.md), [007-customer-registration/data-model.md](../007-customer-registration/data-model.md) và [research.md](research.md).

> **Quy ước chung & Phân định Phạm vi**: Mô hình thiết kế trong `A-05` dùng `UUIDv7` canonical 36 ký tự, `TIMESTAMPTZ` UTC và tag `pwd2-nfc:$argon2id$...` (`p=1`). Các điểm còn chưa thống nhất giữa `005` (`p=4` / tiền tố PK / `VARCHAR(36)`), `006` (`UUIDv7` qua `generateUUIDv7` với fallback `gen_random_uuid()` / `pwd2-nfc:`) và `007` (`UUIDv7` / `$argon2id$` trần / bảng `users` cơ sở) được liệt kê riêng tại **Mục 6 (Danh mục Quyết định Chung toàn Identity)** và **Cổng duyệt `plan.md`** để chốt chung trước migration/code, không tự khóa đơn phương trong `A-05`. Không có khóa ngoại hoặc truy vấn SQL chéo giữa `identity`, `notification` và `cinema_core`.

---

## 1. Kiến trúc ranh giới dữ liệu và luồng trạng thái

```text
+---------------------------------------------------------------------------------------------------+
|                                     IDENTITY SERVICE DB (PostgreSQL)                              |
|  users (email, email_version, email_verified, status ACTIVE|PENDING_CLOSURE|LOCKED|DELETED,      |
|         security_locked_at, session_epoch, last_processed_recovery_intake_seq)                    |
|  accounts (password_hash='pwd2-nfc:...', password_compromised_at)                                 |
|  sessions (006 Better Auth: Session.token, xóa khi thu hồi) | two_factors / backup_codes / challenges |
|  password_recovery_intake_requests (Pha A/B) | password_recovery_verify_intakes (R2 marker/R3 SSoT)|
|  verifications (otp_hmac + key_id, attempt 0..5, target_email_version) | password_recovery_reset_grants|
|  claim_check_payloads (AES-256-GCM, NULL) | outbox_events (005+CDC+heartbeat) | audit_outbox_events  |
+----------------------------------------+-----------------------------------+----------------------+
                                         |                                   |
                         [CDC WAL / Kafka: SECURITY_EMAIL_DISPATCH]          | [CDC WAL / Kafka: USER_SESSIONS_REVOKED, SESSION_SID_REVOKED & HEARTBEAT]
                         [source_event_id + claimId, 0 PII/OTP]              | [Và Watermark Pull API /revocations/*]
                                         v                                   v
+----------------------------------------+------+      +---------------------+----------------------+
|          NOTIFICATION SERVICE DB              |      |             CINEMA CORE DB                 |
|  email_dispatch_intents (UNIQUE source_event, |      |  [pg_advisory_xact_lock(user_id)]          |
|    payload_mac_version, payload_mac_key_id,   |      |  core_identity_revocations (min_epoch)     |
|    payload_mac [khóa ở ENV ngoài DB], epoch)  |      |  core_identity_session_revocations (sid)   |
|  email_delivery_attempts (attempt_ref_tag)    |      |  core_applied_revocation_seqs (contiguous) |
|  email_webhook_events (attempt_id NULLABLE)   |      |  core_revocation_sync_state (HEALTHY/DEG,  |
|  --HTTPS GET /internal/claim-check/:id -----> |      |    poll /watermark 10s, stale > 15s)       |
|    (lấy lại mới mỗi lượt retry 1..5, RAM only)|      +--------------------------------------------+
+-----------------------------------------------+

+-----------------------------------------------+      +--------------------------------------------+
|               REDIS (Temporary)               |      |     CLIENT RAM & MOBILE SAFE STATE         |
|  ident:ratelimit:pwdreset:req:{ip|email}      |      |  Web RAM: resetGrantToken, enteredEmail,   |
|  ident:cooldown:pwdreset:{emailHmac} (60s)    |      |           recoveryFlowSeq (0 Storage/URL)  |
|  ident:ratelimit:pwdreset:otp:{ip|email}      |      |  Mobile SecureStore: cookie + session_gen  |
|  ident:otpcycle:quarantined:{verifId} (>=15m) |      |  Mobile Nav/Temp: { flowStep EMAIL|OTP,    |
|  ident:ratelimit:pwdreset:confirm:{ip|prefix} |      |    emailInput, resendAvailableAtMs,        |
|  (IP chuẩn hóa canonical; fail-closed 503)    |      |    estimatedOtpWindowEndMs } — 0 OTP/Grant |
+-----------------------------------------------+      +--------------------------------------------+
```

---

## 2. Thực thể tại Identity Service (`services/identity-service` — PostgreSQL)

### 2.1. Bảng `users` (Mở rộng đồng bộ A-01 / A-03 / A-05)

Kế thừa cột cơ bản từ [007-customer-registration](../007-customer-registration/data-model.md) và bổ sung các cột trạng thái vòng đời từ [006-customer-login](../006-customer-login/data-model.md) + cột kiểm soát khóa/hậu mở khóa `Q4` và thế hệ thu hồi phiên `session_epoch`:

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY` | UUIDv7 canonical 36 ký tự, chủ thể ổn định xuyên dịch vụ |
| `name` | `VARCHAR(255)` | `NOT NULL` | Họ tên hiển thị |
| `email` | `VARCHAR(255)` | `NOT NULL, UNIQUE` | Email hiện hành đã chuẩn hóa (`trim().toLowerCase()`) |
| `email_version` | `INTEGER` | `NOT NULL DEFAULT 1` | Thế hệ địa chỉ email; **bắt buộc bảo vệ bằng DB trigger `BEFORE UPDATE OF email ON users` (`trg_users_bump_email_version`) tăng `NEW.email_version := COALESCE(OLD.email_version, 1) + 1` CHỈ KHI `LOWER(TRIM(NEW.email)) IS DISTINCT FROM LOWER(TRIM(OLD.email))`** — bảo đảm bất biến `E1 (v1) → E2 (v2) → E1 (v3)` tăng đúng `1` lần mỗi lần đổi email chuẩn hóa dù có hay không có trường `email_version` trong câu lệnh `UPDATE` của `A-04` |
| `email_verified` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | **Bất biến Q3**: A-05 tuyệt đối giữ nguyên giá trị hiện hành (`false` giữ `false`) |
| `phone_number` | `VARCHAR(32)` | `NULL` | Có thể dùng ở `A-03` đăng nhập theo `Q1`, **tuyệt đối KHÔNG dùng để khôi phục mật khẩu trong A-05 (`BR-33`, `Q1`, `Q163`)** |
| `status` | `VARCHAR(32)` | `NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PENDING_CLOSURE', 'LOCKED', 'DELETED'))` | Trạng thái vòng đời tài khoản; `ACTIVE` và `PENDING_CLOSURE` được reset, `LOCKED` (`Q4`) và `DELETED` bị từ chối |
| `security_locked_at` | `TIMESTAMPTZ` | `NULL` | Mốc ghi nhận khóa bảo mật toàn tài khoản (`Q4`, `NFR-SEC-01 §9.14.10`); giữ nguyên mốc khóa gần nhất hoặc đối chiếu cùng `issued_at > COALESCE(security_locked_at, '-infinity')` để bảo đảm **OTP/grant phát hành trước khi tài khoản từng bị khóa không thể dùng lại sau khi mở khóa** |
| `security_lock_reason` | `VARCHAR(64)` | `NULL` | Mã lý do khóa bảo mật nếu có |
| `session_epoch` | `INTEGER` | `NOT NULL DEFAULT 1` | Bộ đếm thế hệ phiên; tăng `+1` nguyên tử khi đổi mật khẩu hoặc khóa bảo mật để vô hiệu toàn bộ token cũ tại Core |
| `last_processed_recovery_intake_seq` | `BIGINT` | `NOT NULL DEFAULT 0` | Thứ tự `intake_seq` mới nhất đã xử lý tại Pha B cho user này; ngăn intake cũ đến trễ ghi đè/vô hiệu OTP hoặc grant mới hơn |
| `version` | `INTEGER` | `NOT NULL DEFAULT 1` | Optimistic lock cho cập nhật hồ sơ (`A-04` đổi email / `A-05` reset) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Thời điểm tạo |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Thời điểm cập nhật |

### 2.2. Bảng `accounts` (Tương thích A-01 / A-03 / PWD-005 / PWD-007)

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY` | UUIDv7 |
| `user_id` | `UUID` | `NOT NULL, REFERENCES users(id) ON DELETE CASCADE` | Liên kết `users.id` |
| `account_id` | `VARCHAR(255)` | `NOT NULL` | Bắt buộc là `users.id` với `provider_id = 'credential'` |
| `provider_id` | `VARCHAR(32)` | `NOT NULL DEFAULT 'credential'` | Nhà cung cấp xác thực |
| `password_hash` | `TEXT` | `NOT NULL` | Chuỗi băm định dạng mới `pwd2-nfc:$argon2id$v=19$m=65536,t=3,p=1$<salt>$<hash>`; `verifyCustomerPassword` tương thích cả `$argon2id$...` (A-01) và `pwd2-nfc:...` (A-03/A-05) |
| `password_compromised_at` | `TIMESTAMPTZ` | `NULL` | Dấu hiệu mật khẩu cũ có bằng chứng bị lộ (`PWD-005`); **được gán lại `NULL` trong cùng transaction `confirm` (Bước 3) của A-05** |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Mốc cập nhật mật khẩu gần nhất |

### 2.3. Bảng `verifications` (Mở rộng tương thích `006` theo `purpose` — Lưu HMAC OTP 6 Chữ số & Bộ đếm Sai `0–5`)

> **Tương thích Better Auth & Migration tiến từ `006` (`Finding #7`)**: Ở baseline `006` hiện hành trên `main` (`a660147`, kế thừa từ `b55e189`; `services/identity-service/src/db/schema.ts` & `drizzle/0000_clear_jetstream.sql`–`0002_empty_black_tarantula.sql`), bảng `verifications` đã tồn tại với các cột nền Better Auth: `id (UUID PK)`, **`identifier (TEXT NOT NULL)`**, **`value (TEXT NOT NULL)`**, `expires_at`, `created_at`, `updated_at`. Do đó `008` **MỞ RỘNG** bảng hiện hữu (không xóa/đổi tên `identifier`/`value`), giữ `purpose DEFAULT 'BETTER_AUTH'` cho các dòng sẵn có từ `006` và áp ràng buộc mở rộng riêng theo `purpose = 'PASSWORD_RESET'` để migration tiến chạy an toàn `100%`. Khi `A-05` ghi dòng `'PASSWORD_RESET'`, điền `identifier = 'pwd-reset:' || user_id::text` và `value = otp_hmac` (**tuyệt đối không lưu mã OTP thô, bare hash hay email thô trong `identifier`/`value`**).

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY` | UUIDv7/UUID sẵn có của `006`; gắn ngữ cảnh tính `otp_hmac` và liên kết `claim_check_payloads.reference_id` + `password_recovery_reset_grants.otp_verification_id` |
| `identifier` | `TEXT` | `NOT NULL` *(giữ từ `006`)* | Khóa tra cứu Better Auth hiện hữu; với `A-05` ghi `'pwd-reset:' || user_id::text` |
| `value` | `TEXT` | `NOT NULL` *(giữ từ `006`)* | Giá trị Better Auth hiện hữu; với `A-05` ghi trùng `otp_hmac` (64 hex, 0 mã OTP thô) |
| `purpose` | `VARCHAR(32)` | `NOT NULL DEFAULT 'BETTER_AUTH' CHECK (purpose IN ('BETTER_AUTH', 'EMAIL_VERIFICATION', 'PASSWORD_RESET', 'EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW'))` | Phân tách ngữ cảnh theo `purpose`; `'BETTER_AUTH'` giữ tương thích dòng thử `006` |
| `user_id` | `UUID` | `NULL, REFERENCES users(id) ON DELETE CASCADE` *(bắt buộc NOT NULL khi `purpose = 'PASSWORD_RESET'`)* | Chủ tài khoản được phát hành OTP |
| `target_email` | `VARCHAR(255)` | `NULL` *(bắt buộc NOT NULL khi `purpose = 'PASSWORD_RESET'`)* | Ảnh chụp `users.email` tại lúc phát hành; đối khớp sau khóa với `users.email` |
| `target_email_version` | `INTEGER` | `NULL` *(bắt buộc NOT NULL khi `purpose = 'PASSWORD_RESET'`)* | Ảnh chụp `users.email_version` lúc phát hành; chặn OTP cũ sau `E1 → E2 → E1` (`A-04`) |
| `otp_hmac_key_id` | `VARCHAR(64)` | `NULL` *(bắt buộc NOT NULL khi `purpose = 'PASSWORD_RESET'`)* | Mã định danh phiên bản khóa trong **`PASSWORD_RECOVERY_OTP_HMAC_KEYS`** dùng ký `otp_hmac` cho chu kỳ này (hỗ trợ luân chuyển khóa & đối chiếu chống trùng OTP 6 số qua các lần phát hành trong cửa sổ `24h` theo `R7`) |
| `otp_hmac` | `CHAR(64)` | `NULL` *(bắt buộc NOT NULL khi `purpose = 'PASSWORD_RESET'`)* | `HMAC-SHA-256(PASSWORD_RECOVERY_OTP_HMAC_KEYS[otp_hmac_key_id], "pwd-reset-otp-v1:" \|\| id::text \|\| ":" \|\| rawOtp)` (64 hex); **không bao giờ lưu OTP thô hay bare SHA-256** (`spec v0.4.0` Finding #6 & `R7`) |
| `attempt_count` | `INTEGER` | `NULL DEFAULT 0 CHECK (attempt_count IS NULL OR (attempt_count BETWEEN 0 AND 5))` *(bắt buộc NOT NULL khi `purpose = 'PASSWORD_RESET'`)* | Số lần nhập sai OTP trên mã này (`0..5`), tăng nguyên tử sau khóa `users FOR UPDATE` ở Bước 2 |
| `max_attempts` | `INTEGER` | `NULL DEFAULT 5 CHECK (max_attempts IS NULL OR max_attempts = 5)` *(bắt buộc NOT NULL khi `purpose = 'PASSWORD_RESET'`)* | Ngưỡng sai tối đa theo `Q2` (đạt 5 lần sai → `status = 'REVOKED'`, `revocation_reason = 'ATTEMPTS_EXCEEDED'`) |
| `status` | `VARCHAR(32)` | `NULL CHECK (status IS NULL OR status IN ('PENDING', 'CONSUMED', 'REVOKED', 'SUPERSEDED'))` *(bắt buộc NOT NULL khi `purpose = 'PASSWORD_RESET'`)* | Trạng thái vòng đời dùng một lần của mã OTP |
| `revocation_reason` | `VARCHAR(64)` | `NULL` | Lý do chuyển `'REVOKED'`: `'ATTEMPTS_EXCEEDED'`, **`'ATTEMPT_TRACKING_UNCERTAIN'`** *(phong tỏa/vô hiệu an toàn khi ghi lượt sai gặp lỗi hoặc mất ACK `H1`)*, `'USER_LOCKED'`, `'USER_DELETED'`, `'EMAIL_CHANGED'` |
| `issued_at` | `TIMESTAMPTZ` | `NULL DEFAULT clock_timestamp()` *(bắt buộc NOT NULL khi `purpose = 'PASSWORD_RESET'`)* | Mốc bắt đầu hiệu lực thực tế của OTP khi phát hành |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` *(giữ từ `006`)* | Mốc hết hiệu lực (`issued_at + INTERVAL '15 minutes'`; **kiểm tra sau khóa bằng `expires_at > clock_timestamp()`, tuyệt đối không dùng `NOW()`**) |
| `consumed_at` | `TIMESTAMPTZ` | `NULL` | Mốc tiêu thụ thực tế (`clock_timestamp()`) khi Bước 2 `verify-otp` cấp `resetGrantToken` thành công |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Thời điểm tạo bản ghi |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Thời điểm cập nhật cuối |

**Ràng buộc & Chỉ mục (`verifications`)**:
- `verifications_pwd_reset_required_chk`: `CHECK (purpose <> 'PASSWORD_RESET' OR (user_id IS NOT NULL AND target_email IS NOT NULL AND target_email_version IS NOT NULL AND otp_hmac_key_id IS NOT NULL AND otp_hmac IS NOT NULL AND otp_hmac ~ '^[0-9a-f]{64}$' AND attempt_count IS NOT NULL AND max_attempts IS NOT NULL AND status IS NOT NULL AND status IN ('PENDING', 'CONSUMED', 'REVOKED', 'SUPERSEDED') AND issued_at IS NOT NULL))` *(bắt buộc tường minh `status IS NOT NULL` vì trong SQL giá trị `UNKNOWN` khi `status IS NULL` sẽ lọt qua `CHECK`!)*.
- `verifications_pwd_reset_single_pending_uidx`: `UNIQUE (user_id) WHERE purpose = 'PASSWORD_RESET' AND status = 'PENDING'` (bảo đảm ở mức DB tối đa **1 OTP đang `PENDING`** cho mỗi user trong mọi thời điểm, 0 chạm dòng `BETTER_AUTH`/`A-02`/`A-04`).
- `verifications_pwd_reset_dedup_window_idx`: `INDEX (user_id, issued_at DESC) WHERE purpose = 'PASSWORD_RESET'` *(phục vụ Pha B dưới khóa `users FOR UPDATE` kiểm chống trùng OTP 6 số trong `otpDedupWindow = 24h` theo `R7`)*.
- `verifications_user_pending_idx`: `INDEX (user_id, purpose) WHERE status = 'PENDING'`.
- Giữ nguyên `verifications_identifier_idx ON verifications (identifier)` từ `006`.

### 2.4. Bảng `claim_check_payloads` (Nội dung mã hóa ngắn hạn cho Notification — Dọn Ciphertext Ngay khi Thu hồi/Hết hạn)

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY` | Mã tham chiếu Claim Check (`claimId`) phát lên Kafka |
| `user_id` | `UUID` | `NOT NULL, REFERENCES users(id) ON DELETE CASCADE` | Chủ tài khoản *(dùng nội bộ cho FK xóa dây chuyền / truy vết tối thiểu, KHÔNG trả ra HTTP API `410`/`404`)* |
| `reference_id` | `UUID` | `NOT NULL` | Trỏ tới `verifications.id` khi `purpose = 'PASSWORD_RESET'` (**luôn thu hồi đúng `purpose` & `reference_id` này, không chạm Claim Check của `A-02`/`A-04`**) |
| `purpose` | `VARCHAR(64)` | `NOT NULL` | `'PASSWORD_RESET'` (hoặc `'EMAIL_VERIFICATION'` / `'EMAIL_CHANGE_*'` của `A-02`/`A-04` dùng chung bảng) |
| `status` | `VARCHAR(32)` | `NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED', 'EXPIRED'))` | Thu hồi ngay sang `'REVOKED'` (`encrypted_payload = NULL`) khi phát hành OTP mới (`SUPERSEDED`), hết 5 lần sai (`ATTEMPTS_EXCEEDED`), Bước 2 `verify-otp` tiêu thụ OTP, hoặc tài khoản bị `LOCKED`/`DELETED`/đổi email |
| `encrypted_payload` | `TEXT` | `NULL` *(ràng buộc phạm vi `claim_check_payloads_pwd_reset_cipher_chk` theo `purpose = 'PASSWORD_RESET'` bên dưới)* | JSON đóng băng `{ templateVersion: 'v1', senderIdentity: { profile, from, replyTo, brandName }, recipientEmail, otpCode, userName, issuedAt, expiresAt }` mã hóa **AES-256-GCM** (`CLAIM_CHECK_ENCRYPTION_KEY`, trong đó `otpCode` là chuỗi 6 chữ số giữ nguyên số `0` đầu); **bắt buộc gán ngay `encrypted_payload = NULL` trong CÙNG transaction thu hồi hoặc hết hạn** |
| `key_version` | `VARCHAR(32)` | `NOT NULL` | Phiên bản khóa phục vụ xoay vòng |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Khớp `verifications.expires_at` (chặn trả payload khi **`expires_at <= clock_timestamp()`**, tuyệt đối không dùng `NOW()`) |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | Mốc thu hồi Claim Check (`clock_timestamp()`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Thời điểm tạo |

**Ràng buộc phạm vi `claim_check_payloads`**:
- `claim_check_payloads_pwd_reset_cipher_chk`: `CHECK (purpose <> 'PASSWORD_RESET' OR ((status = 'ACTIVE' AND encrypted_payload IS NOT NULL) OR (status IN ('REVOKED', 'EXPIRED') AND encrypted_payload IS NULL)))` *(ràng buộc hai chiều nghiêm ngặt theo `purpose = 'PASSWORD_RESET'`: `'ACTIVE'` bắt buộc có ciphertext, `'REVOKED'`/`'EXPIRED'` bắt buộc `encrypted_payload IS NULL`, hoàn toàn bảo toàn dữ liệu `A-02`/`A-04`)*.

> **Chính sách Dọn Ciphertext, Lấy Lại Mới Mỗi Lượt Retry (`Finding #6`), `GET` Đóng băng Trạng thái & Trần Metadata `+60m`**:
> 1. **Mỗi lượt gửi/retry bắt buộc lấy lại mới từ Identity**: Notification Service gọi `GET /api/v1/internal/claim-check/:claimId` (xác thực `mTLS + X-Internal-Service-Key`) ngay trước **mỗi lượt thử `1..5`**, chỉ giữ `otpCode` và `recipientEmail` trong biến RAM cục bộ của lượt đó (`0` ghi DB Notification/Redis/disk); mất kết nối Identity ở lượt retry dừng lượt đó với `TRANSIENT_ERROR` và **tuyệt đối không tái sử dụng dữ liệu đã giải mã của lượt trước**.
> 2. **Xóa ciphertext trong CÙNG transaction thu hồi / hết hạn**: Mọi nhánh chuyển `claim_check_payloads.status` sang `'REVOKED'` hoặc `'EXPIRED'` (`REQUEST`/`RESEND` phát hành mới, 5 lần sai OTP, Bước 2 `verify-otp` tiêu thụ OTP, `LOCKED`/`DELETED`, `A-04` đổi email, `GET /claim-check` khi quá `clock_timestamp()`) **bắt buộc** đặt **`encrypted_payload = NULL`** trong chính transaction đó.
> 3. **Quy tắc đơn nhất cho `GET /api/v1/internal/claim-check/:claimId` khi gặp dòng quá hạn còn `'ACTIVE'`** *(job quét chưa chạy kịp)*:
>    - Identity khóa theo thứ tự **`users → verifications → claim_check_payloads`**, kiểm tra bằng `clock_timestamp()`, kiểm cả `users.status IN ('ACTIVE','PENDING_CLOSURE')`, `users.email === target_email`, `users.email_version === target_email_version`, và `verifications.issued_at > COALESCE(users.security_locked_at, '-infinity')`.
>    - Nếu phát hiện `claim_check_payloads.status = 'ACTIVE'` nhưng `expires_at <= clock_timestamp()` (hoặc `verifications` đã hết `'PENDING'`): trong **CÙNG transaction đang giữ khóa**, Identity **BẮT BUỘC `UPDATE claim_check_payloads SET status = 'EXPIRED', encrypted_payload = NULL WHERE id = $claimId` thành công trước rồi mới `COMMIT` và trả `HTTP 410 GONE` (`ClaimCheckInvalidationErrorSchema`)**. Nếu `UPDATE` đó lỗi → **ROLLBACK, TUYỆT ĐỐI KHÔNG giải mã hay trả payload**, trả **`HTTP 503 SERVICE_UNAVAILABLE`** để Notification giữ intent và thử lại.
> 4. **Sweep định kỳ theo lô, dọn bù lúc khởi động & cảnh báo backlog (`ClaimCheckCleanupWorker`)**:
>    - Chỉ chạm phạm vi **`purpose = 'PASSWORD_RESET'`** (tuyệt đối không đụng `A-02` / `A-04`).
>    - **Dọn bù khi khởi động/restart + quét định kỳ mỗi `60 giây` theo lô `500` dòng (`FOR UPDATE SKIP LOCKED`)**: (a) chuyển `claim_check_payloads` `purpose = 'PASSWORD_RESET'` đang `'ACTIVE'` nhưng `expires_at <= clock_timestamp()` (hoặc `verifications` nguồn khác `'PENDING'`) sang `status = 'EXPIRED', encrypted_payload = NULL`; (b) xóa cứng các bản ghi metadata `REVOKED`/`EXPIRED` (`encrypted_payload IS NULL`) đã vượt qua trần giữ metadata cấu hình.
>    - Xuất metric `claim_check_cleanup_backlog_count` (dòng quá hạn `> 5 phút` chưa xóa ciphertext hoặc metadata quá trần chưa dọn) và cảnh báo `WARNING`/`CRITICAL`.
> 5. **Phân biệt Cột DB còn lại vs Phản hồi HTTP `410` / Sau Xóa Cứng (`0` PII) & Trần Đề xuất `expires_at + 60 phút`**:
>    - **Cột DB tồn tại sau khi gán `encrypted_payload = NULL`** (0 ciphertext, 0 email/OTP): `{ id, user_id (FK CASCADE nội bộ), reference_id, purpose, status ('REVOKED'|'EXPIRED'), expires_at, revoked_at, created_at }`; **body HTTP `410 GONE`** trả cho Notification **chỉ gồm `{ success: false, code, message }`** (`0 user_id`, `0 email`, `0 PII`).
>    - **Trần giữ metadata cấu hình đề xuất = `expires_at + 60 phút` (`CLAIM_CHECK_RETENTION_AFTER_EXPIRY_MINUTES = 60`)**: suy trực tiếp từ hạn OTP `15 phút` + biên worker lease `45s` / CDC / lệch đồng hồ NTP/hàng đợi (**chờ PO và Security / Data Governance Lead chốt trước production**).
>    - **Hành vi sau mốc xóa cứng (`> expires_at + 60 phút`)**: `GET /api/v1/internal/claim-check/:claimId` trả JSON có cấu trúc **`HTTP 404` với `code: 'CLAIM_PURGED_OR_UNKNOWN'`** (`ClaimCheckPurgedOrUnknownErrorSchema`), tách bạch khỏi `404` HTML route miss.

### 2.4b. Bảng `password_recovery_reset_grants` (Bằng chứng Bước 2 → Bước 3 Dùng Một Lần Ngắn Hạn — Mới tại `v0.4.0`)

Bảng chuyên biệt tách hoàn toàn bằng chứng đã xác thực OTP (Bước 2) khỏi bước đặt mật khẩu mới (Bước 3), bảo đảm OTP chỉ dùng 1 lần để sinh tối đa 1 grant ngắn hạn (`5 phút < 15 phút`) và grant vẫn chịu đủ rào `SUPERSEDED`, `LOCKED`/`DELETED`, `email_version` (`E1 → E2 → E1`) như mã OTP gốc:

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY` | UUIDv7 (`grantId`), dùng làm `audit_outbox_events.target_id` cho `PASSWORD_RESET_COMPLETED` / `RESET_GRANT` |
| `otp_verification_id` | `UUID` | `NOT NULL, UNIQUE, REFERENCES verifications(id) ON DELETE CASCADE` | Ràng buộc **`UNIQUE`** bất biến tại DB: một `verifications.id` OTP đã tiêu thụ **tuyệt đối không thể sinh ra `resetGrantToken` thứ hai** |
| `user_id` | `UUID` | `NOT NULL, REFERENCES users(id) ON DELETE CASCADE` | Chủ tài khoản sở hữu quyền đặt lại mật khẩu |
| `target_email` | `VARCHAR(255)` | `NOT NULL` | Kế thừa từ `verifications.target_email`; kiểm khớp lại với `users.email` tại Bước 3 |
| `target_email_version` | `INTEGER` | `NOT NULL` | Kế thừa từ `verifications.target_email_version`; kiểm khớp lại với `users.email_version` tại Bước 3 (chặn `E1 → E2 → E1` xen giữa Bước 2 và Bước 3) |
| `grant_token_hash` | `CHAR(64)` | `NOT NULL, UNIQUE` | Hàm băm `SHA-256` hex của **`resetGrantToken` (`32 bytes` = `256 bits` CSPRNG `base64url`)**; **không bao giờ lưu mã grant thô** |
| `status` | `VARCHAR(32)` | `NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CONSUMED', 'REVOKED', 'SUPERSEDED'))` | Trạng thái bằng chứng Bước 2 → Bước 3: `'CONSUMED'` khi Bước 3 `confirm` commit thành công; `'SUPERSEDED'` khi Pha B phát hành OTP mới (`request` hoặc `resend`); `'REVOKED'` khi tài khoản bị `LOCKED`/`DELETED` hoặc đổi email `A-04` |
| `revocation_reason` | `VARCHAR(64)` | `NULL` | Lý do thu hồi nếu chuyển `'REVOKED'` (`'USER_LOCKED'`, `'USER_DELETED'`, `'EMAIL_CHANGED'`, `'POST_UNLOCK_GUARD'`) |
| `issued_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Mốc phát hành grant khi Bước 2 `verify-otp` commit thành công (cùng chuẩn so sánh `issued_at > COALESCE(users.security_locked_at, '-infinity')`) |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Mốc hết hiệu lực grant (`issued_at + INTERVAL '5 minutes'`; kiểm tra sau khóa bằng **`expires_at > clock_timestamp()`**, tuyệt đối không dùng `NOW()`) |
| `consumed_at` | `TIMESTAMPTZ` | `NULL` | Mốc tiêu thụ thực tế khi Bước 3 `confirm` đặt mật khẩu mới và thu hồi phiên thành công |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | Mốc chuyển `'REVOKED'` hoặc `'SUPERSEDED'` |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Thời điểm tạo |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Thời điểm cập nhật |

**Ràng buộc & Chỉ mục (`password_recovery_reset_grants`)**:
- `password_recovery_reset_grants_otp_uidx`: `UNIQUE (otp_verification_id)`.
- `password_recovery_reset_grants_token_hash_uidx`: `UNIQUE (grant_token_hash)`.
- `password_recovery_reset_grants_user_active_idx`: `INDEX (user_id) WHERE status = 'ACTIVE'` (tăng tốc vô hiệu hóa grant chưa tiêu thụ khi `REQUEST`/`RESEND` phát hành mới hoặc khi `LOCKED`/`DELETED`/`A-04`).
- `password_recovery_reset_grants_single_active_uidx`: `UNIQUE (user_id) WHERE status = 'ACTIVE'` (bảo đảm tại mỗi thời điểm tối đa **1 grant đang `ACTIVE`** cho mỗi user).

### 2.5. Bảng `identity_revocation_watermarks` & `outbox_events`

Để bảo đảm **không có khoảng hở số thứ tự (no sequence gap) khi transaction rollback** phục vụ kiểm chứng `§9.14.13` (`Core đã bắt kịp tới mốc nguồn`), `identity_revocation_watermarks` chỉ cập nhật ở bước sát cuối trước `COMMIT`; mọi rollback giao dịch đều hoàn tác `last_seq` về nguyên trạng nên các transaction commit kế tiếp luôn tạo dãy số nguyên liên tục:

| Cột (`identity_revocation_watermarks`) | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `scope` | `VARCHAR(32)` | `PRIMARY KEY` | `'SESSION_REVOCATION'` |
| `last_seq` | `BIGINT` | `NOT NULL DEFAULT 0` | Số thứ tự thu hồi tăng liên tục cho cả `USER_SESSIONS_REVOKED` (reset/lock) và `SESSION_SID_REVOKED` (logout theo `sid`) trong tx commit thành công (`UPDATE ... SET last_seq = last_seq + 1 RETURNING last_seq`) |
| `earliest_retained_seq` | `BIGINT` | `NOT NULL DEFAULT 1` | Mốc `revocation_seq` nhỏ nhất vẫn còn lưu bền trong `outbox_events` (chỉ tăng nguyên tử khi job dọn xóa tiền tố hợp lệ) |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Mốc cập nhật cuối |

Để bảo đảm **backfill sau ngắt kết nối kéo dài vượt tuổi lưu trữ bình thường không bao giờ bị hổng (`Finding #2`)**, Identity quản lý bền vững đăng ký & checkpoint ACK theo từng **logical consumer/projection** (KHÔNG dùng trạng thái pod ephemeral hay ping/heartbeat):

| Cột (`identity_revocation_consumer_checkpoints`) | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `consumer_id` | `VARCHAR(64)` | `PRIMARY KEY` | Định danh logical consumer/projection (MVP khởi tạo sẵn: `'cinema-core-revocation-projection'`) |
| `service_principal` | `VARCHAR(64)` | `NOT NULL` | Danh tính dịch vụ được phép gửi ACK cho consumer này (`'cinema-core'` qua `mTLS` SAN/CN + `X-Internal-Service-Key` scope + `INTERNAL_NETWORK_CIDRS`); chặn consumer lạ hoặc sai caller (`H5`) |
| `status` | `VARCHAR(16)` | `NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED'))` | `'ACTIVE'` được bảo toàn vô thời hạn trong lúc offline; **CHỈ chuyển `'RETIRED'`** qua thao tác quản trị có thẩm quyền khi ngừng vĩnh viễn consumer đó (consumer `'RETIRED'` hoặc không tồn tại bị từ chối khi gọi `POST /revocations/ack`) |
| `last_acked_contiguous_seq` | `BIGINT` | `NOT NULL DEFAULT 0` | Mốc `revocation_seq` liên tiếp cao nhất mà consumer đã commit bền projection + `last_applied_source_seq` rồi ACK về `POST /api/v1/internal/revocations/ack`: kiểm trong tx **`0 <= ackedContiguousSeq <= watermark.last_seq`** (chặn ACK tương lai `409 ACK_SEQ_AHEAD_OF_SOURCE`), giữ đơn điệu `GREATEST` (ACK cũ/lặp trả `200` idempotent) |
| `last_acked_at` | `TIMESTAMPTZ` | `NULL` | Thời điểm nhận ACK hợp lệ gần nhất (`NULL` khi chưa từng ACK) |
| `retired_at` | `TIMESTAMPTZ` | `NULL` | Mốc ngừng vĩnh viễn khi chuyển `'RETIRED'` |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Thời điểm đăng ký logical consumer |

Bảng `outbox_events` tại Identity dùng chung schema outbox (`event_id`, `topic`, `payload`, `created_at`) và bổ sung `revocation_seq BIGINT NULL` (`outbox_revocation_seq_idx ON outbox_events (revocation_seq) WHERE revocation_seq IS NOT NULL`). **Quan hệ Giao dịch ACK — Checkpoint — Biên dọn & `earliest_retained_seq` (`H5`)**:
- *Ràng buộc danh tính dịch vụ & trình tự ACK*: Core chỉ gửi `POST /api/v1/internal/revocations/ack` **SAU KHI** DB Core đã `COMMIT` bền projection (`core_identity_revocations` / `core_identity_session_revocations`) + `core_applied_revocation_seqs` + `last_applied_source_seq`. Tại Identity, handler xác thực `mTLS + X-Internal-Service-Key + INTERNAL_NETWORK_CIDRS`, ánh xạ danh tính dịch vụ gọi với `service_principal`, mở 1 ACID transaction khóa **`(1) identity_revocation_watermarks WHERE scope = 'SESSION_REVOCATION' FOR SHARE` → `(2) identity_revocation_consumer_checkpoints WHERE consumer_id = $cid FOR UPDATE`**:
  - Không có bản ghi hoặc `service_principal` không khớp danh tính gọi → rollback, trả `404 UNKNOWN_CONSUMER` / `403 UNAUTHORIZED_CONSUMER`;
  - `status === 'RETIRED'` → rollback, trả `409 CONSUMER_RETIRED`;
  - `ackedContiguousSeq > watermark.last_seq` (**ACK tương lai**) → rollback, trả **`409 ACK_SEQ_AHEAD_OF_SOURCE`** (ngăn đẩy lùi mốc tối thiểu để dọn nhầm outbox);
  - Hợp lệ (`0 <= ackedContiguousSeq <= watermark.last_seq`) → `UPDATE ... SET last_acked_contiguous_seq = GREATEST(last_acked_contiguous_seq, $seq), last_acked_at = clock_timestamp()` (ACK cũ hơn hoặc lặp giữ nguyên giá trị cao nhất và trả `200 OK` idempotent).
- *Giao dịch ACID Dọn Tiền tố & Nâng `earliest_retained_seq`*: Migration bootstrap seed sẵn `('cinema-core-revocation-projection', 'cinema-core', 'ACTIVE', 0)`. Job dọn chạy trong **1 ACID tx khóa `(1) identity_revocation_watermarks FOR UPDATE` và `(2) identity_revocation_consumer_checkpoints WHERE status = 'ACTIVE' FOR SHARE`**:
  1. Kiểm tồn tại ít nhất 1 consumer `'ACTIVE'`, lấy `minAcked = MIN(last_acked_contiguous_seq)` (nếu `minAcked = 0` → dừng, 0 xóa).
  2. Tính biên tiền tố liên tiếp `P_eligible`: mọi `revocation_seq` trong `[earliest_retained_seq .. minAcked]` đều thỏa `created_at <= clock_timestamp() - $minOutboxRetentionInterval` *(ví dụ `INTERVAL '24 hours'`)* không tạo hổng ở giữa.
  3. Xóa `outbox_events WHERE topic = 'USER_SESSION_REVOCATION' AND revocation_seq BETWEEN earliest_retained_seq AND P_eligible` **VÀ** cập nhật nguyên tử `identity_revocation_watermarks.earliest_retained_seq = P_eligible + 1` (`earliest_retained_seq <= MIN(ACTIVE) + 1` luôn đúng).
- Khi consumer offline lâu hơn ngưỡng tuổi lưu (ví dụ `48h > 24h`), trạng thái `'ACTIVE'` giữ nguyên dòng unacked (kèm cảnh báo backlog theo `last_seq - last_acked_contiguous_seq` và thời gian mất liên lạc); chỉ chuyển `'RETIRED'` bằng lệnh vận hành có thẩm quyền khi ngừng consumer vĩnh viễn.
- Nếu checkpoint/projection tại Core bị mất hoặc khôi phục bản cũ hơn `earliest_retained_seq` khiến `/internal/revocations/since?afterSeq=X` nhận `X < earliest_retained_seq - 1`: Identity trả **`410 GONE` (`REVOCATION_HISTORY_PRUNED`, `reseedRequired: true`)**; Core **BẮT BUỘC giữ `sync_health = 'DEGRADED_SYNCING'`** cho tới khi giao thức reseed tin cậy được duyệt và hoàn tất *(giao thức reseed giữ ở Cổng chờ trước production)*.
- **Sự kiện `SECURITY_EMAIL_DISPATCH_REQUESTED`** (`v1`): `payload = { eventId, eventType, eventVersion: 'v1', timestamp, data: { claimId, referenceId, purpose: 'PASSWORD_RESET', sourceService: 'IDENTITY', expiresAt } }` — **0 email, 0 OTP, 0 resetGrantToken**.
- **Sự kiện `USER_SESSIONS_REVOKED`** (`v1`, thu hồi toàn tài khoản khi Bước 3 `confirm` reset hoặc `Q4` lock): `payload = { eventId, eventType: 'USER_SESSIONS_REVOKED', eventVersion: 'v1', timestamp, data: { userId, reason: 'PASSWORD_RESET' | 'SECURITY_LOCK', revokedBeforeEpoch, revocationSeq, sourceRecordedAt } }`.
- **Sự kiện `SESSION_SID_REVOKED`** (`v1`, thu hồi riêng 1 phiên `S1` khi `006 logout-current`, giữ nguyên `S2` cùng tài khoản): `payload = { eventId, eventType: 'SESSION_SID_REVOKED', eventVersion: 'v1', timestamp, data: { userId, sessionId, reason: 'LOGOUT_CURRENT' | 'ADMIN_SESSION_REVOKE', revocationSeq, sourceRecordedAt, retainUntil } }`.
- **Sự kiện Heartbeat Nguồn `REVOCATION_STREAM_HEARTBEAT`** (`v1`, `R9` — phát định kỳ mỗi `5s` bởi Identity PostgreSQL qua Debezium CDC → Kafka → Core): `payload = { eventId, eventType: 'REVOCATION_STREAM_HEARTBEAT', eventVersion: 'v1', data: { heartbeatId, sourceEmittedAt, latestRevocationSeq, earliestRetainedSeq } }`. **Bắt buộc `sourceEmittedAt` gắn bởi PostgreSQL `clock_timestamp()` tại Identity** và **tuyệt đối KHÔNG làm tăng `identity_revocation_watermarks.last_seq`** (giữ nguyên watermark khi chưa có sự kiện thu hồi mới).

### 2.6. Bảng `audit_outbox_events` (Kiểm toán bắt buộc tại nguồn — `NFR-SEC-02`)

Tuân thủ **5 nhóm thông tin được phép** của `NFR-SEC-02`, lưu bền trong **cùng transaction** với thao tác phát hành OTP, **Bước 2 xác thực OTP chuyển giao quyền đặt mật khẩu (`PASSWORD_RESET_OTP_VERIFIED`)**, **Bước 3 hoàn tất đặt mật khẩu (`PASSWORD_RESET_COMPLETED`)**, hoặc **`logout-current` xóa phiên thành công (`SESSION_LOGOUT_COMPLETED`)** (`AUD-01`, `AUD-03`):

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY` | `eventId` (UUIDv7) |
| `event_type` | `VARCHAR(64)` | `NOT NULL CHECK (event_type IN ('PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_OTP_ISSUED', 'PASSWORD_RESET_OTP_VERIFIED', 'PASSWORD_RESET_COMPLETED', 'PASSWORD_RESET_REJECTED', 'SESSION_LOGOUT_COMPLETED'))` | **`PASSWORD_RESET_OTP_ISSUED`** thay `PASSWORD_RESET_LINK_ISSUED`; **`PASSWORD_RESET_OTP_VERIFIED`** ghi nhận chuyển giao Bước 2 → Bước 3 (`AUD-03` bắt buộc tại nguồn); **`PASSWORD_RESET_COMPLETED`** và **`SESSION_LOGOUT_COMPLETED`** *(006 `logout-current`)* |
| `request_id` | `VARCHAR(64)` | `NOT NULL` | Mã tương quan yêu cầu |
| `occurred_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Mốc sự kiện gốc (bất biến, **không reset khi chuyển tiếp bù**) |
| `recorded_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Mốc ghi tại nguồn |
| `actor_user_id` | `UUID` | `NULL` | `users.id` nếu đã xác định được chủ thể nội bộ; `NULL` nếu chưa xác định (`GUEST` hoặc Bước 2 từ chối ẩn danh) |
| `actor_scope` | `VARCHAR(64)` | `NOT NULL` | Ngữ cảnh nguồn (`ACT-GUEST/CUSTOMER_WEB`, `ACT-GUEST/CUSTOMER_MOBILE`, `ACT-CUSTOMER_WEB`) |
| `target_type` | `VARCHAR(32)` | `NOT NULL CHECK (target_type IN ('USER', 'SESSION', 'VERIFICATION_OTP', 'RESET_GRANT', 'UNIDENTIFIED'))` | `'USER'`, `'SESSION'` (`SESSION_LOGOUT_COMPLETED`), `'VERIFICATION_OTP'` (Bước 1/Bước 2 OTP), `'RESET_GRANT'` (Bước 2→3 grant), hoặc `'UNIDENTIFIED'` |
| `target_id` | `UUID` | `NULL` | Định danh nội bộ đối tượng (`session.id`, `verifications.id`, hoặc `password_recovery_reset_grants.id`) |
| `outcome` | `VARCHAR(16)` | `NOT NULL CHECK (outcome IN ('SUCCESS', 'DENIED', 'ERROR', 'UNKNOWN'))` | Kết quả phân loại |
| `reason_code` | `VARCHAR(64)` | `NOT NULL` | Mã lý do chuẩn hóa; **cấm chứa mật khẩu, OTP, `resetGrantToken`, token, URL, email, SĐT, IP, User-Agent thô** |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | `occurred_at + INTERVAL '30 days'` (**không gia hạn khi retry/xuất**) |
| `delivery_status` | `VARCHAR(24)` | `NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING', 'FORWARDED', 'EXPIRED_UNFORWARDED'))` | Trạng thái chuyển sang collector *(job dọn định kỳ xóa dòng quá `expires_at <= clock_timestamp()` để giữ đúng trần lưu 30 ngày)* |

> **Nguyên tử & Nhánh Lỗi Audit (`NFR-SEC-02 AUD-01` & `AUD-03`, `H1`)**:
> - **Bước 2 `POST /verify-otp` (`PASSWORD_RESET_OTP_VERIFIED`) & Bước 3 `POST /confirm` (`PASSWORD_RESET_COMPLETED`)**: Là các sự kiện bảo mật thay đổi quyền/thông tin xác thực **bắt buộc ghi bền tại nguồn (`AUD-03`)**. Nếu ghi `audit_outbox_events` tại DB nguồn thất bại → **ROLLBACK toàn transaction** (không tiêu thụ OTP/không cấp `resetGrantToken` ở Bước 2; không đổi mật khẩu/không thu hồi phiên ở Bước 3), trả đồng nhất **`503 SERVICE_UNAVAILABLE`**.
> - **Nhánh từ chối Bước 2 (`PASSWORD_RESET_REJECTED`)**: Sau khi ghi nhận lượt sai (`attempt_count + 1` hoặc lần 5 `REVOKED` + `claim_check_payloads = NULL`), thao tác chèn `audit_outbox_events (PASSWORD_RESET_REJECTED)` chạy sau **`SAVEPOINT audit_denial`** (hoặc kết nối độc lập hậu commit): nếu đường ghi audit từ chối lỗi → chỉ `ROLLBACK TO SAVEPOINT audit_denial` + ghi metric/alert khoảng trống `AUD-03`, **tuyệt đối bảo toàn nguyên vẹn lượt sai hoặc thu hồi lần thứ 5 đã ghi** và vẫn trả từ chối `400`. Nếu collector ngoài lỗi sau khi DB nguồn đã `COMMIT` → thao tác giữ thành công, relay worker đẩy bù giữ nguyên `occurred_at` và hạn `30d`.
> - **`POST /api/auth/logout-current` (`SESSION_LOGOUT_COMPLETED`)**: Thực thi `DELETE FROM sessions WHERE token = $rawToken RETURNING id, user_id`; **CHỈ khi xóa đúng 1 dòng phiên thật (`rowCount === 1`)** mới cùng 1 PostgreSQL ACID tx xóa `sessions`, tăng `identity_revocation_watermarks.last_seq`, chèn `outbox_events (SESSION_SID_REVOKED)`, và chèn `audit_outbox_events (SESSION_LOGOUT_COMPLETED, target_type = 'SESSION', target_id = deletedRow.id, expires_at = occurred_at + 30d)`. Lỗi nguồn → rollback + `503 LOGOUT_UNCONFIRMED`, `0 Set-Cookie`; `0` rows deleted → idempotent `006`, `0` phát trùng.

### 2.7. Một Schema Tiếp nhận Chung + Dấu Xử lý Bền (`password_recovery_verify_intakes`), `intake_requests`, Worker Dọn (`R10`) & Nguồn DDL từ Baseline `006` (`R3`)

- **Bảng `password_recovery_verify_intakes` (Schema thống nhất duy nhất cho Tiếp nhận Chung Bước 2 & Dấu đang xử lý bền vững `R2`/`R3`/`H1`)**:
  - Hợp nhất schema duy nhất tại Identity PostgreSQL phục vụ đồng thời **(i) Mốc tiếp nhận chung trước phân nhánh** và **(ii) Dấu đang xử lý/phong tỏa chu kỳ OTP bền vững (SSoT của `R2`, tối đa `1` dấu chưa giải quyết mỗi `verificationId`, gắn chủ sở hữu `request_id`)**:

  | Cột (`password_recovery_verify_intakes`) | Kiểu dữ liệu | Ràng buộc | Mô tả |
  |---|---|---|---|
  | `id` | `UUID` | `PRIMARY KEY` | UUIDv7 |
  | `request_id` | `VARCHAR(64)` | `NOT NULL, UNIQUE` | Mã định danh yêu cầu sở hữu dấu & phục vụ đối soát khi rollback/mất ACK `COMMIT` (`R2`) |
  | `email_hmac` | `CHAR(64)` | `NOT NULL` | `HMAC-SHA-256` email chuẩn hóa (`0` PII thô) — đồng nhất trên `data-model.md`, `endpoints.md` và DDL `T008` (`R3`) |
  | `canonical_ip_hmac` | `CHAR(64)` | `NOT NULL` | `HMAC-SHA-256` IP canonical (`H6`) |
  | `verification_id` | `UUID` | `NULL, REFERENCES verifications(id) ON DELETE CASCADE` | Gắn chu kỳ OTP đang xác thực **TRƯỚC khi so OTP** (`NULL` nếu không tìm thấy chu kỳ hoặc email chưa tồn tại) |
  | `user_id` | `UUID` | `NULL, REFERENCES users(id) ON DELETE CASCADE` | Chủ tài khoản gắn với `verification_id` (0 tạo trước khi tìm thấy chu kỳ thật) |
  | `marker_status` | `VARCHAR(24)` | `NOT NULL DEFAULT 'RECEIVED' CHECK (marker_status IN ('RECEIVED', 'PROCESSING_OTP', 'RESOLVED', 'QUARANTINED'))` | Tách hoàn toàn khỏi `attempt_count`: `'RECEIVED'` (Pha A1 chung) → `'PROCESSING_OTP'` (ghi bền **TRƯỚC khi so OTP** trong Tx A2) → `'RESOLVED'` (hoàn tất cùng ghi lượt sai `1..5`/thu hồi/cấp grant trong Tx B) hoặc `'QUARANTINED'` (cần đối soát/vô hiệu sau rollback hoặc mất ACK Tx B) |
  | `resolution_outcome` | `VARCHAR(48)` | `NULL CHECK (resolution_outcome IS NULL OR resolution_outcome IN ('INVALID_SYNTAX', 'NO_ACTIVE_CYCLE', 'WRONG_OTP_RECORDED', 'ATTEMPTS_EXCEEDED_REVOKED', 'OTP_VERIFIED_GRANT_ISSUED', 'REJECTED_NON_ATTEMPT_CAUSE', 'RECONCILED_REVOKED_UNCERTAIN', 'RECONCILED_EXPIRED'))` | Kết cục sau khi hoàn tất Tx B hoặc job đối soát đọc lại từ PostgreSQL |
  | `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Thời điểm tiếp nhận chung |
  | `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Mốc tối thiểu giữ tiếp nhận (`created_at + 15m`; **chỉ được dọn khi đã hết hạn VÀ không còn ở trạng thái chưa giải quyết/chu kỳ còn `'PENDING'`** — xem `R10`) |
  | `resolved_at` | `TIMESTAMPTZ` | `NULL` | Mốc hoàn tất `RESOLVED` / đối soát `RECONCILED_*` |

  - **Chỉ mục bắt buộc của `R2`**:
    - `password_recovery_verify_intakes_one_unresolved_per_cycle_uidx`: `CREATE UNIQUE INDEX ... ON password_recovery_verify_intakes (verification_id) WHERE verification_id IS NOT NULL AND marker_status IN ('PROCESSING_OTP', 'QUARANTINED');` *(bảo đảm cứng ở mức DB tối đa `1` dấu đang xử lý / chưa giải quyết cho mỗi `verificationId`, gắn chặt `request_id`!)*.
    - `password_recovery_verify_intakes_cleanup_idx`: `INDEX (expires_at) WHERE marker_status NOT IN ('PROCESSING_OTP', 'QUARANTINED')`.
  - **Cơ chế khóa, giao dịch & phong tỏa (`R2`, Postgres SSoT vs Redis phụ trợ)**:
    1. Sau quota Redis + kiểm cú pháp Email/OTP (`400`, 0 đốt lượt), Tx A1 ghi `marker_status = 'RECEIVED'` cho **mọi email đúng cú pháp** (`503` đồng nhất nếu lỗi PG/HMAC trước rẽ nhánh).
    2. Tìm chu kỳ; giữ khóa theo thứ tự `(1) users FOR UPDATE → (2) verifications → (3) claim_check_payloads → (4) password_recovery_reset_grants`; **Tx A2 ghi bền `verification_id, user_id, marker_status = 'PROCESSING_OTP'` và `COMMIT` TRƯỚC khi so OTP** (nếu đã tồn tại dấu `PROCESSING_OTP`/`QUARANTINED` của `request_id` khác trên `verification_id` → **không so OTP**, chờ hoặc từ chối an toàn; quyết định mã HTTP công khai tách riêng sang `H1`).
    3. Trong Tx B: lấy lại khóa `(1)..(4)` + hàng `verify_intakes (WHERE request_id = $reqId)`, kiểm lại **đúng `verificationId`, đúng `request_id` (`marker_status = 'PROCESSING_OTP'`), `verifications.status = 'PENDING'`, và `expires_at > clock_timestamp()`** rồi mới so OTP; hoàn tất `marker_status = 'RESOLVED'` **trong cùng Tx B** với: tăng `attempt_count` (`1..4`, qua `SAVEPOINT audit_denial`), tăng `attempt_count = 5 + REVOKED ATTEMPTS_EXCEEDED` + thu hồi Claim Check `NULL`, hoặc tiêu thụ OTP + cấp đúng `1` `resetGrantToken` + `AUD-03`.
    4. Khi rollback Tx B hoặc mất ACK `COMMIT` Tx B: dấu `'PROCESSING_OTP'`/`'QUARANTINED'` trong PostgreSQL **còn nguyên**, chặn mọi yêu cầu khác cho tới khi kết nối đối soát đọc rõ theo `request_id` (`RESOLVED` hay ép `verifications.status = 'REVOKED'`, `revocation_reason = 'ATTEMPT_TRACKING_UNCERTAIN'` + Claim Check `REVOKED/NULL` + `RECONCILED_REVOKED_UNCERTAIN`), hoặc chu kỳ quá `expires_at <= clock_timestamp()` (`RECONCILED_EXPIRED`). **Redis (`ident:otpcycle:quarantined:{verificationId}`) chỉ là gợi ý tăng tốc: hết TTL Redis KHÔNG BAO GIỜ tự mở lại chu kỳ OTP chưa đối soát trong DB.**

- **Nguồn DDL Bắt buộc Từ Baseline `006` (`a660147`) & Trigger `users.email_version` (`R3`)**:
  - Kiểm tra baseline hiện hành trên `main` (`a660147`, kế thừa `b55e189`): ba migration nền `0000_clear_jetstream.sql`, `0001_glorious_black_bolt.sql` & `0002_empty_black_tarantula.sql` tạo `users` (kèm `phone_number` + chỉ mục duy nhất `users_phone_number_uidx` & `users_phone_number_canonical_uidx`), `user_role_assignments`, `accounts`, `verifications`, `sessions`; **chưa có** `outbox_events`, bộ bảng MFA hay trigger `email_version`.
  - Vì vậy trên nhánh hiện hành sau khi đồng bộ `007` (`0003_abnormal_mister_fear.sql`), incremental migration **`0004_password_recovery_foundation.sql`** của `008` nối tiếp chuỗi `0000`–`0003` (bảo toàn 100% các cột & chỉ mục `006` gồm cả `users_phone_number_*`, tương thích tiến từ cả `0000`, `0001`, `0002` lẫn `0003`) và định nghĩa đủ:
    1. **`outbox_events`**: dẫn từ nguồn [005-data-design/databases/identity.md](../005-data-design/databases/identity.md) (§2.6, dòng `630–677`: `id UUID PK`, `aggregate_type VARCHAR(64) NOT NULL`, `aggregate_id UUID NOT NULL`, `event_type VARCHAR(64) NOT NULL`, `payload JSONB NOT NULL`, `revocation_seq BIGINT NULL`, `topic VARCHAR(64) NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()` + chỉ mục `outbox_revocation_seq_idx`), khớp cấu hình Debezium connector.
    2. **Các bảng MFA (`two_factors`, `two_factor_backup_codes`, `two_factor_challenges`)**: dẫn trực tiếp từ [005-data-design/databases/identity.md](../005-data-design/databases/identity.md) (§2.3, dòng `184–293`), giữ nguyên `UUID` FK tới `users(id) ON DELETE CASCADE` và tuyệt đối giữ nguyên cột/ràng buộc hiện hữu của `006` (`users`, `accounts`, `sessions`, `verifications`).
    3. **Trigger PostgreSQL tăng `users.email_version` cho bất biến `E1 → E2 → E1`**:
       `CREATE FUNCTION bump_user_email_version_on_change()` + `CREATE TRIGGER trg_users_bump_email_version BEFORE UPDATE OF email ON users FOR EACH ROW EXECUTE FUNCTION ...` kiểm `IF LOWER(TRIM(NEW.email)) IS DISTINCT FROM LOWER(TRIM(OLD.email)) THEN NEW.email_version := COALESCE(OLD.email_version, 1) + 1; END IF;` — bảo đảm tăng **đúng `1` lần** mỗi khi email chuẩn hóa đổi (không tăng khi cập nhật `session_epoch` hay gán lại cùng email).
  - *(Ghi nhận `R3`: nếu hợp nhất DDL toàn cục `006 -> 008` thuộc Nhóm 2 Bảng B còn chờ chốt trước migration thực tế, gắn rõ cổng phụ thuộc tại `T008`).*

- **Chính sách Worker Dọn Theo Lô cho Cả Hai Bảng `intake` (`R10`)**:
  - Thực thi tách biệt khỏi `ClaimCheckCleanupWorker` (`expires_at + 60m`), phạm vi **chỉ `A-05`** (`purpose = 'PASSWORD_RESET'` / `request_kind IN ('REQUEST', 'RESEND')`), chạy catch-up lúc startup + chu kỳ `60s`, lô `500` dòng dùng `FOR UPDATE SKIP LOCKED` & `clock_timestamp()`:
    1. **`password_recovery_intake_requests`**: các dòng chưa kết thúc `status IN ('ACCEPTED', 'PROCESSING')` có `expires_at <= clock_timestamp()` → chuyển **`status = 'EXPIRED'`**, **`encrypted_email = NULL`**, `processed_at = clock_timestamp()`. Nhờ `FOR UPDATE SKIP LOCKED`, worker không tranh chấp với Pha B đang xử lý; nếu worker đóng `'EXPIRED'` trước, Pha B khi nhận lock đọc thấy `'EXPIRED'` phải dừng an toàn không phát hành OTP; chạy lặp hoàn toàn idempotent.
    2. **`password_recovery_verify_intakes`**: **TUYỆT ĐỐI KHÔNG xóa** dòng có `marker_status IN ('PROCESSING_OTP', 'QUARANTINED')` **HOẶC** gắn với `verifications` (`verification_id IS NOT NULL`) vẫn đang `status = 'PENDING' AND expires_at > clock_timestamp()`. Chỉ xóa cứng (purge) dòng thỏa đồng thời `expires_at <= clock_timestamp()`, `marker_status NOT IN ('PROCESSING_OTP', 'QUARANTINED')`, và (`verification_id IS NULL` hoặc chu kỳ `verifications` đã `'CONSUMED'` / `'REVOKED'` / `'SUPERSEDED'` / `expires_at <= clock_timestamp()`).

- **Bảng `password_recovery_intake_requests` (Mốc Tiếp nhận Bền vững Chung Bước 1 — `FR-003` + `FR-007`)**:
  - Giữ nguyên mốc tiếp nhận **hai pha phi-tài-khoản** tại Identity cho Bước 1 (`request`) và nút gửi lại (`resend`):

  | Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
  |---|---|---|---|
  | `id` | `UUID` | `PRIMARY KEY` | UUIDv7 (`requestId`) |
  | `intake_seq` | `BIGINT` | `GENERATED ALWAYS AS IDENTITY, NOT NULL, UNIQUE` | Số thứ tự đơn điệu lúc Pha A tiếp nhận; **Pha B so sánh `intake.intake_seq > users.last_processed_recovery_intake_seq` sau khóa `users FOR UPDATE` để chặn intake cũ xử lý trễ ghi đè OTP hoặc grant mới hơn** |
  | `request_kind` | `VARCHAR(16)` | `NOT NULL CHECK (request_kind IN ('REQUEST', 'RESEND'))` | Phân loại đầu vào (`REQUEST` từ Bước 1, `RESEND` từ Bước 2 hoặc timeout) |
  | `email_hmac` | `CHAR(64)` | `NOT NULL` | HMAC-SHA256 của email chuẩn hóa (0 plaintext PII) |
  | `encrypted_email` | `TEXT` | `NULL` | Ciphertext `AES-256-GCM` bằng `CLAIM_CHECK_ENCRYPTION_KEY`; **gán `NULL` ngay khi Pha B kết thúc sang `PROCESSED_ISSUED`/`PROCESSED_NOOP`/`STALE_SUPERSEDED`/`EXPIRED`/`FAILED_TERMINAL`** |
  | `key_version` | `VARCHAR(32)` | `NOT NULL` | Phiên bản khóa mã hóa |
  | `request_id` | `VARCHAR(64)` | `NOT NULL` | Mã tương quan log kỹ thuật |
  | `actor_scope` | `VARCHAR(64)` | `NOT NULL` | Ngữ cảnh nguồn (`ACT-GUEST/CUSTOMER_WEB`, `ACT-GUEST/CUSTOMER_MOBILE`) |
  | `status` | `VARCHAR(24)` | `NOT NULL DEFAULT 'ACCEPTED' CHECK (status IN ('ACCEPTED', 'PROCESSING', 'PROCESSED_ISSUED', 'PROCESSED_NOOP', 'STALE_SUPERSEDED', 'EXPIRED', 'FAILED_TERMINAL'))` | Trạng thái tiếp nhận và xử lý nền Pha B |
  | `attempt_count` | `INTEGER` | `NOT NULL DEFAULT 0` | Số lượt worker nội bộ thử xử lý |
  | `lease_owner` | `VARCHAR(128)` | `NULL` | Worker nội bộ giữ lease `SKIP LOCKED` |
  | `lease_expires_at` | `TIMESTAMPTZ` | `NULL` | Mốc hết hạn thuê xử lý |
  | `last_error_code` | `VARCHAR(64)` | `NULL` | Mã lỗi kỹ thuật đã redact (0 PII), ví dụ `BUSINESS_WRITE_FAILED` |
  | `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Mốc tiếp nhận Pha A |
  | `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Mốc hết hạn tiếp nhận (`created_at + 15m`; worker quét dọn dòng quá hạn sang `'EXPIRED'` kèm `encrypted_email = NULL`) |
  | `processed_at` | `TIMESTAMPTZ` | `NULL` | Mốc hoàn tất Pha B |

  - *Bảo đảm kép*: HTTP `POST /request` và `POST /resend` **chỉ** chạy tới mốc ghi bền `password_recovery_intake_requests` + `audit_outbox_events (PASSWORD_RESET_REQUESTED)` rồi `COMMIT` trả `HTTP 200` (hoặc đồng loạt `503`/`500` nếu lỗi ở tầng tiếp nhận chung). Mọi thao tác chạm `users`/`verifications`/`claim_check_payloads`/`password_recovery_reset_grants`/`outbox_events` nằm hoàn toàn trong `Identity Intake Processor` (Pha B bất đồng bộ), nên lỗi **chỉ chạm bản ghi nghiệp vụ thật** hoàn toàn không thể làm rò trạng thái `5xx` vs `200` ra công khai.

- **Hòa giải Bảng `sessions` Thống nhất với `006-customer-login/data-model.md` (`L24–34`)**:
  - Giữ nguyên **100% lược đồ `sessions` của Better Auth 1.7.26 / `006`**: `id` (`UUID PK`), `user_id` (`UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE`), **`token` (`TEXT/VARCHAR(255) NOT NULL UNIQUE` — ánh xạ `Session.token`)**, `expires_at`, `mode`, `absolute_expires_at`, `last_activity_at`, `idle_expires_at`, `created_at`, `updated_at`, `ip_address`, `user_agent`.
  - **Không dùng `sessions.token_hash` và không dùng `sessions.revoked_at`**: theo `006`, thu hồi = **`DELETE FROM sessions`**, hết hạn kiểm trên `expires_at`, `idle_expires_at`, `absolute_expires_at`. BFF chuyển nguyên signed cookie `<rawSessionToken>.<hmac>`; Identity giải ký bằng `BETTER_AUTH_SECRET` lấy `rawSessionToken` khớp **`sessions.token`** khi tra/khóa `FOR SHARE` và đối chiếu hằng thời gian trong RAM trên `DELETE ... RETURNING id, token`.
- **Bảo toàn MFA (`two_factors`, `two_factor_backup_codes`, `two_factor_challenges` theo `005-data-design` & `NFR-SEC-01 §9.14.2–3, §9.14.6`)**:
  - Khách hàng (`CUSTOMER`) không bắt buộc MFA; tài khoản có vai trò vận hành (`ADMIN`, `CINEMA_MANAGER`, `TICKET_SCANNER`, `CONCESSION_STAFF`) hoặc tài khoản đã kích hoạt `two_factors` giữ nguyên 100% `two_factors` (`secret_encrypted`, `verified`) và `two_factor_backup_codes` (`is_active`, `used`) khi `confirm` (Bước 3). Mọi `two_factor_challenges` đang `'PENDING'` được chuyển sang `'EXPIRED'` trong cùng transaction `confirm` (Bước 3).
- **Hợp đồng kiểm phiên đồng thời với `006-customer-login` (`A-03`)**:
  - `A-03` khóa đọc `users FOR SHARE` rồi `accounts FOR SHARE` trong tx tạo `sessions` và xác minh: `users.session_epoch === snapshotEpoch`, `users.status IN ('ACTIVE', 'PENDING_CLOSURE')`, `accounts.password_hash === snapshotPasswordHash` và `accounts.password_compromised_at IS NULL`. Nếu không khớp → rollback, từ chối `401`.
- **Thứ tự khóa bất biến toàn Identity & Kiểm tra sau khóa theo `clock_timestamp()` (`v0.4.0`)**:
  - Mọi giao dịch trên Identity (`intake Pha B`, `verify-otp`, `confirm`, `claim-check` GET, `A-04` đổi email, `security_lock Q4`, `A-03` tạo session) tra cứu không khóa để lấy `user_id`, rồi luôn khóa theo đúng thứ tự duy nhất:
    **`(1) users` → `(2) verifications` → `(3) claim_check_payloads` → `(4) password_recovery_reset_grants` → `(5) accounts` → `(6) two_factor_challenges`**.
  - Kiểm tra **`expires_at > clock_timestamp()`** (không dùng `NOW()`/`transaction_timestamp()`), `users.status IN ('ACTIVE', 'PENDING_CLOSURE')`, **`issued_at > COALESCE(users.security_locked_at, '-infinity')`**, **`users.email === target_email`**, **`users.email_version === target_email_version`** luôn thực thi **SAU KHI giữ đủ khóa** tại **CẢ Bước 2 (`verify-otp`) LẪN Bước 3 (`confirm`)** để loại bỏ race hết hạn, `5` lần sai đồng thời, khóa tài khoản/mở khóa `Q4` và `E1 → E2 → E1` (`A-04`).
- **Ghi bền lượt thử & Lease cùng transaction (`email_dispatch_intents` + `email_delivery_attempts`)**: Tại Notification Service, bước CAS giành/thu hồi lease trên `email_dispatch_intents` và bước `INSERT INTO email_delivery_attempts (..., status = 'ATTEMPTING')` **nằm trong CÙNG 1 PostgreSQL ACID transaction**.

---

## 3. Thực thể tại Notification Service (`services/notification-service` — PostgreSQL)

### 3.1. Bảng `email_dispatch_intents`

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY` | UUIDv7 (`intentId`) |
| `source_event_id` | `UUID` | `NOT NULL, UNIQUE` | **`eventId` từ sự kiện outbox Kafka nguồn (`outbox_events.id`)**; chống trùng tuyệt đối khi Kafka replay (`ON CONFLICT (source_event_id) DO NOTHING`), giữ nguyên `intentId` & khóa Resend |
| `idempotency_key` | `VARCHAR(128)` | `NOT NULL, UNIQUE` | Khóa chống trùng nội bộ và Resend (`pwd-reset/<intent_id>`); giữ **nguyên vẹn cùng toàn bộ payload cuối & `senderIdentity` (`from`, `replyTo`, `brandName`, `to`, `subject`, `html`, `text`, `tags` và đầu vào render từ Claim Check gồm `otpCode`)** qua các lần retry |
| `payload_mac_version` | `VARCHAR(32)` | `NULL CHECK (payload_mac_version IS NULL OR payload_mac_version = 'hmac-sha256-v1')` | Phiên bản chuẩn canonical & thuật toán MAC có khóa (`H2`; `NULL` trước khi gửi lượt `1`) |
| `payload_mac_key_id` | `VARCHAR(64)` | `NULL` | Mã định danh khóa trong `NOTIFICATION_PAYLOAD_MAC_KEYS` ngoài DB dùng đóng băng cho intent này (bảo toàn qua luân chuyển khóa trong cửa sổ retry `>= 2 giờ`) |
| `payload_mac` | `CHAR(64)` | `NULL CHECK (payload_mac IS NULL OR payload_mac ~ '^[0-9a-f]{64}$')` | **`HMAC-SHA-256(key[payload_mac_key_id], canonicalDispatchPayload)`** trên bản biểu diễn ổn định của payload Resend cuối + đầu vào render (`idempotencyKey`, `intentRefTag`, `templateVersion`, `senderIdentity`, `to`, `userName`, `otpCode`, `issuedAt`, `expiresAt`, `{ subject, html, text }`). **Tuyệt đối không lưu bare `SHA-256` hay OTP thô trong DB Notification (`H2`)** |
| `intent_ref_tag` | `VARCHAR(64)` | `NOT NULL, UNIQUE` | Tag mờ ASCII `[A-Za-z0-9_-]` không PII gắn duy nhất trong Resend `tags: [{ name: 'intent_ref', value }]` (không đổi qua retry) |
| `email_type` | `VARCHAR(32)` | `NOT NULL DEFAULT 'SECURITY_CLAIM_CHECK'` | Phân loại email bảo mật |
| `claim_check_id` | `UUID` | `NOT NULL` | `claimId` từ Kafka event |
| `claim_source_service` | `VARCHAR(32)` | `NOT NULL DEFAULT 'IDENTITY'` | Service giữ payload |
| `claim_expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Mốc hết hạn gốc do Identity phát |
| `status` | `VARCHAR(32)` | `NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'EXPIRED', 'EXHAUSTED', 'CANCELLED_BY_SOURCE', 'FAILED_INVARIANT_MISMATCH', 'DELIVERY_UNCERTAIN'))` | **Trạng thái gọi API & lý do dừng gửi (tách biệt khỏi `delivery_outcome`)**: `'SENT'` = Provider nhận intent (`200` mang `data.id` **kể cả không có header `idempotent-replayed: true`**, hoặc webhook `email.sent`/`delivered`); `'CANCELLED_BY_SOURCE'`/`'EXPIRED'` chỉ dừng lượt gọi mới (vẫn đối soát webhook hợp lệ đến muộn); `'FAILED_INVARIANT_MISMATCH'` = `409 invalid_idempotent_request` hoặc **lệch `payload_mac`** khi chưa có `AMBIGUOUS_TIMEOUT`; **`'EXHAUSTED'` CHỈ hợp lệ khi `attempt_count >= max_attempts` VÀ đã loại trừ 100% lượt `'AMBIGUOUS_TIMEOUT'` chưa phân giải**; còn lại bất kỳ lượt `AMBIGUOUS_TIMEOUT` nào chưa có bằng chứng thì giữ **`'DELIVERY_UNCERTAIN'`** (0 gọi lần 6) |
| `delivery_outcome` | `VARCHAR(32)` | `NOT NULL DEFAULT 'PENDING' CHECK (delivery_outcome IN ('PENDING', 'ACCEPTED_BY_PROVIDER', 'DELAYED', 'DELIVERED', 'BOUNCED', 'PROVIDER_FAILED'))` | **Kết quả chuyển phát tách biệt khỏi `status` (`M2`)**: cập nhật đơn điệu `PENDING (0) < ACCEPTED_BY_PROVIDER (1) < DELAYED (2) < { DELIVERED \| BOUNCED \| PROVIDER_FAILED } (3)`; `email.failed` hợp lệ chuyển `PENDING`/`ACCEPTED_BY_PROVIDER`/`DELAYED` → **`PROVIDER_FAILED`** (không hạ cấp `DELIVERED`/`BOUNCED`) và **tuyệt đối bảo toàn lịch sử HTTP ACK/attempt lẫn lý do dừng `status`** |
| `attempt_count` | `INTEGER` | `NOT NULL DEFAULT 0` | Số lần đã thử gửi (`<= max_attempts`), tăng cùng transaction với `INSERT email_delivery_attempts` |
| `max_attempts` | `INTEGER` | `NOT NULL DEFAULT 5` | Giới hạn tự thử lại đã chốt tại Bảng A (`research.md R-03`) |
| `next_retry_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Mốc thử lại kế tiếp (`15s/45s/120s/240s` có jitter) |
| `lease_owner` | `VARCHAR(128)` | `NULL` | Định danh worker đang giữ quyền xử lý intent hiện tại |
| `lease_expires_at` | `TIMESTAMPTZ` | `NULL` | Mốc hết hạn thuê (45s) cho phép thu hồi việc khi worker cũ crash/restart |
| `worker_epoch` | `INTEGER` | `NOT NULL DEFAULT 0` | Bộ đếm fencing tăng `+1` mỗi lần CAS giành lease (trong cùng tx ghi `email_delivery_attempts`) |
| `provider_message_id` | `VARCHAR(128)` | `NULL` | ID email của Resend (`data.email_id` / `data.id`) khi được Provider tiếp nhận ở một lượt gửi đã liên kết xác thực |
| `last_error_code` | `VARCHAR(64)` | `NULL` | Mã lỗi đã lọc (không PII/OTP/bí mật) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Thời điểm tạo intent |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Thời điểm cập nhật |

> **Xử lý `payload_mac_key_id`, Thiếu Khóa, Lệch MAC & Luân chuyển Khóa (`H2`)**:
> - *Lần gửi `1`*: Lấy mới `GET /claim-check/:claimId` → render `subject/html/text` + dựng `canonicalDispatchPayload` → ký bằng khóa hoạt động hiện tại `activeKeyId` từ `NOTIFICATION_PAYLOAD_MAC_KEYS` → lưu `(payload_mac_version, payload_mac_key_id, payload_mac)` trước khi gửi Resend.
> - *Lượt retry `2..5` & Luân chuyển khóa*: Khóa cũ vẫn được giữ trong `NOTIFICATION_PAYLOAD_MAC_KEYS` tối thiểu `>= OTP TTL (15m) + Claim retention (60m)` (tổng **tối thiểu `2 giờ`**). Lượt retry luôn lấy mới Claim Check, dựng lại `canonicalDispatchPayload` bằng `templateVersion` & `senderIdentity` đã đóng băng và tra đúng **`intent.payload_mac_key_id`** để kiểm `crypto.timingSafeEqual`.
> - *Thiếu khóa (`payload_mac_key_id` không có trong env/vault)*: Dừng an toàn lượt thử hiện tại (`0` gọi Resend, ghi `KEY_RING_UNAVAILABLE` + Alert `CRITICAL`), giữ intent ở `FAILED` (nếu còn lượt và `0` ambiguous) hoặc `DELIVERY_UNCERTAIN` để phục hồi sau khi nạp lại khóa trước mốc `15m`.
> - *Lệch MAC (`timingSafeEqual === false`)*: Vi phạm bất biến nội dung gửi/render → **DỪNG retry ngay (`0` đổi `idempotency_key`, `0` gọi Resend, Alert `CRITICAL`)**, chốt `FAILED_INVARIANT_MISMATCH` hoặc giữ **`DELIVERY_UNCERTAIN`** nếu trước đó còn `AMBIGUOUS_TIMEOUT`.

### 3.2. Bảng `email_delivery_attempts`

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY` | UUIDv7 |
| `intent_id` | `UUID` | `NOT NULL, REFERENCES email_dispatch_intents(id) ON DELETE CASCADE` | Liên kết intent gốc |
| `attempt_number` | `INTEGER` | `NOT NULL` | Lượt thử (`1..max_attempts`), ràng buộc `UNIQUE (intent_id, attempt_number)` |
| `attempt_ref_tag` | `VARCHAR(80)` | `NOT NULL, UNIQUE` | Mã tham chiếu nội bộ từng lượt thử tại Notification DB (**không** đưa vào payload Resend để giữ payload bất biến qua các lần retry `idempotencyKey`) |
| `provider_message_id` | `VARCHAR(128)` | `NULL` | `data.email_id` của Resend gắn cho lượt thử khi có bằng chứng xác định (`200 OK` / `idempotent-replayed: true` hoặc gán khi có bằng chứng webhook đơn nhất cho đúng 1 lượt; giữ index tra cứu không-unique `(intent_id, provider_message_id)`) |
| `worker_epoch` | `INTEGER` | `NOT NULL` | Epoch của worker sở hữu lease, ghi bền **trong cùng ACID tx với CAS lease trước** khi gọi HTTP ra ngoài |
| `status` | `VARCHAR(32)` | `NOT NULL CHECK (status IN ('ATTEMPTING', 'SUCCEEDED', 'PROVIDER_REJECTED', 'TRANSIENT_ERROR', 'AMBIGUOUS_TIMEOUT', 'SOURCE_INVALIDATED', 'INTERNAL_AUTH_OR_ROUTING_ERROR', 'INTERNAL_ERROR'))` | Tách `SUCCEEDED` (Provider nhận yêu cầu của lượt này), `PROVIDER_REJECTED` (`email.failed`), `SOURCE_INVALIDATED` (CHỈ `410 GONE` nghiệp vụ nguồn), `INTERNAL_AUTH_OR_ROUTING_ERROR` (`403`/`404`) và `TRANSIENT_ERROR`/`AMBIGUOUS_TIMEOUT` |
| `error_code` | `VARCHAR(64)` | `NULL` | Mã lỗi chuẩn hóa đã lọc (0 email, 0 OTP) |
| `attempted_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Thời điểm bắt đầu lượt thử |

### 3.3. Bảng `email_webhook_events` (Chống trùng & Liên kết đối soát Svix)

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `svix_id` | `VARCHAR(128)` | `PRIMARY KEY` | Header `svix-id` duy nhất; chèn `ON CONFLICT (svix_id) DO NOTHING` chặn **webhook đến trùng** |
| `intent_id` | `UUID` | `NULL, REFERENCES email_dispatch_intents(id) ON DELETE SET NULL` | Intent khớp qua `data.tags.intent_ref` hoặc `provider_message_id` đã ghi của intent |
| `attempt_id` | `UUID` | `NULL, REFERENCES email_delivery_attempts(id) ON DELETE SET NULL` | Lượt gửi cụ thể **CHỈ được gán** khi tồn tại **ĐÚNG MỘT ứng viên** có bằng chứng liên kết trực tiếp (`SELECT id ...` ra đúng 1 lượt khớp `provider_message_id === data.email_id` và không có thêm lượt replay cùng `email_id`, hoặc chỉ có đúng 1 lượt `AMBIGUOUS_TIMEOUT`/`ATTEMPTING` duy nhất của intent); nếu có **$\ge 2$ lượt replay dùng chung `data.email_id`** hoặc **$\ge 2$ lượt mất ACK mơ hồ**, giữ **`attempt_id = NULL`** (vẫn chốt ở `email_dispatch_intents`) |
| `provider_message_id` | `VARCHAR(128)` | `NOT NULL` | `data.email_id` từ webhook Resend |
| `event_type` | `VARCHAR(48)` | `NOT NULL` | `email.sent`, `email.delivery_delayed`, `email.delivered`, `email.bounced`, `email.failed` |
| `event_created_at` | `TIMESTAMPTZ` | `NOT NULL` | Mốc `created_at` từ payload Resend |
| `received_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Mốc nhận & xác minh chữ ký Svix thành công |

---

## 4. Thực thể tại Cinema Core (`services/cinema-core` — PostgreSQL)

### 4.1. Bảng `core_identity_revocations` & Điểm Tuần tự hóa Chung (`pg_advisory_xact_lock`)

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `user_id` | `UUID` | `PRIMARY KEY` | Chủ thể tài khoản |
| `min_valid_session_epoch` | `INTEGER` | `NOT NULL` | Áp dụng cho reset/khóa (`USER_SESSIONS_REVOKED`): mọi token/phiên có `sessionEpoch < min_valid_session_epoch` bị từ chối (`401 SESSION_REVOKED`) |
| `last_revocation_seq` | `BIGINT` | `NOT NULL` | Mốc `revocation_seq` mới nhất đã áp dụng cho user |
| `revoked_at` | `TIMESTAMPTZ` | `NOT NULL` | Mốc ghi tại Identity |
| `synced_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Mốc áp dụng bền tại Core DB |

> **Điểm tuần tự hóa chung cho cả lần thu hồi đầu tiên & thu hồi `sid` (`§9.14.15`)**: Khi một `user_id` chưa có dòng nào trong `core_identity_revocations`, `SELECT ... FOR SHARE` khóa 0 dòng và không chặn được `INSERT` đồng thời của consumer. Do đó **cả mọi giao dịch ghi cần tài khoản khách hàng (`seat_holds`, `orders`, `payment_intents`) lẫn consumer/backfill upsert `core_identity_revocations` hoặc `core_identity_session_revocations` bắt buộc chạy `SELECT pg_advisory_xact_lock(hashtextextended('core_identity_revocations:' || $userId::text, 0))` đầu vùng kiểm-ghi**, rồi mới đọc `core_identity_revocations` (`min_valid_session_epoch`), `core_identity_session_revocations` (`session_id = $sid`) → `401 SESSION_REVOKED`, rồi mới kiểm `core_revocation_sync_state` (`HEALTHY`) → `503 AUTH_VERIFICATION_DEGRADED`.

### 4.2. Bảng `core_applied_revocation_seqs` (Đảm bảo Contiguous Watermark)

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `revocation_seq` | `BIGINT` | `PRIMARY KEY` | Số thứ tự sự kiện thu hồi (`USER_SESSIONS_REVOKED` hoặc `SESSION_SID_REVOKED`) đã được Core áp dụng bền vững vào `core_identity_revocations` / `core_identity_session_revocations` |
| `user_id` | `UUID` | `NOT NULL` | Chủ thể của sự kiện thu hồi |
| `min_valid_session_epoch` | `INTEGER` | `NULL` | Epoch thu hồi nếu là `USER_SESSIONS_REVOKED` (null nếu là `SESSION_SID_REVOKED`) |
| `revoked_session_id` | `UUID` | `NULL` | `session_id` (`sid`) nếu là `SESSION_SID_REVOKED` (null nếu là `USER_SESSIONS_REVOKED`) |
| `applied_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Mốc commit tại Core DB |

### 4.3. Bảng `core_revocation_sync_state` (`§9.14.13` Contiguous Watermark Control & Persistent ACK)

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `singleton_id` | `SMALLINT` | `PRIMARY KEY CHECK (singleton_id = 1)` | Bản ghi duy nhất kiểm soát trạng thái đường đồng bộ thu hồi (khóa `FOR UPDATE` khi tiến watermark) |
| `sync_health` | `VARCHAR(32)` | `NOT NULL DEFAULT 'DEGRADED_SYNCING' CHECK (sync_health IN ('HEALTHY', 'DEGRADED_SYNCING'))` | **Khởi tạo DB lẫn mọi lần process boot/restart mặc định ở `DEGRADED_SYNCING`** (`startupSynced = false`); chỉ chuyển `HEALTHY` khi đạt đủ Gate `M4`/`§9.14.13`. Tự động hạ xuống `'DEGRADED_SYNCING'` ngay khi `clock_timestamp() - last_stream_heartbeat_at > INTERVAL '15 seconds'` (phát hiện cả khi Debezium CDC dừng âm thầm dù Kafka broker khỏe) HOẶC `target_source_watermark > last_applied_source_seq` |
| `last_applied_source_seq` | `BIGINT` | `NOT NULL DEFAULT 0` | **Mốc tiền tố `revocation_seq` liên tục** đã có đủ `..last_applied_source_seq` trong `core_applied_revocation_seqs`; sự kiện nhảy cóc (`seq 10` trước `seq 9`) vẫn được áp dụng ngay vào `core_identity_revocations` / `core_identity_session_revocations` nhưng **không được tăng mốc này vượt qua lỗ hổng** |
| `last_acked_to_identity_seq` | `BIGINT` | `NOT NULL DEFAULT 0` | Mốc `last_applied_source_seq` cao nhất đã gửi ACK thành công tới Identity `POST /api/v1/internal/revocations/ack` cho `'cinema-core-revocation-projection'` (**chỉ gửi sau khi transaction DB Core đã `COMMIT`**, cho phép retry an toàn khi mất phản hồi ACK) |
| `target_source_watermark` | `BIGINT` | `NOT NULL DEFAULT 0` | Mốc nguồn tin cậy mới nhất lấy từ Identity `GET /internal/revocations/watermark` (poll định kỳ mỗi `10s`) |
| `last_stream_heartbeat_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT clock_timestamp()` | Mốc **`source_emitted_at` gắn tại Identity DB** từ sự kiện thu hồi hoặc **heartbeat định kỳ của Identity CDC outbox (`REVOCATION_STREAM_HEARTBEAT`, mỗi `5s`, KHÔNG tăng `identity_revocation_watermarks.last_seq`)** đi qua pipeline `Identity DB → Debezium CDC → Kafka → Core Consumer` (**tuyệt đối KHÔNG lấy đồng hồ cục bộ lúc Core nhận sự kiện làm dấu hiệu tươi**, để nếu CDC kẹt `> 15s` rồi xả lại vẫn bị phát hiện stale!) |
| `degraded_since` | `TIMESTAMPTZ` | `NULL` | Mốc bắt đầu suy giảm |

### 4.4. Bảng `core_identity_session_revocations` (Thu hồi riêng theo `sid` khi `logout-current`)

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `session_id` | `UUID` | `PRIMARY KEY` | Mã phiên `sid` (`S1`) bị đăng xuất riêng lẻ qua `logout-current`; giữ nguyên mọi phiên khác (`S2`) của cùng `user_id` |
| `user_id` | `UUID` | `NOT NULL` | Chủ tài khoản sở hữu phiên; phục vụ khóa `pg_advisory_xact_lock` cùng không gian với giao dịch ghi Core |
| `last_revocation_seq` | `BIGINT` | `NOT NULL` | Mốc `revocation_seq` thống nhất khi phát sự kiện `SESSION_SID_REVOKED` |
| `revoked_at` | `TIMESTAMPTZ` | `NOT NULL` | Mốc xóa phiên tại Identity |
| `retain_until` | `TIMESTAMPTZ` | `NOT NULL` | Mốc tối thiểu giữ dấu chặn `sid`: **`revoked_at + INTERVAL '24 hours'`** (lớn hơn bội lần TTL `exp <= 120s` của assertion cầu nối cộng biên đồng hồ/backfill) |

**Chỉ mục & Quy tắc dọn không làm hở backfill**:
- `core_identity_session_revocations_retain_idx`: `INDEX (retain_until)` và `core_identity_session_revocations_user_idx`: `INDEX (user_id)`.
- Job dọn định kỳ **CHỈ** xóa bản ghi `core_identity_session_revocations` thỏa ĐỒNG THỜI 2 điều kiện: `clock_timestamp() > retain_until` **VÀ** `last_revocation_seq <= (SELECT last_applied_source_seq FROM core_revocation_sync_state WHERE singleton_id = 1)`.
- Với `core_applied_revocation_seqs`, chỉ cho phép cắt bớt các dòng `revocation_seq < sync_state.last_applied_source_seq - 10000` (luôn giữ lại toàn bộ phần tử đứng sau hoặc quanh `last_applied_source_seq`) nên thuật toán tiến tiền tố liên tục **không bao giờ bị hổng gap** khi dọn dấu `sid`.

---

## 5. Vòng đời trạng thái trọng yếu (State Transitions)

### 5.1. Vòng đời OTP 6 Chữ số (`verifications`, `purpose = 'PASSWORD_RESET'`) & Bằng chứng Bước 2 → Bước 3 (`password_recovery_reset_grants`)

#### 5.1.1. Pha 1 & Pha 2 trên `verifications` (`purpose = 'PASSWORD_RESET'`)

| Trạng thái trước | Sự kiện / Điều kiện | Trạng thái sau | Tác dụng phụ & Bất biến |
|---|---|---|---|
| *(Chưa có)* | Pha B xử lý `intake` (`REQUEST` hoặc `RESEND`) hợp lệ cho user `ACTIVE`/`PENDING_CLOSURE`, `intake_seq > last_processed_recovery_intake_seq` | `PENDING` (`attempt_count = 0`, `max_attempts = 5`) | Chụp `target_email` + `target_email_version`, **dưới khóa `users FOR UPDATE` kiểm chống trùng OTP với mọi chu kỳ trong `otpDedupWindow = 24h` theo `otp_hmac_key_id` (`R7`, tối đa `<= 8` lần sinh CSPRNG — quá 8 lần / thiếu khóa thì hủy an toàn giữ nguyên chu kỳ hiện hữu)**, giữ `'0'` đầu → lưu `otp_hmac` + `otp_hmac_key_id`, tạo `claim_check_payloads(ACTIVE, otpCode)` + `outbox_events` + `audit_outbox_events(PASSWORD_RESET_OTP_ISSUED)` cùng tx |
| `PENDING` | Pha B xử lý phát hành OTP mới thành công từ **BƯỚC 1 `REQUEST` HOẶC BƯỚC 2 `RESEND`** (**Một mốc `SUPERSEDED` chung — Finding #3**) | **`SUPERSEDED`** (OTP cũ) → `PENDING` (OTP mới) | **Trong CÙNG ACID tx khóa `users → verifications → claim_check_payloads → password_recovery_reset_grants`**: chuyển OTP cũ sang `SUPERSEDED`, thu hồi đúng `claim_check_payloads` cũ (`REVOKED` + `encrypted_payload = NULL`), chuyển mọi `password_recovery_reset_grants` đang `'ACTIVE'` của user sang `'SUPERSEDED'`, tạo bộ OTP mới (`otp_hmac`, `otp_hmac_key_id`, `claimId`, `source_event_id`) — bảo toàn `A-02`/`A-04`. Các tiếp nhận trung tính/từ chối/retry mail hoặc phát hành hủy do cạn `R7` **không** động chu kỳ hiện có |
| `PENDING` | Bước 2 `verify-otp` nhập **sai** OTP lần `1..4` (`attempt_count < 4` trước tăng; **đã ghi bền dấu `PROCESSING_OTP` theo `request_id` trong Postgres ở Tx A2 TRƯỚC khi so OTP**) | `PENDING` (`attempt_count = attempt_count + 1`) | Lấy lại khóa `(1)..(4)` + dấu `verify_intakes (request_id)` ở Tx B, kiểm đúng `verificationId`/`request_id`/`clock_timestamp()`, tăng `attempt_count + 1` **VÀ hoàn tất dấu `'RESOLVED'` (`WRONG_OTP_RECORDED`)** trong cùng tx (`SAVEPOINT audit_denial` giữ nguyên lượt sai & dấu nếu `PASSWORD_RESET_REJECTED` lỗi). Nếu rollback Tx B hoặc mất ACK `COMMIT` → dấu `'PROCESSING_OTP'`/`'QUARANTINED'` Postgres còn nguyên chặn xác thực mới tới khi đối soát DB (`ATTEMPT_TRACKING_UNCERTAIN` + revoke Claim Check) hoặc hết hạn (`R2`, Redis chỉ tăng tốc; quyết định HTTP công khai thuộc **`H1`**) |
| `PENDING` | Bước 2 `verify-otp` nhập **sai** OTP ở lần thứ **5** (`attempt_count` đạt `5 = max_attempts`; **đã có dấu `PROCESSING_OTP` Postgres**) | **`REVOKED`** (`revocation_reason = 'ATTEMPTS_EXCEEDED'`) | **Trong CÙNG Tx B**: đặt `attempt_count = 5`, `status = 'REVOKED'`, thu hồi ngay `claim_check_payloads` (`REVOKED`, `encrypted_payload = NULL`) **VÀ hoàn tất dấu `'RESOLVED'` (`ATTEMPTS_EXCEEDED_REVOKED`)**; `SAVEPOINT audit_denial` bảo toàn lần 5, dấu & Claim Check `NULL` dù audit từ chối lỗi; mọi lượt đồng thời đọc thấy dấu chưa giải quyết / `status = 'REVOKED'` đều bị chặn. Rollback/mất ACK Tx B → giữ dấu Postgres & đối soát an toàn như trên (`R2`; **`H1`** mở) |
| `PENDING` | Bước 2 `verify-otp` nhập **đúng** 6 chữ số (**sau khóa `(1)..(4)`** + dấu `PROCESSING_OTP` vẫn đạt `expires_at > clock_timestamp()`, `status = 'PENDING'`, `attempt_count < 5`, `users.status IN ('ACTIVE','PENDING_CLOSURE')`, `issued_at > COALESCE(users.security_locked_at, '-infinity')`, `email = target_email`, `email_version = target_email_version`, và lưu bền `audit_outbox_events` tại nguồn) | **`CONSUMED`** (`consumed_at = clock_timestamp()`) | **Trong CÙNG 1 ACID Tx B**: chuyển OTP sang `'CONSUMED'`, thu hồi `claim_check_payloads` (`REVOKED`, `encrypted_payload = NULL`), chèn `password_recovery_reset_grants (UNIQUE(otp_verification_id), grant_token_hash, ACTIVE, 5m)`, chèn `audit_outbox_events (PASSWORD_RESET_OTP_VERIFIED, outcome='SUCCESS', 30d)` **VÀ hoàn tất dấu `'RESOLVED'` (`OTP_VERIFIED_GRANT_ISSUED`)**. Lỗi ghi `audit_outbox_events`/DB nguồn → **ROLLBACK Tx B (giữ dấu `PROCESSING_OTP`/`QUARANTINED` để đối soát an toàn, `0` grant), trả `503 SERVICE_UNAVAILABLE`**. Khi chưa hết tx hay Bước 2 hoàn tất, **0 đổi mật khẩu, 0 sửa `password_compromised_at`, 0 thu hồi phiên hiện hữu (`FR-012`)** |
| `PENDING` | Quá `expires_at` (`clock_timestamp() >= expires_at`, `15m`) khi gọi `verify-otp`, hoặc `users` bị `LOCKED`/`DELETED`/hậu mở khóa `issued_at <= security_locked_at`/đổi email `A-04` (`E1 → E2 → E1`) | **`REVOKED`** (nếu khóa/đóng/đổi email) hoặc từ chối hết hạn `EXPIRED` | Thu hồi `claim_check_payloads` (`REVOKED`/`EXPIRED`, `encrypted_payload = NULL`); `verify-otp` trả đồng nhất `400 INVALID_OR_EXPIRED_OTP`; Claim Check `GET` trả `410 GONE CLAIM_INVALIDATED` / `CLAIM_EXPIRED` |

#### 5.1.2. Pha 3 trên `password_recovery_reset_grants` (Bước 2 → Bước 3)

| Trạng thái trước | Sự kiện / Điều kiện | Trạng thái sau | Tác dụng phụ & Bất biến |
|---|---|---|---|
| *(Chưa có)* | Bước 2 `verify-otp` commit thành công | **`ACTIVE`** (`expires_at = issued_at + 5m`) | Tối đa 1 grant `ACTIVE` / user; trả `resetGrantToken` 256-bit qua HTTPS JSON vào React RAM (`0 Set-Cookie`, 0 lưu URL/storage/MMKV) |
| `ACTIVE` | Bước 3 `confirm` hợp lệ (**sau khóa `(1)..(6)`** vẫn đạt `status = 'ACTIVE'`, `expires_at > clock_timestamp()`, `users.status IN ('ACTIVE','PENDING_CLOSURE')`, `issued_at > COALESCE(users.security_locked_at, '-infinity')`, `email = target_email`, `email_version = target_email_version`, mật khẩu đạt server `PWD-001..004`, audit nguồn thành công) | **`CONSUMED`** (`consumed_at = clock_timestamp()`) | Đổi `accounts.password_hash = pwd2-nfc:...`, gán `password_compromised_at = NULL`, đánh dấu grant `'CONSUMED'`, **`DELETE FROM sessions WHERE user_id = $uid RETURNING id, token`** (chuẩn `006`, `0 Set-Cookie`), chuyển `two_factor_challenges` `PENDING` → `'EXPIRED'` (giữ nguyên `two_factors`), tăng `session_epoch + 1`, tăng `last_seq + 1` sát commit, ghi `outbox_events(USER_SESSIONS_REVOKED)` + `audit_outbox_events(PASSWORD_RESET_COMPLETED)` |
| `ACTIVE` | Pha B phát hành OTP mới (`REQUEST` hoặc `RESEND` — **Finding #3**) | **`SUPERSEDED`** | Bị hủy ngay trong cùng tx phát hành OTP mới (OTP đã `CONSUMED` trước đó vẫn giữ nguyên `'CONSUMED'`); Bước 3 đến sau trả `400 INVALID_OR_EXPIRED_RESET_GRANT` |
| `ACTIVE` | Hết hạn `5m` (`clock_timestamp() >= expires_at`), tài khoản bị `LOCKED`/`DELETED`, hậu mở khóa `issued_at <= security_locked_at`, hoặc đổi email `A-04` (`E1 → E2 → E1`) | **`REVOKED`** (khi lock/close/email change) hoặc từ chối hết hạn | Từ chối `400 INVALID_OR_EXPIRED_RESET_GRANT`; **0 đổi mật khẩu, 0 xóa `password_compromised_at`, 0 thu hồi phiên**; user phải thực hiện lại từ Bước 1 hoặc gửi lại OTP |

### 5.2. Vòng đời đồng bộ thu hồi tại Cinema Core (`core_revocation_sync_state` — `M4`)

| Trạng thái trước | Sự kiện / Điều kiện | Hành vi yêu cầu khách tại Core | Điều kiện chuyển trạng thái |
|---|---|---|---|
| `DEGRADED_SYNCING` *(Khởi tạo / Restart / CDC Stale)* | Core mới khởi tạo / boot, phát hiện gap `revocation_seq`, mất Kafka/CDC, **`clock_timestamp() - last_stream_heartbeat_at > INTERVAL '15 seconds'`** *(ngưỡng phát hiện CDC dừng kể cả khi broker Kafka khỏe)*, HOẶC **`target_source_watermark > last_applied_source_seq`** qua poll `/watermark` | Phiên đã biết thu hồi → **`401 SESSION_REVOKED`**; phiên chưa thấy thu hồi → **`503 AUTH_VERIFICATION_DEGRADED`** (`§9.14.14`, trước `403` sai `owner`) | Ghi nhận `degraded_since = COALESCE(degraded_since, clock_timestamp())`; áp dụng ngay bản ghi đã nhận vào `core_identity_revocations` / `core_identity_session_revocations`, giữ `last_applied_source_seq` liên tiếp; giữ tra cứu công khai `D-01`, QR offline, webhook thanh toán |
| `DEGRADED_SYNCING` | Mạng/Kafka nối lại nhưng `last_applied_source_seq < target_source_watermark`, heartbeat **`source_emitted_at` nguồn CDC (`last_stream_heartbeat_at`)** quá `15s`, chưa đủ ACK/cache instance, **HOẶC** `/since` trả **`410 REVOCATION_HISTORY_PRUNED`** (`afterSeq < earliest_retained_seq - 1`) | **Giữ nguyên `DEGRADED_SYNCING`** (`§9.14.13`, `401` trước `503`) | Kéo bù qua `/internal/revocations/since` để lấp gap; **tuyệt đối cấm tự đánh dấu `HEALTHY` khi gặp `410 REVOCATION_HISTORY_PRUNED`** cho tới khi giao thức reseed tin cậy được duyệt và hoàn tất |
| `HEALTHY` | Poll `GET /internal/revocations/watermark` phát hiện `target_source_watermark > last_applied_source_seq`, hoặc `clock_timestamp() - last_stream_heartbeat_at > INTERVAL '15 seconds'` *(ví dụ Debezium CDC dừng khi broker vẫn UP — kể cả khi không có sự kiện thu hồi mới, nhờ heartbeat nguồn `5s` không tăng `last_seq`)* | Chuyển ngay sang **`DEGRADED_SYNCING`** (`degraded_since = clock_timestamp()`, `401` trước `503`) | Kích hoạt lại luồng `/watermark` + `/since` bù cho tới khi thỏa đủ **cả `4` điều kiện** quay lại `HEALTHY` |
| `DEGRADED_SYNCING` | Thỏa **đồng thời đủ `4` điều kiện (`R9`)**: (1) `last_applied_source_seq` liên tục $\ge$ `target_source_watermark`, (2) heartbeat gắn dấu thời gian nguồn **`Identity DB → Debezium CDC → Kafka → Core`** (`source_emitted_at`) trong hạn `<= 15s`, (3) **cache mọi instance Core** đang phục vụ đã cập nhật **VÀ** `POST /internal/revocations/ack` đã ghi bền thành công, (4) không vướng `410` chưa hoàn tất reseed | Chuyển sang `HEALTHY` | `degraded_since = NULL`, `startupSynced = true`; **kiểm quyền hiện hành `POST /authorize-core-action` (`HTTP 200 + ALLOWED`) cho 3 lệnh ghi/thanh toán trước `403 owner`**, kèm giữ shared `pg_advisory_xact_lock(user_id)` kiểm lại `epoch`, `sid`, `sync_health === 'HEALTHY'` trước `COMMIT` |

### 5.3. Vòng đời Worker Lease, MAC Payload (`H2`) & Webhook `email.failed` tại Notification (`email_dispatch_intents` — `M2`)

| Trạng thái trước | Điều kiện | Hành vi | Trạng thái sau |
|---|---|---|---|
| `PENDING` / `FAILED` | CAS giành `lease_owner`, `worker_epoch + 1`, `attempt_count < max_attempts`, `claim_expires_at > clock_timestamp()` | Ghi CAS + `email_delivery_attempts (ATTEMPTING, attempt_ref_tag)` **trong cùng 1 ACID tx trước** khi gọi HTTP; sau đó gọi mới `GET /internal/claim-check/:claimId` cho lượt thử này (**0 dùng cache lượt trước**) và kiểm **`payload_mac`** bằng `NOTIFICATION_PAYLOAD_MAC_KEYS[payload_mac_key_id]` | `SENDING` (`delivery_outcome = 'PENDING'`) |
| `SENDING` | Thiếu khóa `payload_mac_key_id` trong runtime env/vault hoặc lỗi keyring nội bộ (`H2`) | **0 gọi Resend**, ghi `KEY_RING_UNAVAILABLE` + Alert `CRITICAL`, giữ nguyên lượt đã dùng | `FAILED` (nếu còn lượt & `0` ambiguous) hoặc **`DELIVERY_UNCERTAIN`** |
| `SENDING` | Lệch **`payload_mac`** (giữa Claim Check + bản render hiện tại với MAC đã đóng băng — `H2`) | **DỪNG retry ngay (`0` đổi `idempotency_key`, `0` gọi Resend, Alert `CRITICAL`)** | `FAILED_INVARIANT_MISMATCH` hoặc **`DELIVERY_UNCERTAIN`** *(nếu còn `AMBIGUOUS_TIMEOUT`)* |
| `SENDING` | Kafka replay cùng `source_event_id` hoặc worker cũ quá `worker_epoch` quay lại | Bị chặn ở `UNIQUE(source_event_id)` / `WHERE worker_epoch = $epoch AND status = 'SENDING'` | **Giữ nguyên, 0 gọi Resend trùng** |
| `SENDING` | Claim Check GET trả `410 GONE` kèm mã nghiệp vụ (`CLAIM_INVALIDATED`/`CLAIM_EXPIRED`) hoặc hết TTL `claim_expires_at` | Ghi `SOURCE_INVALIDATED`, **dừng vĩnh viễn mọi lượt gọi Resend mới** (**NHƯNG vẫn giữ mở đối soát cho webhook Svix hợp lệ đến muộn khớp intent này!**) | `CANCELLED_BY_SOURCE` / `EXPIRED` |
| `SENDING` | Claim Check GET trả `403`/`401` hoặc `404` HTML route miss (hoặc `503` khi mất liên lạc Identity / `UPDATE` hết hạn DB thất bại) | Ghi **`INTERNAL_AUTH_OR_ROUTING_ERROR`** / `TRANSIENT_ERROR`, **0 tái sử dụng payload cũ**, phát Alert CRITICAL (`403`/`404` HTML) | `FAILED` *(retry nếu còn lượt, **KHÔNG hủy** `CANCELLED_BY_SOURCE`)* |
| `SENDING` | Resend `5xx`/`429`/`409 concurrent_idempotent_requests`/mất ACK/timeout khi `attempt < max_attempts` | Điều kiện `WHERE worker_epoch = $epoch AND status = 'SENDING'`; lượt retry sau phải gọi mới `GET /claim-check/:claimId` và kiểm khớp **`payload_mac`** (`payload_mac_key_id`), giữ **cùng `idempotency_key` VÀ payload + `senderIdentity` bất biến** (`tags.intent_ref`), chỉ tạo `attempt_ref_tag` nội bộ mới trong DB | `FAILED` |
| `SENDING` | Resend trả **`409 invalid_idempotent_request`** (vi phạm bất biến payload/key giữa các lượt) | **DỪNG retry ngay (`0` đổi key mới, phát Alert `CRITICAL`)**: nếu trước đó chưa từng có `AMBIGUOUS_TIMEOUT` → `FAILED_INVARIANT_MISMATCH`; nếu vẫn còn lượt `AMBIGUOUS_TIMEOUT` chưa phân giải → giữ **`DELIVERY_UNCERTAIN`** | `FAILED_INVARIANT_MISMATCH` hoặc **`DELIVERY_UNCERTAIN`** |
| `SENDING` | Lượt cuối (`attempt === max_attempts = 5`) kết thúc bằng lỗi hoặc timeout: (a) lỗi xác định `4xx/5xx` **VÀ không còn bất kỳ lượt trước đó nào đang ở `'AMBIGUOUS_TIMEOUT'`**; (b) **vẫn tồn tại ít nhất 1 lượt `'AMBIGUOUS_TIMEOUT'`** chưa phân giải (kể cả khi lượt 5 lỗi `403`/permission xác định hoặc timeout) | (a) Chỉ kết luận **`EXHAUSTED`** khi đã loại trừ 100% lượt mơ hồ trước đó (`0` `AMBIGUOUS_TIMEOUT`, `0` `SENT`); (b) **Dù lượt cuối lỗi xác định**, nếu vẫn còn lượt mất ACK chưa phân giải từ trước thì **bắt buộc giữ `DELIVERY_UNCERTAIN`** (cùng `WHERE worker_epoch = $epoch AND status = 'SENDING'`, `0` gọi lần 6) | (a) `EXHAUSTED` / (b) **`DELIVERY_UNCERTAIN`** |
| `SENDING` / `FAILED` / `DELIVERY_UNCERTAIN` / `CANCELLED_BY_SOURCE` / `EXPIRED` | Resend trả `200 OK` mang `data.id` (**KHÔNG phụ thuộc header `idempotent-replayed: true`**) HOẶC nhận Webhook Svix **khớp `tags.intent_ref` / `intent.provider_message_id`** với `email.sent` / `email.delivery_delayed` / `email.delivered` / `email.bounced` *(chống trùng `svix-id`)* | Replay `200` (kể cả khi vắng header `idempotent-replayed: true`) chứng minh Provider đã nhận **intent** (`intent.provider_message_id`, nâng **đơn điệu** `delivery_outcome`: `PENDING < ACCEPTED_BY_PROVIDER < DELAYED < {DELIVERED \| BOUNCED}`). Webhook Svix đến muộn (kể cả sau `CANCELLED_BY_SOURCE`/`EXPIRED`) vẫn đối soát `delivery_outcome` mà **không mở lại lượt gửi mới**, và **chỉ gán `attempt_id`** khi tồn tại **đúng 1 lượt ứng viên có bằng chứng trực tiếp** (`NULL` nếu $\ge 2$ lượt replay hoặc $\ge 2$ lượt `AMBIGUOUS_TIMEOUT`) | **`SENT`** hoặc **giữ nguyên stop-reason (`CANCELLED_BY_SOURCE`/`EXPIRED`)** + cập nhật `delivery_outcome` đơn điệu |
| Mọi trạng thái intent hợp lệ *(chặn trùng `svix-id`)* | Nhận Webhook Svix **`email.failed`** mang `data.email_id` khớp `tags.intent_ref` hoặc `intent.provider_message_id` (`M2`) | **Cập nhật `delivery_outcome`**: chỉ chuyển `PENDING` \| `ACCEPTED_BY_PROVIDER` \| `DELAYED` → **`PROVIDER_FAILED`** (nếu đã từng chốt terminal `DELIVERED` / `BOUNCED` trước đó thì giữ nguyên terminal outcome & ghi anomaly log); **TUYỆT ĐỐI bảo toàn toàn bộ bản ghi HTTP ACK / `email_delivery_attempts` đã lưu trước đó (0 xóa/ghi đè HTTP attempt `SUCCEEDED`/`AMBIGUOUS_TIMEOUT`), VÀ bảo toàn mọi lý do dừng (`CANCELLED_BY_SOURCE`, `EXPIRED`, `FAILED_INVARIANT_MISMATCH`, `DELIVERY_UNCERTAIN`, `EXHAUSTED`, `SENT` — tuyệt đối không mở lại gửi mới sau `410`/TTL/`5` lượt)**; chỉ gán `attempt_id` nếu đúng 1 ứng viên. Nếu `intent.status` đang `'SENDING'` chờ kết quả mà chưa vượt `5` lượt & `0` ambiguous: chỉ đóng `EXHAUSTED` nếu đã hết lượt (`5/5`) hoặc giữ dừng theo kết quả giao dịch; `<= 5` lượt tối đa | Cập nhật `delivery_outcome = 'PROVIDER_FAILED'`; **giữ nguyên stop-reason & HTTP ACK/attempts** *(hệ quả retry tuân trần `max_attempts = 5`)* |
| `DELIVERY_UNCERTAIN` | Webhook Svix **không khớp `tags.intent_ref` hay `intent.provider_message_id`** hoặc chưa có webhook hợp lệ | Không cập nhật `intent` hay `attempt`; ghi `unmatched_webhook_audit` và giữ nguyên | **`DELIVERY_UNCERTAIN`** *(bảo toàn, 0 đoán mò)* |

---

## 6. Danh mục Sai khác Kiến trúc & Dữ liệu giữa `005` / `006` / `007` / `008` và Định hướng đã duyệt (`2026-11-29`)

*(Tách riêng khỏi **Nhóm 1 Bảng A — Tham số nội bộ `A-05`** trong `research.md R-03` và `plan.md`).*
*Mốc phê duyệt định hướng Bảng B từ `v0.3.0`: Chủ sản phẩm xác nhận đồng ý định hướng liên tính năng trong hội thoại ID `681f092b-4b55-4d33-979a-f74c267b52e6` lúc `2026-11-29T15:03:55+07:00`, kèm mở rộng bổ sung của `spec v0.4.0` (`Q2`–`Q5`) đã duyệt lúc `2026-11-29T21:14:22+07:00` (cho bảng `verifications` OTP HMAC + `password_recovery_reset_grants`). **Bảng B vẫn giữ mức ĐỊNH HƯỚNG**, còn phải chạy benchmark sản xuất `p=4` (`TECH-PROP-09`) vs `p=1`, qualification `Expo SDK 58`/Node/Better Auth, sửa **7 điểm Figma `S31` (`sources.md:48`)** và hợp nhất DDL migration `006 -> 008` (gồm `outbox_events`, bộ bảng MFA từ `005`, `verify_intakes` `R2`/`R3` và trigger `email_version` `R3`) ở giai đoạn triển khai.*

| Hạng mục liên tính năng | `005-data-design` | `006-customer-login` | `007-customer-registration` | Định hướng đã duyệt (`2026-11-29`) & Việc cần chốt khi triển khai |
|---|---|---|---|---|
| **1. Phiên bản UUID (`UUIDv7`)** | **`005 §4.1`**: dùng **UUIDv7** (RFC 9562, sinh tuần tự theo thời gian tối ưu B-tree) | `UUIDv7` (`generateUUIDv7` + DB fallback `gen_random_uuid()`, đã cập nhật ở PR `#15`) | `UUIDv7` | **Thống nhất `UUIDv7`** cho mọi khóa chính mới sinh của Identity Service (đồng bộ `005 §4.1`, `006`, `007`, `008`) |
| **2. Kiểu dữ liệu cột DB (`VARCHAR(36)` vs `UUID`)** | **`005 §4.1`**: dùng cột `VARCHAR(36)` lưu chuỗi canonical 36 ký tự **không chứa tiền tố** trong DB | Kiểu `UUID` PostgreSQL | Kiểu `UUID` PostgreSQL | **Đã duyệt định hướng kiểu native `UUID` PostgreSQL** cho `006`/`007`/`008` (giữ không tiền tố trong DB; ghi nhận sai khác với `VARCHAR(36)` của `005 §4.1` khi hợp nhất DDL) |
| **3. Cách biểu diễn định danh ở tầng Ứng dụng / API** | **`005 §4.1`**: cho phép gắn tiền tố ngữ cảnh (`usr_`, `ses_`…) ở tầng API/log rồi Repository tách bỏ khi lưu DB *(lưu ý ERD minh họa `005/databases/identity.md` từng ghi comment `usr_UUIDv7` dễ gây nhầm)* | Chuỗi canonical 36 ký tự | Chuỗi canonical 36 ký tự | **Đã duyệt định hướng chuỗi canonical 36 ký tự** trực tiếp trên contract JSON Zod/Pydantic (nhất quán `007` & `008`) |
| **4. Thuật toán băm `PWD-007` (`p=4` vs `p=1`) & Tiền tố `pwd2-nfc:`** | **`TECH-PROP-09` (`p=4`, `m=65536`, `t=3`) đã duyệt ở mức thiết kế (2026-11-28), còn chờ đo benchmark sản xuất theo `ADR-0008`** | `p=1`, tag `pwd2-nfc:$argon2id$...` | `p=1`, PHC trần `$argon2id$...` | **Đã duyệt lộ trình**: ghi `pwd2-nfc:` tại `A-05`/`006`, giữ `A-03` verifier đọc được **cả hai** (`$argon2id$...` và `pwd2-nfc:`), và **chạy benchmark sản xuất `p=4` (`TECH-PROP-09`) vs `p=1` ở Qualification** để chốt `p` chính thức toàn Identity |
| **5. Hòa giải `sessions` (`006`), Hợp đồng `sessionEpoch` Identity ↔ Core & Cầu nối `006`** | `004-decisions` và **`ADR-0008`** yêu cầu Core xác minh chữ ký, `iss`, `aud`, `exp` JWT cục bộ | `006` pin Better Auth 1.7.26 **`sessions.token` (`Session.token`)**, xóa dòng hoặc hết hạn (`expires_at`/`idle`/`absolute`), **0 dùng `revoked_at`**, chưa phát hành JWT khách | Chỉ đăng ký, không cấp phiên | **Đã duyệt định hướng hợp đồng + Thống nhất schema `006`**: giữ nguyên **`sessions.token` + xóa row** (0 sửa schema `006`, 0 dùng `token_hash`/`revoked_at` trên `sessions`); JWT/assertion đã ký JWKS (`iss`, `aud = 'cinema-core'`, `sub`, `sid`, `sessionEpoch >= 1`, `claimVersion = 1`, `exp <= 120s`), Core từ chối **`401`** khi thiếu/lệch `iss`/`aud`/`claimVersion`/`sessionEpoch`; **cầu nối `006` giải ký `Cookie` lấy `rawSessionToken` khớp `sessions.token` và chạy trong 1 ACID tx khóa `(1) users FOR SHARE → (2) sessions FOR SHARE` kiểm hạn thực tế trước khi ký assertion** + **`A-03` kiểm `FOR SHARE` (`session_epoch`, `password_hash`)** |
| **6. Mở rộng lược đồ `users`, `accounts`, `verifications`, `password_recovery_reset_grants`, `intake`, `outbox` & MFA** | `users` có `status` (`ACTIVE`/`PENDING_CLOSURE`/`DELETED`); có `two_factors`, `two_factor_backup_codes`, `two_factor_challenges`, `outbox_events`, `claim_check_payloads` | Thêm `LOCKED`, `password_compromised_at` trên `accounts` & `users_phone_number_*` (`0002`); giữ nguyên **`sessions` chuẩn `006`**; `0000`–`0002` chưa có `outbox_events`, MFA hay trigger `email_version` | 7 cột `users` cơ sở | **Cập nhật theo `v0.4.1` (`R2`, `R3`, `R7`) + đồng bộ `007`**: migration `0004` (`0004_password_recovery_foundation.sql`) nối tiếp `0000`–`0003` (`0002_empty_black_tarantula.sql` + `0003_abnormal_mister_fear.sql`) bảo đảm đủ `outbox_events` + bộ bảng MFA từ `005`, trigger `BEFORE UPDATE OF email ON users` (`email_version`), `verifications` (`otp_hmac`, `otp_hmac_key_id`, `attempt_count`, `max_attempts`, `target_email`, `target_email_version`), `password_recovery_reset_grants` (`5m`), và bảng thống nhất `password_recovery_verify_intakes` (`marker_status` `R2` + `UNIQUE(verification_id)` chưa giải quyết) + `password_recovery_intake_requests` |
