# Notification Service (`services/notification-service`)

Dịch vụ triển khai chuyển phát email xác minh cho [A-02 Giai đoạn 1](../../docs/05-specs/009-email-verification/spec.md). Hộp thông báo trong app và các loại email khác thuộc phạm vi thiết kế đích.
[Thiết kế microservices](../../docs/05-specs/004-service-decomposition/spec.md) sở hữu ranh giới;
[quyết định](../../docs/05-specs/004-service-decomposition/decisions.md) giữ lý do và nguồn duyệt.

## Trách nhiệm và dữ liệu

- Sở hữu mẫu/hộp thông báo trong app, yêu cầu chuyển phát, lịch sử/trạng thái gửi và retry có kiểm soát.
- Phối hợp nhà cung cấp email; không phát hành/xác minh OTP, mã khôi phục hoặc mã nghiệp vụ.
- Sở hữu database PostgreSQL logic riêng theo thiết kế; không chia sẻ ORM hoặc đọc SQL của service khác.

## Công nghệ đã chọn

Resend cho email giao dịch theo [ADR-0018](../../docs/06-decisions/0018-resend-for-transactional-email.md).
Notification sở hữu tích hợp provider, không chuyển trách nhiệm phát hành/xác minh mã khỏi Identity/Core.
A-02 dùng Node.js/TypeScript, Drizzle với PostgreSQL riêng, KafkaJS và Resend SDK. Caddy chuyển tiếp webhook ký tại `POST /api/v1/notifications/webhooks/resend`. Các bài kiểm thử dùng đích HTTP cục bộ. Xem [quickstart](../../docs/05-specs/009-email-verification/quickstart.md) để cấu hình TLS-B, database, tài khoản Resend và đích cảnh báo trong môi trường nghiệm thu.

## Ranh giới tích hợp

Nhận sự kiện đã commit để chuyển phát; lỗi gửi không đảo ngược giao dịch/vé hợp lệ. Email có mã
bảo mật dùng Claim Check: luồng riêng chỉ mang tham chiếu, Notification lấy nội dung qua HTTPS
xác thực tới owner tin cậy. Owner giữ payload mã hóa có thời hạn, dữ liệu xác minh và ý định gửi
nguyên tử. Không lưu plaintext nhạy cảm trong database, queue, log, trace hoặc DLQ.
Luồng Kafka không chứa OTP, email người nhận, reset URL hoặc token; tham chiếu không là credential.
Mỗi lần thử lại kiểm hiệu lực OTP tại Identity, dùng lại khóa idempotency của ý định chuyển phát và giữ nguyên nội dung gửi với khóa đó. Notification chỉ commit offset sau khi ghi bền ý định hoặc lưu metadata của message lỗi.
