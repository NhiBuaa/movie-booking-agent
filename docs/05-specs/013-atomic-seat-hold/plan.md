# Implementation Plan — B-02 Giữ ghế nguyên tử

- **Nhánh** `docs/atomic-seat-hold` · **Ngày** 2026-12-02
- **Đầu vào** [Spec B-02 v0.1.1](https://github.com/NhiBuaa/movie-booking-agent/blob/65a0cd7500754040bb18b373ccca6a0232042a55/docs/05-specs/013-atomic-seat-hold/spec.md) tại `65a0cd7500754040bb18b373ccca6a0232042a55`.
- **Các mốc đọc mã ban đầu** Nền worktree `171ee8c516bd31ec621fe2a70575630577d3ccce`. Main đối chiếu cho migration là [`c45b6b588f6e1615383afa5d72cb3408b92df2ad`](https://github.com/NhiBuaa/movie-booking-agent/commit/c45b6b588f6e1615383afa5d72cb3408b92df2ad) sau [D-01 #28](https://github.com/NhiBuaa/movie-booking-agent/pull/28).
- **Baseline bàn giao** [baseline bàn giao #41](https://github.com/NhiBuaa/movie-booking-agent/commit/d1a11d5fd5da344bdde7b697ef5fd605ce226e03) tại `d1a11d5fd5da344bdde7b697ef5fd605ce226e03`. [D06](research.md#d06--hợp-nhất-migration-core) ghi nguồn ghép migration và [D04](research.md#d04--hiệu-lực-của-live-authorization) ghi quyết định hiệu lực live authorization cho thử nghiệm. T001 xác nhận lại baseline khi có quyền thực thi.
- **Đầu ra** [Nghiên cứu](research.md), [mô hình và migration](data-model.md), [biên hợp đồng](contracts/booking-seat-hold.md), [kiểm chứng và truy vết](quickstart.md).

## Summary

B-02 là bước quyết định giữ ghế bên trong CREATE của B-01. Cinema Core dùng một giao dịch PostgreSQL để ghi toàn bộ tập ghế, hold, đơn chờ và kết quả bền vững, cùng các tác dụng của B-01 áp dụng cho xác nhận đó. BFF chuyển lệnh đã xác nhận và phục hồi theo mã lệnh gốc. Buaa chỉ đọc theo quyền và đề xuất. PostgreSQL quyết định quyền ghế, giờ tạo và hạn. Việc dọn hoặc mất thông báo không kéo dài hay tái tạo quyền.

## Technical Context

| Hạng mục | Thiết kế |
| --- | --- |
| Runtime và phụ thuộc | Node 24, TypeScript, Core NestJS/Fastify đích, Drizzle/pg, PostgreSQL 16 và Redis theo ADR. Web BFF Next.js. Mobile/Gateway và Buaa dùng cùng ngữ nghĩa khi có nền tương ứng. |
| Lưu trữ và hợp đồng | Một PostgreSQL logic của Core. Một hợp đồng Zod 4 do B-01/Core sở hữu trong `packages/contracts`. Chỉ khi Agent cần dữ liệu có cấu trúc mới sinh JSON Schema/Pydantic cho phần đọc tối thiểu. |
| Kiểm thử | Vitest/Testcontainers real PostgreSQL, Web hồi quy/E2E và kiểm hợp đồng, harness phạm vi B-05/B-06, kiểm theo từng cặp kênh, k6 và lỗi tiến trình xác định được mốc. |
| Hiệu năng và quy mô | Kế thừa ngưỡng B-01/NFR-COR-01: p95 đọc ≤1s, tạo giữ kèm lập đơn ≤2s, lỗi hệ thống <1%. 20 phiên hỗn hợp, ba đợt. NFR-DUR-01 ≤5 phút từng bài. NFR-SEC-01 SES-03 ≤5 giây khi khỏe. |
| Ràng buộc giao dịch | Tập 1–6 vị trí vật lý, Sweetbox đủ cặp, một hold hiệu lực toàn tài khoản, trước T−5 để tạo mới. Hạn tuyệt đối +300s. Ngân sách transaction tối đa 500 ms theo B-01 D04 riêng với lease chống lặp và timeout HTTP. |

## Constitution Check

| Nguyên tắc | Trước Phase 0 | Sau Phase 1 |
| --- | --- | --- |
| I · Cinema Core có thẩm quyền | Spec yêu cầu quyết định và giờ Core. | Cùng transaction/constraints trên đường Redis và fallback. Snapshot, cache và Agent chỉ tiêu thụ kết quả Core. |
| II · An toàn đặt qua chat | Xác nhận đúng nội dung/phiên bản và danh tính khách theo BR-17. | [Biên Buaa](contracts/booking-seat-hold.md#quyền-và-ranh-giới-kênh) loại credential rộng khỏi cả tiến trình Agent, model và checkpoint. V-11 kiểm đường ghi và nguồn kết quả, giữ bằng chứng ký/mật mã cho trạng thái mua/phát vé ở downstream. |
| III · Hợp đồng và dữ liệu | Tái dùng biên B-01 và quyền sở hữu từng service. | Một schema hợp đồng và một mô hình lưu riêng Core. Không SQL, FK hay thông tin xác thực chéo service. Kiểm tương thích qua schema và vector thực, không chỉ kiểu TS. |
| IV · Bản sắc và trợ năng | Thiết kế giao dịch lõi, trình bày thuộc kênh và thiết kế B-01. | Web/Mobile dùng token và chuẩn [DESIGN](../../../DESIGN.md), [trợ năng khi báo trạng thái](../../04-standards/ui-quality.md) và [quy tắc chuyển động](../../04-standards/motion-design.md). Countdown và trạng thái lỗi/chờ/hết hạn có tên đọc được, không chỉ màu. Native UX và thiết kế UI vẫn ở phạm vi kênh. |
| V · Kiểm chứng | Tài liệu phải truy vết hành vi và kiểm liên kết. | [Quickstart](quickstart.md) chỉ định một suite thật và tiêu chí đo. Bằng chứng tài liệu tách runtime, cắt đổi và thực thi migration. |

Không cần ngoại lệ Constitution v2.0.1. Trạng thái production phụ thuộc các chốt tích hợp ở dưới.

## Đối chiếu B-01 và hiện trạng

- [Spec B-01 đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/43926e900198b4c69e11cceabd624ffd2c72541f/docs/05-specs/010-booking-order/spec.md) tại `43926e900198b4c69e11cceabd624ffd2c72541f`.
- [Plan B-01 đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/plan.md) và [hợp đồng](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/contracts/booking.md) tại `c1cb2166db1c13db814cc37c6c25f995adc4d766`.
- [PR B-01 #31](https://github.com/NhiBuaa/movie-booking-agent/pull/31) đã merge tài liệu vào main tại [`ab3dfb0a3af12ea736d3233a07d92a76f73b45b6`](https://github.com/NhiBuaa/movie-booking-agent/commit/ab3dfb0a3af12ea736d3233a07d92a76f73b45b6). HEAD review `13ba701d19ee852c373fd23030a9892f55b3094a` chỉ thêm `tasks.md` so với Plan đã duyệt. Thư mục B-01 trên main khớp HEAD đó. Diff từ nền worktree tới merge SHA không sửa mã Core, Identity hay contract runtime. Đây là bằng chứng merge tài liệu.
- **Đồng bộ với Tasks.** Owner B-01/Core giữ [T006/T012/T016](https://github.com/NhiBuaa/movie-booking-agent/blob/13ba701d19ee852c373fd23030a9892f55b3094a/docs/05-specs/010-booking-order/tasks.md#L23-L33) và [T026](https://github.com/NhiBuaa/movie-booking-agent/blob/13ba701d19ee852c373fd23030a9892f55b3094a/docs/05-specs/010-booking-order/tasks.md#L52). Đối chiếu hai live checks và kiểm hạn dưới khóa với suite quyền B-01. Đưa [giao thức Redis D03](research.md#d03--điều-phối-redis) và ca V-05 vào cùng đường CREATE, `seat-allocation.ts` và `hold-expiry.ts` thuộc T026. D03 cụ thể hóa NX/fallback của T026. Hợp đồng, transaction, DDL và suite vẫn có một owner. Nếu cần đổi thiết kế B-01 đã duyệt, chuyển đề xuất cho owner B-01 theo workflow của họ.
- **Mốc lịch sử sau D-01 (`c45b6b5`).** Main lúc đó có nền auth/revocation của Core và [SQL 0004 trên baseline D-01](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/services/cinema-core/src/infrastructure/migrations/0004_identity_revocations.sql). Sau D-01, [runner discovery](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/services/cinema-core/src/db/migrate.ts#L9-L54) chạy 0001–0003 và ghi `schema_migrations(id, applied_at)`. [Core startup](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/services/cinema-core/src/main.ts#L945-L970), [Compose dev](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/docker-compose.dev.yml#L626-L645) và [Compose prod](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/docker-compose.prod.yml#L643-L663) đi qua runner D-01. [Runner infrastructure cũ](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/services/cinema-core/src/infrastructure/migrate.ts#L6-L32) đọc 0004 từ thư mục riêng. [Dockerfile production](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/services/cinema-core/Dockerfile#L35-L41) chỉ đóng gói SQL từ `src/db/migrations/` vào `dist/db/migrations/`. [AuthContext](../../../apps/customer-web/src/server/auth-context.ts) kiểm email và [hold adapter](../../../apps/customer-web/src/server/hold-adapter.ts) dùng Map trong tiến trình. Ở mốc này Core đã có guard/harness và Agent có schema A-05. Mobile còn cần nền native/Gateway.
- B-01 sở hữu contract công khai, bộ điều phối CREATE, quote, đơn/revision, voucher, audit/outbox và nhóm tích hợp có quyền ghi file chung. B-02 cung cấp logic Core theo transaction đang mở: kiểm tập ghế, sắp xếp và chiếm ghế, hạn, kiểm lại quyền và cleanup theo quyền ghế. Một đầu mối B-01/Core hợp nhất DDL, adapter và suite. Khi cùng triển khai, đầu mối đối chiếu baseline, phân trách nhiệm trên cùng diff và chạy kết quả đồng bộ, thay vì tạo hai đường ghi hoặc chạy hai suite độc lập.

## Chặng triển khai và điều kiện kiểm

| Chặng | Kết quả dự kiến và điều kiện chuyển |
| --- | --- |
| C1 · Nền Core và nguồn | B-01/Core tích hợp [phương án A đã xác nhận](research.md#d06--hợp-nhất-migration-core) theo [M1/M2](data-model.md#migration-và-quay-lui). Job one-shot dùng `services/cinema-core/src/db/migrate.ts` với quyền DDL. Compose dev/prod đợi job thành công. Startup xác minh cùng manifest, ledger, fingerprint và quyền hiệu lực bằng role runtime trước HTTP. V-12 kiểm bốn trạng thái nền, provenance và timestamp 0004, bảo toàn Discovery/thu hồi, SQL trong image production và rollback bằng image đã ghim. M-03/M-04 cung cấp nguồn suất/version và xác nhận khóa chung. |
| C2 · Ghi và phục hồi ở Core | Tích hợp helper B-02 vào CREATE B-01, dùng chung các bề mặt tra cứu. Chứng minh cùng suite trên PostgreSQL thật gồm rollback, Redis suy giảm, tranh chấp, mất phản hồi và restart. Kiểm hai live authorization bắt buộc, fail-closed projection và hạn bằng chứng sau chờ khóa trên handler thật và nhiều điểm Core. Đo Redis D03 khi song song với fallback và khi quay lại. |
| C3 · BFF và kênh | Cắt đổi tuyến mới qua Core sau khi quyền và toàn vẹn được chứng minh. Fixture thử giữ tách biệt. Xác nhận kết quả và đồng hồ theo hợp đồng. Sau khi Mobile/Gateway và executor Buaa có nền, kiểm Web↔Mobile, Web↔Buaa, Mobile↔Buaa riêng. |
| C4 · Handoff | Kiểm biên B-08, B-05/B-06 bằng trạng thái có thẩm quyền và mô phỏng hợp đồng có kiểm soát. Chủ sở hữu downstream tiếp nhận biên xử lý mua/hủy; thử trạng thái không xác nhận các use case đó đã vận hành. |

**Điều kiện còn mở khi tích hợp.** B-01/Core, D-01 và Identity/A-05 đối chiếu [quyết định D06](research.md#d06--hợp-nhất-migration-core) với SHA triển khai, kiểm đường đóng gói và chứng cứ của từng DB trước khi tiếp nhận theo V-12. Identity/Core dùng quyết định [D04](research.md#d04--hiệu-lực-của-live-authorization) đã xác nhận cho thử nghiệm. Kiểm đủ V-02/V-09 trên topology đích và hòa giải HS256 với hướng bất đối xứng/JWKS của ADR-0008 trước khi mở tuyến thật. M-03/M-04 cung cấp dữ liệu có version và khóa cùng suất. Tham số lease/timeout, probe và bảo vệ tải Redis cần chốt từ V-05/V-10 theo ngân sách B-01. Quyền và nền từng kênh cùng downstream cần xác nhận trước khi đưa ra tuyến thật. Không có quyết định nghiệp vụ mới trong delta này.

## Project Structure

```text
docs/05-specs/013-atomic-seat-hold/
├── plan.md
├── research.md
├── data-model.md
├── contracts/booking-seat-hold.md
└── quickstart.md
```

`services/cinema-core/src/auth/` và `src/infrastructure/` là nền hiện có. Vị trí dự kiến dùng chung để phối hợp với B-01 là `services/cinema-core/src/booking/order-service.ts`, `seat-allocation.ts`, `hold-expiry.ts`, `services/cinema-core/src/infrastructure/booking.schema.ts` và `services/cinema-core/tests/integration/booking-ticket-transaction.test.ts`. Web dùng BFF booking được quy hoạch trong Plan B-01. `packages/contracts/src/booking/` là vị trí dự kiến cho hợp đồng công khai B-01/Core.
