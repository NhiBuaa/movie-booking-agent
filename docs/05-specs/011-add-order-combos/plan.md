# Implementation Plan — B-03 Thêm combo vào đơn

- **Phiên bản Plan** v0.1.1 · **Ngày** 2026-12-02 · **Trạng thái** Dự thảo để review
- **Nhánh** `feat/add-order-combos` · **Spec** [B-03 v0.1.1](spec.md) · **SHA Spec được chủ sản phẩm duyệt** `a64214ef7a37aa327d5f13854de0e1e72db473cb`
- **Đầu vào bổ sung đã duyệt** Phương án B cho đơn chờ mua có thành phần hoặc ca nhận thay đổi, ghi trong phần quyết định của [PR #29](https://github.com/NhiBuaa/movie-booking-agent/pull/29).
- **Phạm vi** Gate Plan. Hành vi được mô tả dưới đây là thiết kế triển khai và tiêu chí kiểm chứng.

## Summary

Đưa EP-COMBO vào báo giá B-01. Khách chọn hoặc bỏ qua, Core kiểm còn hoạt động toàn chuỗi, đang bán đúng rạp, có ca nhận phù hợp và tính tiền trong báo giá toàn đơn. B-01 vẫn sở hữu xác nhận, đơn và giữ ghế. B-05 dùng cùng ranh giới Core khi bắt đầu mua. Theo phương án B đã duyệt, nếu thành phần hoặc ca nhận đổi trên đơn chờ, Core chặn bắt đầu mua bản cũ dù giá không đổi. Khách xem nội dung mới, tự chọn và xác nhận lại cùng đơn và hạn giữ gốc.

### Mốc đối chiếu và quyền sở hữu

| Nguồn | Cách dùng trong Plan |
| --- | --- |
| [B-01 tại SHA đối chiếu](https://github.com/NhiBuaa/movie-booking-agent/blob/43926e900198b4c69e11cceabd624ffd2c72541f/docs/05-specs/010-booking-order/spec.md) · [PR #31](https://github.com/NhiBuaa/movie-booking-agent/pull/31) | Spec tại `43926e900198b4c69e11cceabd624ffd2c72541f` đã được chủ sản phẩm duyệt ở chat B-01. Dùng FR-03/06/07/09/11/13–16, AC-17/18/30–36 và B01-R6 được xác nhận trực tiếp. Tái sử dụng [hợp đồng](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/contracts/booking.md) và [thứ tự giao dịch](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/data-model.md) của Plan B-01 hiện hành tại `c1cb2166db1c13db814cc37c6c25f995adc4d766`, còn Draft chờ review. Mốc Plan đầu `70694fe561c308d213c7f244568d9362a647ebbf` được dùng ở vòng review trước. Mốc mới bổ sung khóa/tiêu thụ báo giá, `confirmationId` và ngân sách giữ khóa. Thêm phương án B vào điểm kiểm trước mua để B-01/B-05 cùng dùng. |
| [B-04 tại SHA đối chiếu](https://github.com/NhiBuaa/movie-booking-agent/blob/05a2aa6ee3a3bcaa34d2c99f2624dec2c6176a49/docs/05-specs/012-apply-order-voucher/spec.md) · [PR #32](https://github.com/NhiBuaa/movie-booking-agent/pull/32) | Mốc trước `05a2aa6ee3a3bcaa34d2c99f2624dec2c6176a49` đã qua rà độc lập; [Draft hiện hành v0.1.2](https://github.com/NhiBuaa/movie-booking-agent/blob/b91a65cde9e5757102483244dae22f4fda410941/docs/05-specs/012-apply-order-voucher/spec.md) đang chờ rà bổ sung B04-Q3. Q3 xét xung đột theo từng dòng khi chương trình cho dùng mã trên một phần. B-03 dùng kết quả phân bổ từ B-04 và ranh giới dành lượt của B-01. B-04 sở hữu chọn chương trình/mã, điều kiện, tính giảm và hoàn/cấp lại. |
| [Quyết định module Combo](../004-service-decomposition/decisions.md#quyết-định-đã-duyệt-combo-trong-cinema-core) · [Thiết kế Core](../005-data-design/databases/cinema-core.md) | M-08 công bố danh mục, thành phần và giá chuỗi. M-09 cung cấp theo rạp. Core xác minh ca theo nguồn lịch phục vụ. O-04/O-07 nhận dữ liệu mua bất biến từ Core. |
| [main tại lần lập Plan](https://github.com/NhiBuaa/movie-booking-agent/tree/171ee8c516bd31ec621fe2a70575630577d3ccce) · [D-01 PR #28](https://github.com/NhiBuaa/movie-booking-agent/pull/28) | Main mới có Core auth/freshness và nền DB/test từ #25. B-03 chưa có giao dịch đặt vé có thẩm quyền. D-01 giao ngữ cảnh suất đã xác minh trước giữ ghế. Các nhánh có file chung phải đối chiếu lại trước khi tích hợp. |

## Technical Context

| Mục | Thiết kế và hiện trạng |
| --- | --- |
| Ngôn ngữ và dịch vụ | Core TypeScript/Node theo [ADR-0036](../../06-decisions/0036-nestjs-fastify-for-cinema-core.md). Web Next.js 16 App Router/React, Mobile theo [ADR-0016](../../06-decisions/0016-expo-router-and-mobile-native-foundation.md) và Buaa theo [kiến trúc Core/Agent](../004-service-decomposition/spec.md). |
| Lưu trữ | PostgreSQL Core, Drizzle theo [ADR-0005](../../06-decisions/0005-drizzle-orm-and-kit-for-cinema-core.md). Catalog, cung cấp, ca, bản báo giá và dữ liệu mua thuộc Core. Cơ chế giữ chỗ tuân [ADR-0004](../../06-decisions/0004-redis-roles-and-seat-hold-coordination.md), cùng giao dịch ghi của B-01. |
| Hợp đồng | Zod 4 trong `packages/contracts`, xuất JSON Schema và sinh Pydantic v2 theo [ADR-0014](../../06-decisions/0014-zod-json-schema-and-pydantic-contracts.md). [Hợp đồng B-03](contracts/combo.md) đề xuất phần dữ liệu combo và chuẩn kết quả, dùng các thao tác đơn do B-01/B-05 định nghĩa. |
| Hành vi các kênh | Customer Web trực tiếp là lát cắt tích hợp đầu tiên được đề xuất. Customer Mobile iOS/Android và Buaa dùng cùng hợp đồng sau khi các nền tảng tương ứng sẵn sàng. Kiểm từng kênh trước khi công bố hỗ trợ. |
| Kiểm thử | `npm run test:all`, `npm run typecheck`, `npm run build`, test Core DB và contract TS/Python, Playwright Web và bằng chứng native riêng. [Quickstart](quickstart.md) phân biệt lệnh sẵn có và ca phải bổ sung. |
| Hiệu năng và khả năng tiếp cận | Dùng điều kiện đo [NFR-COR-01](../nfr/recovery-and-correctness.md#915-nfr-cor-01---tính-đúng-đắn-giao-dịch-khi-tranh-chấp-và-xử-lý-lặp) cho đọc và lập đơn đã ghép B-01, p95 lần lượt ≤ 1 giây và ≤ 2 giây, lỗi hệ thống < 1% dưới tải đã duyệt, 0 sai bất biến. Báo kết quả theo kênh. Với [NFR-ACC-01 §9.13.2](../nfr/accessibility.md#9132-ma-trận-kiểm-bàn-phím-và-trình-đọc-màn-hình), dùng [ma trận Chrome, Edge/Narrator, Safari iPhone thật và iOS/Android native](quickstart.md#ma-trận-khả-năng-tiếp-cận). Đo riêng phần sửa và bắt đầu mua với B-01/B-05. |
| Phạm vi giao dịch | Một suất, một đơn B-01, nhiều dòng combo tùy chọn. Giữ hạn gốc 300 giây từ B-01 khi sửa, Core áp mốc nhận mua B-05. B-03 cung cấp phần đọc/chọn, kiểm hiện hành và dữ liệu bàn giao cho O-04/O-07. Quy trình giao, tồn kho vật lý và chỉnh quản trị thuộc các tính năng sở hữu. |

## Constitution Check

| Nguyên tắc | Trước nghiên cứu | Sau thiết kế |
| --- | --- | --- |
| I · Core giữ thẩm quyền | Chọn nguồn Core cho cung cấp, giá và giao dịch | Đạt ở thiết kế. BFF/client chỉ gửi lựa chọn và hiển thị. Giao dịch B-01/B-05 thực hiện kiểm và ghi. |
| II · Buaa và xác nhận đúng nội dung | Dùng chung báo giá và ranh giới quyền B-01 | Đạt ở thiết kế. App/BFF gửi lệnh sau xác nhận theo danh tính khách. Agent chỉ đề xuất. Kết quả chỉ trình bày theo nghĩa Core đã xác minh. |
| III · Hợp đồng và dữ liệu sở hữu | Cần dùng một nguồn hợp đồng công khai, cùng giao dịch nội bộ Core | Đạt ở thiết kế. Combo cung cấp dữ liệu qua interface nội bộ. Fixture kiểm hợp đồng hai chiều TS/Python trước tích hợp Agent. |
| IV · Nhận diện giao diện | Dùng thị giác nền tảng hiện có | Đạt ở thiết kế. Kế thừa [DESIGN.md](../../../DESIGN.md) S11 và [chuẩn UI](../../04-standards/ui-quality.md). Kiểm bàn phím, trình đọc màn hình, cỡ chữ và trạng thái lỗi. |
| V · Bằng chứng | Đặc tả ca kiểm trước khi triển khai | Đạt ở thiết kế. [Quickstart](quickstart.md) gắn ca với FR/AC và SHA thực thi. Kết quả chạy đo và giao diện sẽ thu ở gate triển khai. |

## Project Structure

### Documentation (this feature)

- [plan.md](plan.md) · điểm tích hợp, thiết kế và điều kiện đi tiếp.
- [research.md](research.md) · phương án đã cân nhắc và căn cứ.
- [data-model.md](data-model.md) · dữ liệu, bản chốt và ranh giới giao dịch.
- [contracts/combo.md](contracts/combo.md) · phần hợp đồng B-03 và trách nhiệm kênh.
- [quickstart.md](quickstart.md) · các ca và yêu cầu bằng chứng khi triển khai.

### Source Code (repository root)

| Vùng | Phần B-03 | Điều phối file dùng chung |
| --- | --- | --- |
| `services/cinema-core` | Module Combo cung cấp tra cứu và kiểm điều kiện. Kiểm tích hợp trong workspace Core cùng cơ sở dữ liệu thử tách biệt. | B-01 sở hữu đơn, báo giá, hold và ghi nhận thao tác. B-05/B-06 sở hữu bắt đầu và hoàn tất mua. B-04 sở hữu phân bổ. Giữ một đường ghi và một thứ tự khóa dùng chung. |
| `packages/contracts` | Schema combo, dòng combo và chi tiết từ chối có chủ sở hữu Core. | Ghép vào hợp đồng B-01 tại điểm export/thành phần được chỉ định. Phối hợp trước khi chạm index, quy trình sinh JSON Schema hoặc file manifest. |
| `apps/customer-web/src/features/booking` · `apps/customer-web/src/app/api` · `apps/customer-web/src/server` | Nối màn combo hiện có, đọc báo giá và kết quả Core. BFF dùng xác thực server và lỗi có cấu trúc. | B-01 sở hữu luồng checkout/hold/orders, B-04 sở hữu trải nghiệm voucher, D-01 sở hữu bàn giao vào chọn ghế. Nếu cần đổi điểm nối, thống nhất một nơi sửa. |
| `apps/customer-mobile` · `services/agent-service` | Cùng đường giao dịch và bằng chứng phù hợp từng nền tảng. | Mobile mới có tài liệu mục tiêu. Main có schema/test recovery Python, chưa có workflow đặt vé Buaa. Nối cùng hợp đồng sau khi B-01 và các nền tảng có đường chạy được xác minh. |

**Structure Decision**. B-03 triển khai provider dữ liệu và luật combo trong Core, với một lớp đọc cho kênh khách. Các quyết định đơn vẫn đi qua B-01/B-05. Màn combo và checkout mẫu dùng để tìm điểm nối. Nền cũ còn dùng danh mục/tổng/timer giả lập và URL mang dữ liệu tiền, nên cần chuyển đường chức năng sang Core đồng bộ với B-01. [Đối chiếu chi tiết](research.md#hiện-trạng-và-điểm-nối)

## Trình tự tích hợp và điều kiện bàn giao

1. **Thống nhất điểm nối** với B-01/B-05/B-04 và nguồn M-08/M-09/ca. Cố định mốc hợp đồng có thể thử, rule phiên bản, đọc có thẩm quyền và thao tác dùng chung. Đối chiếu PR #31, #32, #28 và #30 tại thời điểm giao Tasks, gồm các file chung nêu trên. Trước khi tích hợp thật, bàn giao [giao thức khóa nguồn](data-model.md#giao-thức-khóa-nguồn), phần combo của hợp đồng và phương án B (cả khoản dương và 0đ) cho chủ B-01/B-05 để xác nhận cùng điểm kiểm trước mua. Chủ writer M-08/M-09/lịch xác nhận cách tham gia cùng nhóm khóa. Mốc Plan B-01 đang đối chiếu vẫn là thiết kế Draft.
2. **Chứng minh ở Core** bằng dữ liệu mẫu do Core nạp, bảo vệ giá, ca, commit đơn, quyền và lượt. Chỉ nối đường write qua guard có thẩm quyền, bao gồm sửa đơn và nhánh 0đ. Đầu vào ca phải xác định được từ Core cho đúng suất/ngày. Ca thử mô phỏng quản trị chỉ chứng minh đường tiêu thụ dữ liệu.
3. **Nối Web trực tiếp** qua BFF, với báo giá mới nhất khớp lựa chọn hiện hành, trạng thái hết hạn và lỗi. Nếu B-01/B-05, danh mục/ca hoặc bảo vệ xác thực chưa sẵn sàng, giữ phần tích hợp sau điều kiện phụ thuộc và chỉ xác nhận mức bằng chứng thật sự có. Luồng chỉ vé dùng đường B-01 khi đủ điều kiện.
4. **Nối Buaa và Mobile** qua cùng hợp đồng sau nền tảng tương ứng. Kiểm riêng khả năng tiếp cận, khi mất phản hồi, tách sự cố AI và cùng một hạn giữ giữa các kênh. [Ma trận xác minh](quickstart.md)

## Complexity Tracking

Thiết kế đáp ứng kiểm tra constitution. Việc chốt đường dẫn triển khai của thao tác đơn và migration vật lý nằm tại B-01/Core, sau khi xác nhận các điểm nối trên.
