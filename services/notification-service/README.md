# Notification Service (`services/notification-service`)

Dịch vụ gửi email xác minh [A-02](../../docs/05-specs/009-email-verification/spec.md) và email khôi phục mật khẩu [A-05](../../docs/05-specs/008-password-recovery/spec.md). Dịch vụ sở hữu trạng thái chuyển phát và lịch sử thử gửi. Identity sở hữu việc phát hành và xác minh mã. Ranh giới giữa các dịch vụ được xác định trong [thiết kế microservices](../../docs/05-specs/004-service-decomposition/spec.md).

## Luồng chuyển phát

- **A-02** nhận các Claim Check do Debezium chuyển từ outbox Identity qua Kafka. Consumer chỉ commit offset sau khi ghi bền ý định gửi hoặc metadata của bản ghi lỗi. Worker lấy lại nội dung từ Identity trước mỗi lần thử, dùng cùng khóa idempotency và gửi qua Resend SDK trong dev và production. Kiểm thử tự động dùng đích HTTP cục bộ được cấu hình tường minh. Dịch vụ lưu hàng đợi cảnh báo vận hành và theo dõi Kafka để báo trạng thái tại `GET /health`.
- **A-05** dùng relay nội bộ của môi trường dev, [worker Claim Check và kiểm MAC](src/application/claim-check-email.worker.ts), [worker thu hồi lease hết hạn](src/application/stale-lease-reaper.worker.ts) và [mẫu email OTP](src/infrastructure/otp-email-template.ts). Route nhận sự kiện `POST /internal/dev/dispatch-events` yêu cầu khóa nội bộ riêng. Luồng dev dùng Resend khi có `RESEND_API_KEY` hoặc `DEV_MAILBOX_URL` để kiểm tra cục bộ.
- Hai luồng nhận webhook Resend đã ký tại `POST /api/v1/notifications/webhooks/resend` và dùng chung `RESEND_WEBHOOK_SECRET`. Giá trị mặc định của cấu hình dev chỉ dùng để kiểm tra chữ ký cục bộ. Thẻ gửi xác định luồng xử lý. Webhook khôi phục cũ thiếu thẻ có thể đối soát bằng mã chuyển phát của nhà cung cấp.

Resend được chọn theo [ADR-0018](../../docs/06-decisions/0018-resend-for-transactional-email.md).
Luồng Kafka chỉ mang tham chiếu Claim Check. Notification giữ nội dung nhạy cảm trong bộ nhớ cho lượt gửi hiện tại. Thử gửi lại không gia hạn mã.

## Cấu hình và dữ liệu

Chạy `npm run migrate --workspace=@platform/notification-service` trước khi khởi động, hoặc để runtime áp dụng migration khi khởi động. A-02 giữ các bảng và lịch sử migration Drizzle hiện có. A-05 dùng schema PostgreSQL `password_recovery` trong cùng database. Migration chuyển bảng A-05 nhận diện được từ `public` sang schema riêng cùng với dữ liệu, chỉ mục và khóa ngoại.

Dùng `IDENTITY_INTERNAL_URL` và `CLAIM_CHECK_SERVICE_KEY` cho A-02. Kết nối production yêu cầu HTTPS và bộ chứng thư client `NOTIFICATION_MTLS_CERT_FILE`, `NOTIFICATION_MTLS_KEY_FILE`, `NOTIFICATION_MTLS_CA_FILE` hoặc các biến `_PEM` tương ứng. Cấu hình CA cũ qua `IDENTITY_INTERNAL_CA_FILE` hoặc `IDENTITY_INTERNAL_CA_PEM` vẫn được hỗ trợ. Xem [hướng dẫn A-02](../../docs/05-specs/009-email-verification/quickstart.md) để cấu hình Kafka, database, Resend và đích cảnh báo.

Chạy `npm run test:notification:unit` cho kiểm thử đơn vị, `npm run test:notification` cho cả kiểm thử bằng Testcontainers và `npm run typecheck --workspace=@platform/notification-service` để kiểm tra kiểu.
