# Migration Cinema Core

[Manifest](../../services/cinema-core/src/infrastructure/migration-manifest.ts) định nghĩa thứ tự, ID, SHA-256 của từng file SQL và fingerprint schema PostgreSQL 16. [Engine](../../services/cinema-core/src/infrastructure/migrate.ts) giữ một kết nối và advisory lock suốt lần chạy. Mỗi migration ghi schema, dữ liệu và ledger `public.schema_migrations` trong cùng transaction. Nếu kết quả `COMMIT` chưa rõ, chạy lại cùng lệnh. Kết nối mới lấy khóa và kiểm ledger cùng schema đã lưu trước khi chạy SQL còn thiếu.

## Khởi động và phân quyền

- Compose chạy `cinema-core-migrate` một lần rồi mới khởi động `cinema-core`. Runtime dùng `CINEMA_CORE_DATABASE_URL` theo vai trò `cinema_core_app`. Job dùng `CINEMA_CORE_MIGRATION_DATABASE_URL` theo vai trò chủ sở hữu `cinema_core_owner`. Cả hai trỏ cùng DB Core. Recovery fence dùng kết nối riêng.
- Runtime có quyền đọc ledger và DML trên các bảng trong manifest. Startup xác minh ledger, fingerprint schema và bản ghi trạng thái đồng bộ Identity trước khi lắng nghe HTTP.
- Với local ngoài Compose, đặt DSN migration rồi chạy `npm run db:migrate --workspace=@platform/cinema-core`. CLI cũ tiếp tục nhận `CINEMA_CORE_DATABASE_URL` khi thiếu biến migration. Nếu dùng vai trò runtime riêng đã có quyền `CONNECT`, đặt `CINEMA_CORE_RUNTIME_DB_ROLE` cho job migration và lúc khởi động.
- Job dev có thể đặt `NODE_ENV=development` và `SEED_D01_FIXTURES=true` để nạp dữ liệu Discovery sau migration. Image production chạy `node dist/db/migrate.js` và từ chối cấu hình seed.

## Nâng từ nền cũ

1. Dừng các process và job Core có runner cũ, tạm dừng writer và chụp backup/snapshot trước cutover. Xác nhận DB đích và quyền sở hữu các bảng. Với volume hiện có, DBA cấp vai trò đăng nhập `cinema_core_app` và quyền `CONNECT` vào đúng DB Core. Script khởi tạo PostgreSQL chỉ chạy trên volume mới.
2. Lấy digest từ artifact đã triển khai và bằng chứng cho lần áp trên đúng DB. Kiểm ledger cũ của 0001–0003 và đối chiếu dữ liệu Discovery với snapshot. Với 0004 ngoài ledger, đối chiếu bốn bảng thu hồi, epoch, sequence, watermark và trạng thái đồng bộ với backup hoặc nguồn lịch sử. Nếu chỉ có checksum của checkout hiện tại hoặc chưa giải thích được sai lệch, dừng để điều tra.
3. Chuẩn bị file evidence cho đúng database và liệt kê mọi migration legacy hiện diện. Trường `source` tham chiếu bản ghi triển khai và biên bản đối chiếu dữ liệu. Ví dụ cho DB chỉ có 0004:

   ```json
   {
     "database": "cinema_core",
     "migrations": [
       {
         "id": "0004_identity_revocations.sql",
         "checksum": "deaf595b36e2a98098cb11192c1ce50e18795c8066a6a49377d436a62058cab6",
         "source": "deployment-record-id / database-reconciliation-record-id"
       }
     ]
   }
   ```

4. Cho CLI đọc JSON qua `CINEMA_CORE_LEGACY_MIGRATION_EVIDENCE_FILE`. Với Compose, chạy job riêng cùng file mount chỉ đọc và đặt seed thành `false` khi nâng dữ liệu có sẵn. Engine kiểm tên DB, danh sách, checksum, fingerprint và dữ liệu thu hồi. 0001–0003 giữ `applied_at` lịch sử. Với 0004 ngoài ledger, `applied_at` ghi thời điểm adoption và `legacy_source` lưu tham chiếu lịch sử.
5. Đối chiếu ledger và dữ liệu với backup, sau đó kiểm startup qua `/readyz`. Nếu báo schema dở dang, thiếu bằng chứng hoặc checksum lệch, giữ DB để điều tra. Việc xóa ledger hay chạy lại SQL lịch sử có thể làm mất bằng chứng.

## Quay lui ứng dụng

Dừng job migration trong lúc quay lui và giữ schema cùng ledger đã nâng. Bản Discovery cũ đọc theo cột `id` vẫn nhận đủ 0001–0003. Nếu buộc quay về phiên bản có runner nhúng, chỉ dùng DB đã đủ bốn migration, giữ quyền legacy trong cửa sổ quay lui cô lập và chặn job migration chạy song song. Bật lại quy trình một job khi triển khai phiên bản mới. Khi có DDL nghiệp vụ mới, nghiệm thu khả năng quay lui riêng trước cutover.

## Bàn giao chuỗi migration

Core/B-01 sở hữu manifest và chốt ID tiếp theo sau khi đối chiếu `main` và các nhánh đang làm. B-01 T011 ghép DDL nghiệp vụ. Combo và Voucher giao phần schema theo owner và tái sử dụng suite nâng cấp. Khi thêm migration, ghim byte SQL và fingerprint PostgreSQL, cập nhật các fingerprint bị tác động, quyền runtime của đối tượng mới và kiểm cả DB sạch lẫn upgrade từ chuỗi trước.

Bộ [kiểm thử migration](../../services/cinema-core/tests/integration/booking-migrations.test.ts) dùng PostgreSQL cô lập. Đặt `CINEMA_CORE_MIGRATION_TEST_IMAGE` để chạy ca production CLI/startup và `CINEMA_CORE_MIGRATION_ROLLBACK_IMAGE` để kiểm startup bản cũ trên cùng DB. Chạy bằng `npm run test:migrations --workspace=@platform/cinema-core`.
