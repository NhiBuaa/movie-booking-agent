# Notification Service (`services/notification-service`)

Trên nhánh `chore/sakuga-motion-alignment`, service đã có khung TypeScript (`@platform/notification-service`), schema Drizzle + PostgreSQL migration, [`src/runtime.ts`](src/runtime.ts) (HTTP `/health`, `/api/v1/notifications/webhooks/resend` + vòng lặp `ClaimCheckEmailWorker` / `StaleLeaseReaperWorker`) chạy trong [`docker-compose.dev.yml`](../../docker-compose.dev.yml) cùng hộp thư giả lập `dev-mailbox` (cổng `8025`) và đã smoke test gửi email OTP live qua API Resend trong môi trường `dev` (`RESEND_API_KEY`) với mẫu HTML/text Ferrari Dark Cinema tại [`src/infrastructure/otp-email-template.ts`](src/infrastructure/otp-email-template.ts); còn mở luồng Kafka/Debezium `prd`, cấu hình domain/webhook Svix công khai ở `prd` và các mẫu email ngoài `A-05` (như `A-02`).
[Thiết kế microservices](../../docs/05-specs/004-service-decomposition/spec.md) sở hữu ranh giới;
[quyết định](../../docs/05-specs/004-service-decomposition/decisions.md) giữ lý do và nguồn duyệt.

## Trách nhiệm, dữ liệu và mã nguồn hiện có

- Sở hữu database PostgreSQL logic riêng ([`src/infrastructure/db/schema.ts`](src/infrastructure/db/schema.ts), [`0003_recovery_email_delivery.sql`](src/infrastructure/db/migrations/0003_recovery_email_delivery.sql)) gồm `email_dispatch_intents` (kiểm MAC `payload_mac_version`/`payload_mac_key_id`/`payload_mac`, không lưu `payload_sha256` hay OTP thô), `email_delivery_attempts` và `email_webhook_events`; không chia sẻ ORM hoặc đọc SQL của service khác.
- Triển khai worker Claim Check + lease reaper ([`src/application/claim-check-email.worker.ts`](src/application/claim-check-email.worker.ts), [`src/application/stale-lease-reaper.worker.ts`](src/application/stale-lease-reaper.worker.ts)), cấu hình [`src/config/env.ts`](src/config/env.ts), mẫu email HTML/text OTP Ferrari Dark Cinema ([`src/infrastructure/otp-email-template.ts`](src/infrastructure/otp-email-template.ts) + [`tests/otp-email-template.test.ts`](tests/otp-email-template.test.ts)), adapter gửi mail [`src/infrastructure/resend-mailer.ts`](src/infrastructure/resend-mailer.ts) + đối soát Svix webhook `email.failed` ([`src/presentation/http/resend-webhook.controller.ts`](src/presentation/http/resend-webhook.controller.ts), [`src/application/webhook-reconciliation.usecase.ts`](src/application/webhook-reconciliation.usecase.ts)).
- Không phát hành/xác minh OTP, mã khôi phục hoặc mã nghiệp vụ.

## Công nghệ và kiểm thử

- Đã cài Drizzle ORM (`0.45.4`), `pg`, `zod`, mẫu HTML/text OTP Ferrari Dark Cinema ([`src/infrastructure/otp-email-template.ts`](src/infrastructure/otp-email-template.ts)) và adapter HTTP `Resend` theo [ADR-0018](../../docs/06-decisions/0018-resend-for-transactional-email.md); đã smoke test gửi live qua `RESEND_API_KEY` ở `dev`, còn mở cấu hình domain/webhook Svix công khai ở `prd`, hạn mức quota `prd`, luồng Kafka/Debezium `prd` và các mẫu thông báo ngoài `A-05` (như `A-02`).
- Chạy kiểm thử tích hợp Testcontainers & unit (`npm run test:notification`, `npm run typecheck --workspace=@platform/notification-service`).

## Ranh giới tích hợp

Nhận sự kiện đã commit để chuyển phát; lỗi gửi không đảo ngược giao dịch/vé hợp lệ. Email có mã
bảo mật dùng Claim Check: luồng riêng chỉ mang tham chiếu, Notification lấy nội dung qua HTTPS
xác thực tới owner tin cậy. Owner giữ payload mã hóa có thời hạn, dữ liệu xác minh và ý định gửi
nguyên tử. Không lưu plaintext nhạy cảm trong database, queue, log, trace hoặc DLQ.
Luồng Kafka không chứa OTP, email người nhận, reset URL hoặc token; tham chiếu không là credential.
Retry không gia hạn/phát hành mã mới; có thể gửi trùng khi provider nhận nhưng mất phản hồi.
