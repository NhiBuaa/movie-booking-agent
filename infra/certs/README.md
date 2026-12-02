# Internal mTLS Certificates Directory (`infra/certs`)

Thư mục này là điểm mount chỉ-đọc (`/run/secrets/identity-mtls:ro`) cho cấu hình đánh giá `docker-compose.prod.yml` khi bật `IDENTITY_REQUIRE_MTLS=true`.

- **Không commit khóa bí mật hoặc chứng chỉ thật vào Git** (`.gitignore` bỏ qua `*.crt`, `*.key`, `*.pem`, `*.srl`).
- **Đánh giá cục bộ giống production (`local prod-like evaluation`):**
  ```powershell
  node scripts/tls/generate-local-mtls-certs.mjs infra/certs/prod
  ```
  Tạo bộ chứng chỉ CA + leaf mTLS ECDSA P-256 ngắn hạn cục bộ (`ca.crt`, `identity-service.{crt,key}`, `web-bff.{crt,key}`, `notification-service.{crt,key}`, `cinema-core.{crt,key}`).
- **Triển khai production thật:** Cấp phát từ PKI / Secret Manager bên ngoài và đặt đường dẫn riêng tới chứng thư và khóa của từng dịch vụ theo [mẫu production](../../.env.prod.example). Nếu thiếu chứng chỉ khi `IDENTITY_REQUIRE_MTLS=true`, `identity-service` và `customer-web` sẽ fail-closed lúc khởi động/gọi nội bộ.
