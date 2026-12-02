# Quickstart & Verification Guide: Customer Email Verification (A-02)

Chạy các lệnh từ thư mục gốc của checkout có A-02 Giai đoạn 1. Phạm vi gồm Customer Web, Identity, Notification và chuỗi CDC. Customer Mobile (`T025`) thuộc Giai đoạn 2.

## 1. Biến môi trường cần thiết

Sao chép và bổ sung vào `.env.dev` (hoặc `.env.prod`) theo `.env.dev.example` / `.env.prod.example` — **không commit khóa thật lên Git**:
- `RESEND_API_KEY`: Khóa API dùng trong production hoặc khi kiểm thử chuyển phát qua tài khoản Resend đã được cấp cho môi trường thử. Các bộ kiểm thử tự động dùng endpoint HTTP cục bộ.
- `RESEND_FROM_EMAIL`: Địa chỉ người gửi thuộc domain đã verify trên Resend (ví dụ `Cinora Cinema <no-reply@your-verified-domain.com>`)
- `RESEND_WEBHOOK_SECRET`: Signing secret (`whsec_...`) của webhook endpoint trên Resend
- `OTP_HMAC_SECRET`: Secret >= 32 ký tự băm OTP HMAC-SHA256 tại Identity
- `CLAIM_CHECK_ENCRYPTION_KEY`: Khóa 32-byte (hex 64 ký tự hoặc base64) mã hóa AES-256-GCM payload Claim Check
- `INTERNAL_SERVICE_KEY`: Khóa nội bộ của BFF khi gọi Identity.
- `CLAIM_CHECK_SERVICE_KEY`: Khóa riêng chỉ cấp cho Identity và Notification để gọi Claim Check. Đặt `DEV_CLAIM_CHECK_SERVICE_KEY` trong `.env.dev` khi chạy Compose dev.
- `VERIFICATION_INGRESS_KEY`: Khóa ngẫu nhiên tối thiểu 32 byte, chỉ cấp cho Caddy và Customer Web production. Compose dev dùng `DEV_VERIFICATION_INGRESS_KEY`. Caddy gắn khóa cho đường dẫn A-02 và ghi IP đã xác minh. Edge Signer ký IP theo phương thức và đường dẫn. Customer Web kiểm cả khóa và chữ ký trước khi gửi IP đến Identity. Các cổng dev công bố trên host mặc định chỉ nhận kết nối ở `127.0.0.1`.
- `IDENTITY_CDC_PASSWORD`: Mật khẩu riêng tối thiểu 32 ký tự cho vai trò `identity_cdc`. Compose dev dùng `DEV_IDENTITY_CDC_PASSWORD`. Job `identity-cdc-provision` cấp quyền đọc Outbox sau migration. Kafka Connect nhận tham chiếu biến môi trường thay cho mật khẩu trong cấu hình connector. Xem [vận hành replication slot](../../06-decisions/0007-transactional-outbox-debezium-kafka.md#vận-hành-replication-slot-identity) khi cấu hình dung lượng hoặc thay mật khẩu.
- Production dùng **TLS-B với xác thực hai chiều (mTLS)**. Customer Web và Notification gọi trực tiếp `https://identity.internal:4010`. Ops đặt đường dẫn tuyệt đối tới ba tệp PEM trên host trong `IDENTITY_TLS_CERT_FILE` (chuỗi chứng thư có tên `identity.internal`), `IDENTITY_TLS_KEY_FILE` (khóa riêng) và `IDENTITY_INTERNAL_CA_FILE` (CA nội bộ). Cấp chứng thư client riêng với định danh `web-bff` và `notification-service`. Đặt đường dẫn host trong `WEB_BFF_MTLS_CERT_FILE` / `WEB_BFF_MTLS_KEY_FILE` và `NOTIFICATION_MTLS_CERT_FILE` / `NOTIFICATION_MTLS_KEY_FILE`. Compose gắn các tệp chỉ đọc và mỗi dịch vụ chỉ nhận khóa riêng của mình. Cấp quyền đọc phù hợp cho tài khoản chạy container. Khi thay chứng thư, nạp lại các dịch vụ liên quan rồi kiểm Web, Notification và healthcheck Identity.
- `NOTIFICATION_POSTGRES_PASSWORD`: Mật khẩu của `notification-db` trong Compose production. Notification nhận mật khẩu thô và dùng percent-encoding khi tạo DSN. Nếu đặt `NOTIFICATION_DATABASE_URL`, cung cấp DSN PostgreSQL có thông tin xác thực đã percent-encode. Compose vẫn yêu cầu mật khẩu cho `notification-db`.
- `IDENTITY_AUDIT_COLLECTOR_URL` và `NOTIFICATION_ALERT_WEBHOOK_URL`: Đích chuyển tiếp tùy chọn. Giữ trống cho tới khi chủ dự án xác nhận đích và hợp đồng nhận. Hàng chờ được lưu ở service nguồn.

## 2. Chạy kiểm thử tự động (Không cần `RESEND_API_KEY` thật — tuân thủ `OBS-06`)

```powershell
# 1. Cài dependencies trong worktree
npm ci

# 2. Kiểm tra Contracts + Customer Web tests (unit + API route tests)
npm run test:all

# 3. Kiểm tra Identity Service unit & integration (cần Docker cho Testcontainers PG/Redis)
npm run test:identity:unit
npm run test:identity

# 4. Kiểm tra Notification Service unit & integration (dùng Resend SDK nối HTTP server test 127.0.0.1 + Testcontainers PG/Kafka)
npm run test:notification

# 5. Typecheck & Build toàn repo
npm run typecheck
npm run build
node --test infra/debezium/register-connectors.test.mjs

# 6. Đo riêng độ trễ 11 ca từ chối OTP, tuần tự và đồng thời
npm run test --workspace=@platform/identity-service -- tests/email-verification.integration.test.ts -t 'maintains response and timing parity' --silent=false

# 7. Kiểm CDC bằng Compose cô lập và đích gửi HTTP cục bộ như CI
node infra/debezium/identity-cdc-smoke.mjs

# 8. Chạy Playwright A-02 trên Edge desktop và mobile
Push-Location apps/customer-web
npx playwright test e2e/email-verification.e2e.spec.ts --project=desktop-edge --project=mobile-edge
Pop-Location
```

Identity áp ngưỡng phản hồi mặc định `100 ms` cho luồng xác minh OTP công khai hợp lệ về cú pháp khi xác định được ngữ cảnh khách. Bài tích hợp đo HTTP trên loopback, kiểm cùng mã lỗi và nội dung phản hồi, đồng thời kiểm không cấp cookie ở 11 ca từ chối. Số đo cục bộ không thay cho phép kiểm dưới tải production.

## 3. Chạy đầy đủ Docker Compose CDC Pipeline (`dev` / `prd`)

```powershell
# Kiểm tra cấu hình Compose
docker compose -f docker-compose.dev.yml --env-file .env.dev config --quiet
docker compose -f docker-compose.prod.yml --env-file .env.prod config --quiet
node infra/debezium/register-connectors.mjs --print-config

# Khởi động stack gồm PostgreSQL (wal_level=logical), Redis, Kafka KRaft, Debezium Connect, Identity, Notification, Web
docker compose -f docker-compose.dev.yml --env-file .env.dev up --build
```

Khi chạy thử với tài khoản Resend được cấp cho môi trường thử:
1. Đăng ký tài khoản mới tại `http://localhost:3000/auth/register`.
2. Identity ghi `users`, `email_verification_challenges`, `claim_check_payloads`, `audit_outbox_events` và `outbox_events` (`aggregate_type='notification'`).
3. Debezium CDC đẩy event mờ sang Kafka topic `outbox.event.notification`.
4. Notification gọi `POST /api/internal/claim-check/consume` với `X-Claim-Check-Key` và `X-Service-Id: notification-service`. Identity giữ khóa mã hóa, kiểm tra thử thách còn hợp lệ rồi giải mã email và OTP. Notification chỉ giữ nội dung được trả về trong bộ nhớ của lượt gửi Resend.
5. Nhập OTP tại `http://localhost:3000/auth/verify-email` hoặc đăng nhập vào `/profile` để xác minh và mở khóa giữ ghế (`B-01`) trên Customer Web.

## 4. Kiểm chứng trước khi nghiệm thu

- Chạy cụm CDC trong môi trường nghiệm thu với chứng thư TLS-B của Ops. Kiểm Web gọi được Identity, Notification lấy được Claim Check và Identity báo khỏe. Kiểm kết nối bị từ chối khi CA hoặc tên máy chủ sai.
- Kiểm chuyển phát và webhook có chữ ký với Resend staging. Xác nhận đích audit đáp ứng hạn lưu gốc 30 ngày và đích cảnh báo nhận được sự kiện vận hành. Giữ các URL chuyển tiếp trống khi chưa có đích được duyệt.
- Kiểm bàn phím và trình đọc màn hình, cùng thu phóng trình duyệt thật ở mức 200%. Playwright/axe có phép kiểm reflow ở 320 CSS px riêng.
- Đo lại độ trễ xác minh OTP trên môi trường tương đương production, gồm tải thường và tải đồng thời.

Phạm vi đặt vé của đợt này gồm cổng xác minh và quay lại chọn ghế. Combo/checkout ngoài fixture hiện có thuộc phạm vi mở rộng.
