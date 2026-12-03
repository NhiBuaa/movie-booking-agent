# Migration Cinema Core

B-01/Core đối chiếu đích triển khai với [B-01 M1/M2](../05-specs/010-booking-order/data-model.md#migration-và-quay-lui) và SHA bàn giao của từng môi trường.

[Manifest](../../services/cinema-core/src/infrastructure/migration-manifest.ts) định nghĩa thứ tự, ID, SHA-256 của từng file SQL và fingerprint schema PostgreSQL 16. SQL 0001–0004 dùng cùng thư mục `src/db/migrations/` và được đóng gói vào `dist/db/migrations/`. Migration 0004 giữ nguyên ID và bytes khi đổi đường dẫn. [Engine](../../services/cinema-core/src/infrastructure/migrate.ts) giữ một kết nối và advisory lock suốt lần chạy. Mỗi migration ghi schema, dữ liệu và ledger `public.schema_migrations` trong cùng transaction. Nếu kết quả `COMMIT` chưa rõ, chạy lại cùng lệnh. Kết nối mới lấy khóa và kiểm ledger cùng schema đã lưu trước khi chạy SQL còn thiếu.

## Khởi động và phân quyền

- Compose chạy `cinema-core-migrate` một lần rồi mới khởi động `cinema-core`. Runtime dùng `CINEMA_CORE_DATABASE_URL` theo vai trò `cinema_core_app`. Job dùng `CINEMA_CORE_MIGRATION_DATABASE_URL` theo vai trò chủ sở hữu `cinema_core_owner`. Cả hai trỏ cùng DB Core. Recovery fence dùng kết nối riêng.

| Đối tượng | Vai trò migration | Vai trò runtime |
| --- | --- | --- |
| Database Core, schema `public`, đối tượng do Core sở hữu | Owner/DDL theo cấu hình triển khai | `CONNECT` và `USAGE` schema, không có quyền tạo đối tượng bền hoặc sử dụng quyền của owner trực tiếp hay qua role khác |
| Bảng nghiệp vụ trong manifest | Chạy migration, cấp quyền cần thiết | `SELECT`, `INSERT`, `UPDATE`, `DELETE` |
| `public.schema_migrations` | Quản lý lịch sử | `SELECT` |

Startup kiểm đúng vai trò DB (mặc định `cinema_core_app`), quyền sở hữu đối tượng trong các schema ứng dụng của Core DB, quyền từ membership và ACL hiệu lực, ledger/fingerprint và sync-state singleton trước khi lắng nghe HTTP. Nếu lỗi quyền ở DB legacy, DBA đối chiếu owner, quyền qua role trung gian, `PUBLIC` và ACL cấp cột. DBA chuyển ownership hoặc thu hồi quyền dư theo quy trình được duyệt. Job chỉ thêm các GRANT cần thiết sau khi qua kiểm tra quyền cấm.

- Với local ngoài Compose, đặt DSN migration rồi chạy `npm run db:migrate --workspace=@platform/cinema-core`. CLI cũ tiếp tục nhận `CINEMA_CORE_DATABASE_URL` khi thiếu biến migration. Nếu dùng vai trò runtime riêng đã có quyền `CONNECT`, đặt `CINEMA_CORE_RUNTIME_DB_ROLE` cho job migration và lúc khởi động.
- Job dev có thể đặt `NODE_ENV=development` và `SEED_D01_FIXTURES=true` để nạp dữ liệu Discovery sau migration. Image production chạy `node dist/db/migrate.js` và từ chối cấu hình seed.

## Nâng từ nền cũ

1. Dừng các process và job Core có runner cũ, tạm dừng writer và chụp backup/snapshot trước cutover. Xác nhận DB đích và quyền sở hữu các bảng. Với volume hiện có, DBA cấp vai trò đăng nhập `cinema_core_app` và quyền `CONNECT` vào đúng DB Core. Script khởi tạo PostgreSQL chỉ chạy trên volume mới.
2. Lấy digest từ artifact đã triển khai và bằng chứng cho lần áp trên đúng DB. Kiểm ledger cũ của 0001–0003 và đối chiếu dữ liệu Discovery với snapshot. Với 0004 ngoài ledger, đối chiếu bốn bảng thu hồi, epoch, sequence, watermark và trạng thái đồng bộ với backup hoặc nguồn lịch sử. Nếu chỉ có checksum của checkout hiện tại hoặc chưa giải thích được sai lệch, dừng để điều tra.
3. Chuẩn bị file evidence cho đúng database và liệt kê mọi migration legacy hiện diện. Trường `source` tham chiếu bản ghi triển khai và biên bản đối chiếu dữ liệu. Với 0004, chỉ thêm `appliedAt` theo ISO 8601 có múi giờ khi hồ sơ chứng minh được thời điểm áp dụng gốc. Ví dụ cho DB chỉ có 0004:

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

4. Cho CLI đọc JSON qua `CINEMA_CORE_LEGACY_MIGRATION_EVIDENCE_FILE`. Với Compose, chạy job riêng cùng file mount chỉ đọc và đặt seed thành `false` khi nâng dữ liệu có sẵn. Engine kiểm tên DB, danh sách, checksum, fingerprint và dữ liệu thu hồi. 0001–0003 giữ `applied_at` lịch sử. Với 0004 ngoài ledger, `applied_at` giữ thời điểm gốc đã có chứng cứ, hoặc NULL khi chưa biết. `adopted_at` ghi thời điểm tiếp nhận và `legacy_source` ghi nguồn. Migration do runner áp mới có `applied_at` và để trống metadata tiếp nhận. Nếu DB đã dùng ledger từ #39 và 0004 từng được tiếp nhận, cung cấp lại chứng cứ cho 0004. Runner kiểm lại revocation data, giữ thời điểm tiếp nhận cũ trong `adopted_at` và chỉ ghi thời điểm áp dụng gốc nếu đã có căn cứ. Ledger cạnh tranh `core_schema_migrations` hoặc DDL Booking ngoài manifest chặn cả job và startup. Giữ nguyên DB và chuyển owner xử lý.
5. Đối chiếu ledger và dữ liệu với backup, sau đó kiểm startup qua `/readyz`. Nếu báo schema dở dang, thiếu bằng chứng hoặc checksum lệch, giữ DB để điều tra. Việc xóa ledger hay chạy lại SQL lịch sử có thể làm mất bằng chứng.

### Bằng chứng dữ liệu thu hồi 0004

Áp dụng [A-05, mô hình dữ liệu Core](../05-specs/008-password-recovery/data-model.md), mục 4.1–4.4. Engine kiểm ACK nằm trong checkpoint, chuỗi áp dụng đến checkpoint không thiếu ngoài phần tiền tố cho phép và đối chiếu subject, sequence, epoch cùng SID giữa lịch sử còn giữ và projection. Sự kiện đến lệch thứ tự vẫn có thể được project trước khi checkpoint tiến. Engine xác minh epoch theo từng subject. Khi lịch sử có khoảng thiếu do dọn prefix hoặc có trusted reseed, cần ít nhất một event epoch của chính subject sau khoảng thiếu cuối cùng và sau mốc reseed. Identity tăng epoch theo thứ tự nguồn, nên event này đặt giới hạn cho phần lịch sử cũ. Projection phải khớp epoch cao nhất có event, kể cả event đã áp trên checkpoint. Nếu chỉ còn projection hoặc event trước mốc chứng cứ, dừng adoption để Identity/Core đối chiếu. Hồ sơ reseed hiện tại xác nhận checkpoint và nguồn, chưa cung cấp epoch đã kiểm chứng của từng subject. Engine không đánh giá lại heartbeat hay nâng trạng thái đồng bộ trong migration.

- Lịch sử sequence có thể thiếu dòng ở dưới `last_applied_source_seq - 10000`. Đối chiếu các epoch/SID không còn căn cứ cục bộ với snapshot hoặc biên bản Identity/Core ở bước 2.
- Nếu dòng apply SID còn tồn tại nhưng dấu chặn SID đã dọn, thêm mục vào `revocationHistory.prunedSids`. Mỗi mục có `throughSeq` là chuỗi số thứ tự sự kiện cuối của SID đã dọn, `userId`, `sessionId`, `revokedAt`, `retainUntil` là thời gian ISO có múi giờ, và `source` trỏ tới hồ sơ nguồn và dọn. Engine kiểm lại subject/SID/sequence, hạn giữ tối thiểu 24 giờ, hạn đã qua theo đồng hồ DB và sequence đã nằm trong checkpoint.
- Khi đã hoàn thành trusted reseed theo thẩm quyền Identity/Core, `revocationHistory.trustedReseed` nhận `throughSeq` là chuỗi số thứ tự snapshot cùng `source` trỏ đến biên bản xác minh projection và checkpoint cho đúng DB. Engine kiểm tiếp lịch sử còn lại. Trạng thái `410` hay checkpoint hiện tại tự nó chưa đủ căn cứ. File evidence là đầu vào do vận hành kiểm chứng, không xác thực thay hồ sơ Identity/Core.
- Giữ file evidence và hồ sơ nguồn trong kho vận hành được cấp quyền. Ledger giữ tham chiếu nguồn. Khi thiếu bằng chứng hoặc có sai lệch, dừng để Identity/Core xử lý phục hồi, sau đó mới thử adoption lại.

## Quay lui ứng dụng

Dừng job migration trong lúc quay lui và giữ schema cùng ledger đã nâng. Bản Discovery cũ đọc theo cột `id` vẫn nhận đủ 0001–0003. Nếu buộc quay về phiên bản có runner nhúng, chỉ dùng DB đã đủ bốn migration, giữ quyền legacy trong cửa sổ quay lui cô lập và chặn job migration chạy song song. Bật lại quy trình một job khi triển khai phiên bản mới. Khi có DDL nghiệp vụ mới, nghiệm thu khả năng quay lui riêng trước cutover.

## Bàn giao chuỗi migration

Core/B-01 sở hữu manifest và chốt ID tiếp theo sau khi đối chiếu `main` và các nhánh đang làm. B-01 T011 ghép DDL nghiệp vụ. Combo và Voucher giao phần schema theo owner và tái sử dụng suite nâng cấp. Khi thêm migration, ghim byte SQL và fingerprint PostgreSQL, cập nhật các fingerprint bị tác động, quyền runtime của đối tượng mới và kiểm cả DB sạch lẫn upgrade từ chuỗi trước.

`0005_booking_order_schema.sql` chỉ thêm đối tượng Booking. Các fingerprint của 0001–0004 tiếp tục áp dụng ở cả trước và sau upgrade. Manifest ghim cả bảng, ràng buộc, index, trigger và định nghĩa hàm trigger của 0005. Nếu migration sau đổi bảng đã phát hành, kiểm fingerprint theo version ledger tương ứng ở mỗi mốc của upgrade.

DB thử nghiệm từng chạy runner của nhánh PR #38 có thể chứa `public.core_schema_migrations` hoặc đối tượng Booking ngoài ledger chung. Engine và startup dừng khi phát hiện. Chủ DB Core kiểm kê DB, đối chiếu lịch sử và quyết định cách xử lý theo dữ liệu cần giữ. MIG-14 dùng DB cô lập và kiểm đường nâng cấp từ foundation #40 đã được chấp nhận.

Bộ [kiểm thử migration](../../services/cinema-core/tests/integration/booking-migrations.test.ts) dùng PostgreSQL cô lập. Đặt `CINEMA_CORE_MIGRATION_TEST_IMAGE` để kiểm production CLI/startup. Ca rollback độc lập nhận `CINEMA_CORE_MIGRATION_ROLLBACK_IMAGE`, dựng target `prd` từ base `c45b6b588f6e1615383afa5d72cb3408b92df2ad` với nhãn `org.opencontainers.image.revision` bằng SHA đó. CI ghi image ID và dùng chính ID để chạy binary cũ, kiểm tuyến đọc rạp, đối chiếu schema, ledger và dữ liệu trước/sau. Ca nâng cấp MIG-14 nhận image `prd` của nền Core #40 tại `d21f50dd62d405e0150eaa45e005311e46df2eb0` qua `CINEMA_CORE_MIGRATION_FOUNDATION_IMAGE`. CI dựng image từ commit nền đã ghim và xác minh chỉ áp dụng 0005 trên DB do image đó tạo. Chạy bằng `npm run test:migrations --workspace=@platform/cinema-core`.
