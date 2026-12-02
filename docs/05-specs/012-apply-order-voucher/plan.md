# Kế hoạch triển khai — B-04 áp dụng voucher

- **Nhánh** · `docs/apply-order-voucher`
- **Ngày** · 2026-12-02
- **Trạng thái** · Dự thảo Plan v0.1.2 · delta B04-Q4 và ma trận kiểm chứng, chờ tái duyệt
- **Đầu vào** · [Spec B-04 v0.1.3](spec.md) ghi delta B04-Q4 được chủ sản phẩm chốt trong vòng Analyze. Bản trước được duyệt gồm [Spec v0.1.2](https://github.com/NhiBuaa/movie-booking-agent/blob/f8b96ec7e2ee9974ab69da84ee38c079e0cc7585/docs/05-specs/012-apply-order-voucher/spec.md) tại `f8b96ec7e2ee9974ab69da84ee38c079e0cc7585` và [Plan v0.1.1](https://github.com/NhiBuaa/movie-booking-agent/blob/85dd1119907ea98e88498119a8730cdb2e153fcd/docs/05-specs/012-apply-order-voucher/plan.md) tại `85dd1119907ea98e88498119a8730cdb2e153fcd`. Phần thay đổi cần được tái duyệt trước bước tiếp theo.

## Tóm tắt

Cinema Core tính phương án ưu đãi và phân bổ cho bước EP-VOUCHER trong báo giá B-01. Quyền dành lượt đi cùng phiên bản đơn, bàn giao có điều kiện cho B-05/B-06 và chỉ thành lượt đã dùng khi xác nhận mua. Core chốt phân bổ theo dòng để B-06 phát hành theo bản đã xác nhận và R-02/R-07 dùng tiền thực trả khi hủy. Kế hoạch dùng giao dịch và hợp đồng B-01, cùng nguồn combo B-03.

## Bối cảnh kỹ thuật

| Hạng mục | Thiết kế đích và giới hạn |
| --- | --- |
| Nền tảng | Monorepo TypeScript, Cinema Core NestJS/Fastify và Drizzle trên PostgreSQL 16 theo kiến trúc và nền B-01. Web dùng runtime Node 24 theo manifest hiện hành, Mobile theo nền dự án, Buaa nhận dữ liệu đã lọc qua hợp đồng. Không đổi stack trong B-04. [ADR](../../06-decisions/README.md) |
| Biên hợp đồng | API HTTP JSON v1 của B-01, Zod 4 trong `packages/contracts`, JSON Schema/Pydantic nếu Agent nhận dữ liệu có cấu trúc. VND dùng chuỗi số nguyên trên wire. BFF/Gateway xác minh phiên rồi chuyển xác nhận, giá và kết quả đến từ Core. |
| Lưu trữ và thử lại | PostgreSQL Core giữ nguồn công bố, quyền dành, snapshot và lượt đã dùng. Cùng giao dịch với thao tác/lệnh cha, khóa có thứ tự và giới hạn. Tra outcome gốc sau khi mất phản hồi. Giữ quyền phân theo từng kênh và tách audit khỏi log chẩn đoán. |
| Kiểm chứng | Kiểm toán số nguyên và oracle cho bộ nhỏ, kiểm hợp đồng chéo ngôn ngữ, kiểm cạnh tranh PostgreSQL cô lập, rồi test kênh đã tích hợp. Ghi lại build, trạng thái lưu, tác dụng phụ và giới hạn bằng chứng. [Quickstart](quickstart.md) |
| Mục tiêu | Kế thừa NFR-COR-01, DUR-01, SEC-01/02, PRIV-01, ACC-01, REL-01, PERF-01/02 theo B-04/B-01. Ngưỡng tải chung p95 đọc ≤ 1 giây, giữ/lập đơn ≤ 2 giây, lỗi hệ thống < 1%, 0 vi phạm bất biến. Không đặt SLA voucher riêng. [NFR](../nfr/README.md) |
| Phạm vi | Tối đa sáu ghế vật lý theo B-01 và một mã áp dụng. Đếm Sweetbox là một dòng tiền, hai quyền ghế. Không đổi điều kiện sản phẩm, giải quyết khoản nhỏ OPEN-03 hoặc tự xác nhận bao phủ OPEN-02. |

## Mốc đối chiếu và quyền sở hữu

| Nguồn | Vai trò trong kế hoạch |
| --- | --- |
| [Spec và nguồn B-04](sources.md) | B04-Q1/Q2/Q3/Q4, BR-20…22, BR-28…29, Q74…87/Q171 và các quyết định giao thoa. Hành vi kế thừa từ Spec đã duyệt; delta Q4 dùng quyết định chủ sản phẩm và chờ tái duyệt artifact. |
| [B-01 Spec đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/43926e900198b4c69e11cceabd624ffd2c72541f/docs/05-specs/010-booking-order/spec.md) · [B-01 Draft Plan](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/plan.md) | Spec ghim `43926e900198b4c69e11cceabd624ffd2c72541f`, đề xuất Plan ghim `c1cb2166db1c13db814cc37c6c25f995adc4d766`. B-01 sở hữu route/schema bao, quote, xác nhận, lệnh, revision, hold và khóa dùng chung. B-04 sở hữu quy tắc và thành phần dữ liệu voucher/giảm giá trong đường này. |
| [B-03 Spec đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/a64214ef7a37aa327d5f13854de0e1e72db473cb/docs/05-specs/011-add-order-combos/spec.md) · [B-03 Draft Plan](https://github.com/NhiBuaa/movie-booking-agent/blob/1f7687237c82fa265d662ce437f5ec8a2a3832bb/docs/05-specs/011-add-order-combos/plan.md) | Spec ghim `a64214ef7a37aa327d5f13854de0e1e72db473cb`, đề xuất Plan ghim `1f7687237c82fa265d662ce437f5ec8a2a3832bb`. B-03 sở hữu điều kiện bán, nội dung/ca và dòng combo. B-03 Plan ghi chủ sản phẩm chọn phương án B cho điểm mở của spec cũ: đổi thành phần/ca dù combo còn bán thì trước B-05 chặn bản cũ, yêu cầu xem và xác nhận báo giá mới theo B-01. B-04 xử lý tính lại trên lượt sửa đó. [Quyết định B-03](https://github.com/NhiBuaa/movie-booking-agent/blob/1f7687237c82fa265d662ce437f5ec8a2a3832bb/docs/05-specs/011-add-order-combos/research.md#d3--xác-nhận-và-phương-án-b-theo-từng-giai-đoạn) |
| [Kiến trúc](../004-service-decomposition/spec.md) · [Thiết kế Core DB](../005-data-design/databases/cinema-core.md) | Core giữ quyền giao dịch. Dùng các thực thể và nguyên tắc đã có, giải quyết lệch giữa mã đã dùng và quyền dành, snapshot có revision và thao tác 0đ riêng. Tên mốc trên phản ánh lúc lập Plan v0.1.1. Dùng [Tasks](tasks.md#ma-trận-sở-hữu-và-phụ-thuộc) để đối chiếu SHA/thẩm quyền mới nhất và xác nhận tại điểm tích hợp. |
| [M-02, M-10, L-02, L-09/L-10, B-05/B-06, R-02/R-07](sources.md#ranh-giới-nghiệp-vụ-liên-quan) | Các chủ sở hữu cung cấp dữ liệu/kết quả có hiệu lực. B-04 dùng đầu ra đó, gồm thu hồi Q107 và thay đổi điều kiện cấp bù hợp lệ, và bàn giao qua interface Core. R-03 sở hữu thực hiện/đối soát hoàn tiền. |

## Kiểm tra Constitution

| Nguyên tắc | Trước nghiên cứu | Sau thiết kế |
| --- | --- | --- |
| I · Core có thẩm quyền | Giữ giá, lượt, đơn và xác nhận mua trong Core. | Hợp đồng dùng báo giá Core, revision và kết quả xác minh. Giao dịch Core bảo vệ dữ liệu có thẩm quyền. |
| II · An toàn Buaa | Chỉ hỗ trợ đọc/đề xuất. App/BFF thực thi lệnh được xác nhận. | Quote/version/cặp ID theo B-01. Dữ liệu Buaa đã lọc và chỉ báo thành công khi xác minh kết quả Core. |
| III · Hợp đồng và sở hữu dữ liệu | Dùng biên hợp đồng do Core sở hữu và nguồn trong từng module. | Schema public ở `packages/contracts`; dữ liệu nội bộ thuộc Core, các module dùng interface trong cùng transaction. Giữ đường sinh/kiểm schema xuyên ngôn ngữ khi cần. |
| IV · Hệ thiết kế | Dùng luồng xác nhận của B-01. | Kế thừa hệ thiết kế, dùng trợ năng ở mọi kênh có giao diện và dự kiến kiểm theo NFR. Thiết kế chi tiết màn hình thuộc chủ kênh. |
| V · Bằng chứng | Gate này kiểm tài liệu. | Bộ ca mô tả bằng chứng cần có khi triển khai, tách số học, hợp đồng, Core thật, kênh, tải và cổng. |

Thiết kế tuân biên service/database và transaction cục bộ ngắn. Không cần ngoại lệ Constitution.

## Cấu trúc dự án

### Tài liệu Gate Plan

- [Nghiên cứu](research.md) giải quyết tính giá tất định, nguồn, mốc giao dịch và đối chiếu thiết kế hiện có.
- [Mô hình dữ liệu](data-model.md) sở hữu vòng đời, snapshot và khóa.
- [Hợp đồng](contracts/voucher.md) quy định thành phần voucher trong B-01 và bàn giao mua/hủy.
- [Quickstart](quickstart.md) nêu lệnh và bằng chứng theo ca, cạnh tranh và phục hồi.

### Vị trí triển khai dự kiến và quyền ghi

| Vị trí hiện hành | Phần việc của B-04 và chủ sở hữu chung |
| --- | --- |
| [Cinema Core](../../../services/cinema-core) | Module Ưu đãi/Voucher sở hữu chính sách/giá giảm/lượt và kiểm thử riêng. Chủ B-01 nối module vào transaction tạo/sửa/bỏ và giữ quyền đối với quote, revision, hold, idempotency, audit chung. Chủ B-05/B-06 nối tại bắt đầu và xác nhận. |
| [Contracts](../../../packages/contracts) | B-04 đề xuất cấu trúc thành phần voucher và phân bổ. Chủ B-01 sở hữu kiểu bao, file export/index và mapping chung. Dùng một lần ghi tích hợp cho file chạm chung. |
| [Customer Web](../../../apps/customer-web), [Customer Mobile](../../../apps/customer-mobile), [Agent](../../../services/agent-service) | Chủ kênh nối vào báo giá và xác nhận B-01. B-04 mô tả dữ liệu/trạng thái cần hiển thị. B-03 quản dòng combo. Cắt đổi khỏi fixture khi toàn đường được xác minh. |
| Migration, scripts runner, thiết lập CI và tài liệu chung | Chủ B-01/Core điều phối thứ tự migration từ HEAD được giao và thay đổi nơi dùng chung. B-04 giao đặc tả delta và trường/ràng buộc cần thiết. Cần thỏa thuận trước khi tác vụ sau chạm cùng file. |

## Trình tự triển khai và kiểm chứng dự kiến

1. **Thống nhất biên và dữ liệu với B-01/B-03.** Đối chiếu revision, nguồn, khóa, dữ liệu gửi kênh và owner file. Qua bước khi contracts và model khớp các snapshot mẫu, gồm Sweetbox và combo. Chốt với B-01/Core các phạm vi đếm sức chứa và ánh xạ khóa nguồn cho phép chuyển mã ròng, với B-05/B-06/L-10 liên kết thao tác bền, predicate Q107 trên toàn bộ thao tác chưa kết luận và cách đọc quyền hiện hành sau khôi phục theo B04-Q4. L-10 giữ quyết định, chủ Hội viên ghi ledger trong transaction Core.
2. **Tính giá độc lập và ghép báo giá Core.** Dùng fixtures nghiệp vụ và oracle nhỏ để đối chiếu điều kiện, nhóm hợp lệ, trần, làm tròn, định thứ tự và phần phân bổ hiển thị. Sau đó kiểm báo giá có phiên bản, lỗi tra cứu và xác nhận đúng nội dung.
3. **Ghép quyền lượt với transaction cha.** Kiểm race, chống lặp, rollback, Q107, audit và restart trên PostgreSQL thật cô lập. Chỉ chuyển bước khi kiểm cả trạng thái bên thắng/thua, TTL, đối tượng gốc và 0 tác dụng phụ ngoài dự kiến. [C02](quickstart.md#c02--đổi-mã-và-sức-chứa) kiểm đổi mã cùng nguồn đang kín và giới hạn riêng. [C04](quickstart.md#c04--q107-khi-nhiều-thao-tác-cùng-gắn-voucher) kiểm thao tác 0đ cũ chưa rõ dù thao tác mới hơn đã kết luận.
4. **Kiểm các biên mua/hủy và kênh.** Kiểm B-05/B-06, R-02/R-07 với dữ liệu đã mua. Chạy R04/R05 trong các bộ phù hợp. Kiểm vòng đời AC-04, đối chứng mua 0đ chỉ từ ưu đãi tự động, và nhóm C04d–i cho B04-Q4. Kiểm kết quả dương/0đ đã xác minh theo hợp đồng B-06 riêng cho Web/Mobile trực tiếp và theo Constitution II cho Buaa; nghiệm thu lập đơn chờ riêng theo kênh. Khi phụ thuộc chưa có, ghi rõ kết quả ở mức giả lập hợp đồng và các ca còn thiếu nghiệm thu. Kiểm mã hợp đồng, accessibility và ngưỡng NFR chỉ ở phạm vi đã chạy.
5. **Kiểm điều kiện trước phát hành theo từng kênh.** Kiểm cùng SHA, dữ liệu start sạch và replay phiên bản cũ. Giữ huyết thống snapshot và quyền lượt khi chuyển đường mới. Không coi client mô phỏng, CI tài liệu hoặc mock cổng là bằng chứng tích hợp mua thật.

## Độ phức tạp

Giữ một module trong Core, một tiến trình xác nhận chung của B-01, một cơ sở dữ liệu và các đường bàn giao hiện có. Phần phức tạp cần kiểm là tối ưu tổ hợp chính xác và bảo toàn quyền khi lệnh cạnh tranh. [D2/D4](research.md)
