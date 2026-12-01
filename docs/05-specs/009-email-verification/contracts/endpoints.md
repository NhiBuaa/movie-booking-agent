# HTTP & Event Interface Contracts: Customer Email Verification (A-02)

## 1. Customer Web BFF Routes (`apps/customer-web/src/app/api/auth/verification/...`)

| Route | Auth Required | Purpose | Session Cookie Side Effect |
|---|---|---|---|
| `POST /api/auth/verification/request` | Không (Public) | Yêu cầu gửi / gửi lại OTP xác minh email cho ngữ cảnh chưa đăng nhập (từ sau `A-01` hoặc `/auth/verify-email`). | **0 `Set-Cookie`** |
| `POST /api/auth/verification/send` | Có (`ACT-CUST`) | Yêu cầu gửi / gửi lại OTP cho chính email gắn phiên đang đăng nhập (từ `/profile` hoặc `/auth/verify-email`). | Giữ nguyên phiên hiện tại |
| `POST /api/auth/verification/verify` | Tùy ngữ cảnh (`Public` hoặc `ACT-CUST`) | Xác thực OTP 6 chữ số. Không có phiên -> cập nhật `emailVerified = true`, trả `sessionMode: "unauthenticated"`, **0 `Set-Cookie`**. Có phiên -> kiểm tra email khớp phiên (`USER_MISMATCH` 403 nếu lệch), giữ phiên hiện hành, trả `sessionMode: "authenticated"`. | **0 `Set-Cookie` khi công khai**; giữ nguyên phiên khi đang đăng nhập |

Form đã đăng nhập gửi email đang hiển thị cùng `sessionMode: "authenticated"`. Nếu phiên thiếu hoặc hết hạn, `/verify` trả `401 AUTH_REQUIRED`. Nếu phiên thuộc email khác, `/verify` trả `403 USER_MISMATCH`. Khi bỏ trường `sessionMode`, API tiếp tục xác định ngữ cảnh từ phiên hiện tại. Form dành cho khách gửi email và OTP với `credentials: "omit"`.

Web gửi email đang hiển thị trong body của `/send`. Identity đối chiếu email với phiên hiện tại trước khi trừ hạn mức hoặc cấp OTP. Phiên thuộc email khác nhận `403 USER_MISMATCH`. Client cũ có thể gửi `{}` hoặc body rỗng để thao tác trên email của phiên hiện tại.

### Quy chuẩn Anti-Enumeration tại `POST /api/auth/verification/request` & `/verify` (Public)
1. **Nhóm 1 — Lỗi cú pháp (`400 INVALID_INPUT`):** Email rỗng/sai cú pháp/SĐT, hoặc OTP không đủ đúng 6 chữ số sau `normalizeVerificationOtpInput`. Không trừ bộ đếm OTP.
2. **Nhóm 2 — Từ chối xác thực (`400 EMAIL_VERIFICATION_REJECTED`):** Đồng nhất tuyệt đối across 11 ca (`OTP sai`, `EXPIRED`, `CONSUMED`, `REVOKED`, `SUPERSEDED`, `chưa từng phát hành`, `email không tồn tại`, `đã xác minh`, `LOCKED`, `PENDING_CLOSURE`, `DELETED`). Trả chung thông điệp `UNIFIED_VERIFICATION_REJECTED_MESSAGE`, `0` chi tiết nội bộ.
3. **Nhóm 3 — Vượt ngưỡng tần suất (`429 RATE_LIMITED` + `Retry-After`):** Áp đồng nhất cho cả email thật và email không tồn tại.
4. **Nhóm 4 — Lỗi hạ tầng / fail-closed (`503 SERVICE_DEGRADED`).** Áp dụng khi không xác nhận được hạn mức, ghi bền yêu cầu `/request`, hoặc ghi bền bước kiểm tra bắt buộc của `/verify`. Lỗi phát hành nền của một yêu cầu đã tiếp nhận được xử lý trong Identity.

---

## 2. Identity Service Internal APIs (`services/identity-service/src/http-boundary.ts`)

| Endpoint | Security Header | Purpose |
|---|---|---|
| `POST /api/v1/identity/email-verification/request` | `X-Internal-Service-Key` + `X-Original-Client-IP` | Trả `200` trung tính sau khi ghi bền yêu cầu công khai vào Identity. Tác vụ nền xét điều kiện `ACTIVE`, `!emailVerified` và cooldown trước khi tạo `PENDING` challenge, Claim Check, Outbox và audit trong cùng giao dịch. |
| `POST /api/v1/identity/email-verification/send-authenticated` | `X-Internal-Service-Key` + session validation (`Cookie` chuyển tiếp từ Web) + `X-Original-Client-IP` | Phát hành OTP cho chính phiên đang đăng nhập; khóa chặt vào `session.user.email`. Trả `{ alreadyVerified: true }` nếu tài khoản đã xác minh trên tab/thiết bị khác. |
| `POST /api/v1/identity/email-verification/verify` | `X-Internal-Service-Key` + `X-Original-Client-IP` + `Cookie` khi xác minh trong phiên | Kiểm tra fail-closed limiter, khóa `SELECT ... FOR UPDATE`, đối khớp `HMAC-SHA256`, xử lý nguyên tử lần sai thứ 5 -> `REVOKED`, hoặc cập nhật `CONSUMED` + `users.email_verified = true` + `audit_outbox_events` trong cùng DB transaction. |
| `POST /api/internal/claim-check/consume` | `X-Claim-Check-Key` + `X-Service-Id: notification-service`, qua HTTPS có xác minh CA ở production | Identity kiểm tra `ACTIVE`, `!emailVerified`, `emailVersion` khớp, `challenge.status = 'PENDING'` và `expiresAt > now`, rồi giải mã và trả `{ toEmail, otp, expiresAt }`. Notification giữ nội dung trong bộ nhớ của lượt gửi. Identity trả `410` (`deliver: false`) nếu OTP không còn hiệu lực. |

Trong production, cả Customer Web và Notification kết nối trực tiếp tới Identity qua HTTPS, với CA nội bộ và tên máy chủ khớp chứng thư (TLS-B).

---

## 3. Event Contract (`outbox_events` -> Debezium CDC -> Kafka `outbox.event.notification`)

```json
{
  "schemaVersion": 1,
  "eventId": "0194...",
  "claimId": "0194...",
  "purpose": "EMAIL_VERIFICATION",
  "emailVersion": 1,
  "issuedAt": "2026-11-30T10:00:00.000Z",
  "expiresAt": "2026-11-30T10:15:00.000Z"
}
```
> **Cấm tuyệt đối** trường `email`, `toEmail`, `otp`, `name`, `phone`, `ip` trên Outbox `notification` & Kafka.

---

## 4. Notification Service Webhook (`POST /api/v1/notifications/webhooks/resend`)
- Đọc **raw request body** UTF-8 trước khi parse JSON.
- Yêu cầu headers `svix-id`, `svix-timestamp`, `svix-signature`.
- Xác thực qua `resend.webhooks.verify(...)` với `RESEND_WEBHOOK_SECRET`.
- Gửi tag `cinora_dispatch_intent` chứa UUID của ý định chuyển phát đối với lượt gửi mới. Nếu mất phản hồi gửi, webhook có chữ ký có thể liên kết ID của Resend với ý định đã bật tag. Trong `SENDING` và `FAILED_RETRYABLE`, lưu webhook để worker đối soát theo thứ tự nhận sau khi có phản hồi gửi thành công. Với ý định đã `CANCELLED` hoặc `EXHAUSTED`, hệ thống ghi nhận bằng chứng webhook và giữ trạng thái dừng gửi.
- Khi thử lại một lượt đã lưu trước thay đổi này, giữ nguyên khóa idempotency và body không có tag của lần gửi ban đầu.
- Áp trạng thái đơn điệu:
  - `email.sent` -> `SENT` (nếu chưa tới `DELIVERED` / `BOUNCED` / terminal)
  - `email.delivered` -> `DELIVERED`
  - `email.bounced` / `email.complained` -> `BOUNCED` nếu trạng thái chưa kết thúc. Mỗi dispatch đã đối soát ghi tối đa một cảnh báo không PII cho nhóm sự kiện này, kể cả khi giữ trạng thái `DELIVERED`.
  - Lặp sự kiện cùng `svix-id` -> trả `200 { ok: true, duplicate: true }`.
