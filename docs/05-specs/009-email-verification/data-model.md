# Data Model & Migration Design: Customer Email Verification (A-02)

**Feature**: `009-email-verification`  
**Owners**: Identity Service (`services/identity-service`) & Notification Service (`services/notification-service`)

---

## 1. Identity Service PostgreSQL Schema (`services/identity-service/src/db/schema.ts`)

### 1.1 Alterations to `users` Table
- `email_version` (`integer`, `NOT NULL`, `DEFAULT 1`): Tăng đơn điệu mỗi khi email của người dùng thay đổi qua `A-04`. Mọi challenge OTP và Claim Check chụp lại giá trị `email_version` tại thời điểm phát hành để vô hiệu hóa vĩnh viễn ngay cả khi email đổi `E1 -> E2 -> E1`.
- `email_verified_at` (`timestamp with time zone`, `NULL`): Ghi dấu thời điểm UTC xác minh email thành công tại nguồn thẩm quyền Identity.
- Hiện hữu giữ nguyên: `email_verified` (`boolean`, `NOT NULL`, `DEFAULT false`), `status` (`'ACTIVE' | 'LOCKED' | 'PENDING_CLOSURE' | 'DELETED'`).

### 1.2 New Table: `email_verification_challenges`
Chứa vòng đời từng mã OTP 6 chữ số cho mục đích `EMAIL_VERIFICATION` (tách biệt hoàn toàn khỏi `PASSWORD_RESET` và bảng Better Auth `verifications`).

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `uuid` | PK | Định danh thử thách (UUIDv7/v4) |
| `user_id` | `uuid` | FK -> `users.id`, `NOT NULL` | Chủ sở hữu tài khoản |
| `purpose` | `text` | `NOT NULL`, `'EMAIL_VERIFICATION'` | Mục đích sử dụng duy nhất |
| `email_snapshot` | `text` | `NOT NULL` | Email chuẩn hóa lúc cấp OTP |
| `email_version` | `integer` | `NOT NULL` | Phiên bản liên kết email lúc cấp |
| `otp_hmac` | `text` | `NOT NULL` | `HMAC-SHA256(pepper, "${id}:${purpose}:${userId}:${emailVersion}:${otp}")` |
| `status` | `text` | `NOT NULL`, `'PENDING' \| 'CONSUMED' \| 'REVOKED' \| 'SUPERSEDED'` | Trạng thái vòng đời |
| `failed_attempts` | `integer` | `NOT NULL`, `DEFAULT 0` | Số lần nhập sai (`0..5`) |
| `max_attempts` | `integer` | `NOT NULL`, `DEFAULT 5` | Ngưỡng tối đa trước `REVOKED` |
| `issued_at` | `timestamp with time zone` | `NOT NULL`, `DEFAULT now()` | Mốc tính hiệu lực 15 phút |
| `expires_at` | `timestamp with time zone` | `NOT NULL` | `issued_at + interval '15 minutes'` |
| `consumed_at` | `timestamp with time zone` | `NULL` | Mốc xác thực thành công |
| `revoked_at` | `timestamp with time zone` | `NULL` | Mốc vô hiệu tại lần sai thứ 5 |
| `superseded_at` | `timestamp with time zone` | `NULL` | Mốc bị thay thế bởi phát hành mới |

**Indexes & Concurrency Constraints:**
- **Partial Unique Index `idx_evc_one_pending_per_user`:** `UNIQUE (user_id, purpose) WHERE status = 'PENDING'`.
- **Lookup Index `idx_evc_user_issued_at`:** `(user_id, purpose, issued_at DESC)`.

### 1.3 New Table: `claim_check_payloads`
Identity lưu tạm nội dung email và OTP đã mã hóa theo Claim Check (`TECH-PROP-03`). Mỗi lượt gửi, Identity xác thực Notification và giải mã nội dung khi thử thách còn hợp lệ. Notification giữ nội dung trả về trong bộ nhớ của lượt gửi.

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `claim_id` | `uuid` | PK | Mã tham chiếu mờ duy nhất đưa lên Outbox/Kafka |
| `challenge_id` | `uuid` | FK -> `email_verification_challenges.id`, `NOT NULL` | Thử thách OTP nguồn |
| `user_id` | `uuid` | FK -> `users.id`, `NOT NULL` | Chủ tài khoản |
| `purpose` | `text` | `NOT NULL`, `'EMAIL_VERIFICATION'` | Khớp với challenge |
| `encrypted_payload` | `text` | `NOT NULL` | AES-256-GCM ciphertext chứa `{ toEmail, otp, userId, emailVersion, expiresAt }` |
| `consume_count` | `integer` | `NOT NULL`, `DEFAULT 0` | Số lần Notification lấy nội dung (tối đa theo retry hợp lệ) |
| `last_consumed_at` | `timestamp with time zone` | `NULL` | Lần lấy nội dung gần nhất |
| `expires_at` | `timestamp with time zone` | `NOT NULL` | Khớp `challenge.expires_at` |
| `created_at` | `timestamp with time zone` | `NOT NULL`, `DEFAULT now()` | Thời điểm tạo cùng Outbox |

### 1.4 New Table: `audit_outbox_events` (`NFR-SEC-02` Option A Source Audit Outbox)
Đảm bảo nguyên tắc **Option A**: lưu bền bản ghi kiểm toán bắt buộc trong cùng transaction nghiệp vụ với thao tác đổi trạng thái (`emailVerified = true`, phát hành OTP). Lần sai thứ năm vẫn thu hồi OTP khi lỗi chỉ nằm ở ghi audit từ chối. Identity trả `503` nếu chưa xác nhận ghi bền bộ đếm. Lưu tối đa 30 ngày kể từ `original_occurred_at` (chuyển tiếp bù không reset hạn 30 ngày). **Cấm tuyệt đối OTP, email rõ, IP thô, User-Agent thô.**

| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `uuid` | PK | Định danh sự kiện audit |
| `correlation_id` | `text` | `NOT NULL` | ID tương quan yêu cầu |
| `actor_type` | `text` | `NOT NULL` | `'CUSTOMER' \| 'GUEST' \| 'SYSTEM'` |
| `actor_id_hmac` | `text` | `NULL` | HMAC định danh (không rõ email/IP thô) |
| `action` | `text` | `NOT NULL` | `'OTP_ISSUED' \| 'OTP_SUPERSEDED' \| 'OTP_VERIFY_SUCCEEDED' \| 'OTP_VERIFY_FAILED' \| 'OTP_REVOKED_MAX_ATTEMPTS' \| 'EMAIL_VERIFIED'` |
| `target_user_id` | `uuid` | `NULL` | ID người dùng bị tác động |
| `outcome` | `text` | `NOT NULL` | `'SUCCEEDED' \| 'REJECTED' \| 'DEGRADED'` |
| `reason_code` | `text` | `NOT NULL` | Mã lý do chuẩn hóa |
| `original_occurred_at` | `timestamp with time zone` | `NOT NULL`, `DEFAULT now()` | Mốc gốc 30 ngày (không đổi khi retry) |
| `retention_expires_at` | `timestamp with time zone` | `NOT NULL` | `original_occurred_at + interval '30 days'` |
| `delivery_status` | `text` | `NOT NULL`, `DEFAULT 'PENDING'` | `'PENDING' \| 'FORWARDED' \| 'FAILED'` |
| `forward_attempts` | `integer` | `NOT NULL`, `DEFAULT 0` | Số lượt chuyển tiếp tới collector |
| `last_forward_error` | `text` | `NULL` | Mã lỗi tóm tắt (không chứa PII) |
| `forwarded_at` | `timestamp with time zone` | `NULL` | Mốc đã chuyển tới collector |

### 1.5 Existing `outbox_events` & Logical Replication Publication
- Khi phát hành OTP `A-02`, chèn một dòng vào `outbox_events`:
  - `aggregate_type = 'notification'`
  - `aggregate_id = claimId` (khác `userId`, giữ nguyên bất biến `A-01` `WHERE aggregate_id = createdUser.id`)
  - `event_type = 'EMAIL_VERIFICATION_REQUESTED'`
  - `payload = { schemaVersion: 1, eventId, claimId, purpose: 'EMAIL_VERIFICATION', emailVersion, issuedAt, expiresAt }` — **0 byte PII / 0 byte OTP / 0 byte email**.
- Migrations `0004`–`0005` tạo và xác nhận publication `identity_outbox_pub` chỉ phát `INSERT` cho các dòng `aggregate_type = 'notification'`. Truy vấn snapshot của Debezium dùng cùng bộ lọc.

### 1.6 Yêu cầu gửi lại công khai chờ xử lý

Migration `0006` tạo `email_verification_request_receipts` trong PostgreSQL của Identity. Bản ghi gồm mã UUID, email đã chuẩn hóa trong payload mã hóa, thời điểm tiếp nhận, thời điểm có thể xử lý, thời điểm hết hạn và số lần đã thử. Đầu vào được đệm trước khi mã hóa và gắn với mã bản ghi. Tác vụ nền dọn yêu cầu quá hạn sau cửa sổ xử lý 5 phút và bỏ yêu cầu sau tối đa 5 lần xử lý.

Tác vụ nền khóa bản ghi theo thứ tự đến hạn, xác nhận lại trạng thái tài khoản và cooldown, rồi lưu phát hành OTP cùng audit, Claim Check, Outbox và xóa bản ghi tiếp nhận trong một giao dịch. Bảng này nằm ngoài publication CDC. Kafka vẫn chỉ nhận mã tham chiếu Claim Check sau khi Identity đã phát hành OTP.

---

## 2. Notification Service PostgreSQL Schema (`services/notification-service/src/db/schema.ts`)

> **Bất biến cứng `FR-009` / `SC-004`:** Mọi bảng thuộc Notification DB **tuyệt đối không có cột hay giá trị chứa địa chỉ email rõ hoặc mã OTP 6 chữ số**.

### 2.1 `inbox_consumer_dedupes`
| Cột | Kiểu dữ liệu | Ràng buộc |
|---|---|---|
| `event_id` | `text` | PK (từ header `id` của Debezium Outbox / JSON payload `eventId`) |
| `topic` | `text` | `NOT NULL` |
| `received_at` | `timestamp with time zone` | `NOT NULL`, `DEFAULT now()` |

### 2.2 `email_dispatch_intents`
| Cột | Kiểu dữ liệu | Ràng buộc | Mô tả |
|---|---|---|---|
| `id` | `uuid` | PK | Dùng làm `idempotencyKey = "email-verification/" + id` |
| `claim_id` | `uuid` | `UNIQUE`, `NOT NULL` | Tham chiếu mờ Claim Check từ Kafka |
| `source_event_id` | `text` | `NOT NULL` | ID sự kiện nguồn |
| `purpose` | `text` | `NOT NULL` | `'EMAIL_VERIFICATION'` |
| `status` | `text` | `NOT NULL` | `'PENDING' \| 'SENDING' \| 'SENT' \| 'DELIVERED' \| 'BOUNCED' \| 'FAILED_RETRYABLE' \| 'CANCELLED' \| 'EXHAUSTED'` |
| `attempt_count` | `integer` | `NOT NULL`, `DEFAULT 0` | Số lượt đã thử gửi |
| `max_attempts` | `integer` | `NOT NULL`, `DEFAULT 5` | Ngưỡng tối đa trước `EXHAUSTED` |
| `lease_token` | `uuid` | `NULL` | Token khóa xử lý CAS `R2-N03` |
| `lease_expires_at` | `timestamp with time zone` | `NULL` | Hạn lease worker |
| `next_retry_at` | `timestamp with time zone` | `NOT NULL`, `DEFAULT now()` | Thời điểm được phép xử lý tiếp |
| `provider_message_id` | `text` | `NULL` | ID email do Resend trả về (`data.id`) |
| `last_error_code` | `text` | `NULL` | Mã lỗi chuẩn hóa không PII |
| `operational_alert_emitted_at` | `timestamp with time zone` | `NULL` | Mốc phát cảnh báo `EXHAUSTED` (`BR-33`) |
| `expires_at` | `timestamp with time zone` | `NOT NULL` | Mốc hết hiệu lực của OTP nguồn |
| `created_at` | `timestamp with time zone` | `NOT NULL`, `DEFAULT now()` | |
| `updated_at` | `timestamp with time zone` | `NOT NULL`, `DEFAULT now()` | |

### 2.3 `email_delivery_attempts`
- `id` (`uuid` PK), `intent_id` (`uuid` FK -> `email_dispatch_intents.id`), `attempt_number` (`integer`), `idempotency_key` (`text`), `status` (`'CLAIMED' | 'SENT' | 'RETRYABLE_ERROR' | 'UNKNOWN_OUTCOME' | 'CANCELLED' | 'TERMINAL_ERROR'`), `provider_message_id` (`text` nullable), `provider_status_code` (`integer` nullable), `error_code` (`text` nullable), `attempted_at` (`timestamptz`).
- `resend_correlation_enabled` (`boolean NOT NULL DEFAULT false`) ghi nhận body của khóa idempotency có tag đối soát hay không. Các lượt thử lại kế thừa giá trị đã lưu để giữ nguyên body.

### 2.4 `notification_webhook_events`
- `provider_event_id` (`text` PK — lấy từ `svix-id` đã xác minh), `event_type` (`text`), `provider_message_id` (`text` nullable), `occurred_at` (`timestamptz`), `received_at` (`timestamptz`), `receipt_order` (`bigint` generated identity để đối soát theo thứ tự nhận), `applied` (`boolean`).

### 2.5 Hàng chờ lỗi Kafka và cảnh báo vận hành

- `kafka_poison_records` lưu tọa độ message (`topic`, `partition`, `offset`), mã lỗi và thời điểm cách ly. Bộ ba tọa độ là duy nhất. Payload và header thô không được lưu.
- `notification_operational_alerts` lưu cảnh báo `DISPATCH_EXHAUSTED` hoặc `DISPATCH_BOUNCED` theo ý định chuyển phát. Cặp `(intent_id, alert_type)` là duy nhất. Trạng thái, số lần thử, lần thử tiếp theo và lease hỗ trợ chuyển tiếp lại khi đích chưa sẵn sàng.

---

## 3. State Transition Invariants

### 3.1 Verification Challenge State Machine
```
[Issued] --> PENDING --(valid OTP + ACTIVE + !emailVerified + same emailVersion + source audit OK)--> CONSUMED (user.emailVerified = true)
                |
                +--(5th wrong attempt atomically)--> REVOKED
                |
                +--(new A-02 OTP issued cleanly)--> SUPERSEDED
                |
                +--(now >= expires_at)------------> EXPIRED (computed / read rejection; expires_at immutable)
```

### 3.2 Notification Dispatch Intent Monotonic Transitions
- Worker active loop: `PENDING` / `FAILED_RETRYABLE` -> (lease CAS) `SENDING` -> (`CANCELLED` | `SENT` | `FAILED_RETRYABLE` | `EXHAUSTED`).
- Webhook reconciliation: `SENT` -> `DELIVERED` | `BOUNCED` (chặn cập nhật lùi nếu đã là `DELIVERED`, `BOUNCED`, `CANCELLED` hoặc `EXHAUSTED`).
- Bằng chứng webhook được tra theo ID thư của Resend sau khi liên kết. Bằng chứng vẫn giữ được khi lượt gửi đã dừng và `applied = false` nếu webhook không đổi trạng thái ý định.
