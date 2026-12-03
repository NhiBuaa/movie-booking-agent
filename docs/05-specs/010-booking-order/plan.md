# Implementation Plan — B-01 Lập đơn đặt vé

- **Nhánh review** `docs/booking-order` · **Ngày** 2026-12-02 · **Trạng thái** Dự thảo chờ duyệt Plan Gate
- **Spec đầu vào** [v0.1.0](spec.md) tại `43926e900198b4c69e11cceabd624ffd2c72541f` của [Draft PR #31](https://github.com/NhiBuaa/movie-booking-agent/pull/31), được chủ sản phẩm duyệt trong hội thoại ngày 2026-12-02.
- **Đối chiếu kỹ thuật** `origin/main` tại `171ee8c516bd31ec621fe2a70575630577d3ccce`. Đọc mã trên cả ref này và worktree, rà kiến trúc bảy service, data design, NFR và stack đã duyệt.
- **Đầu ra** [Research](research.md), [Data model và migration](data-model.md), [Hợp đồng](contracts/booking.md), [Quickstart kiểm chứng](quickstart.md).

## Summary

Cinema Core thực hiện B-01 bằng một lệnh tạo đơn chờ kèm giữ ghế B-02. Sau khi khách xác nhận Core quote, giao dịch Core giữ đủ ghế, ghi bản chốt đơn, dành lượt voucher nếu cần, ghi audit và kết quả thao tác cùng lúc. Sửa combo/voucher và giải phóng theo B-08 cùng khóa nghiệp vụ của đơn trong hạn gốc. B-05/B-06 có hợp đồng bàn giao riêng cho khoản dương và xác nhận 0đ. App và BFF xử lý trình bày, phiên khách và chuyển lệnh có xác nhận. Buaa hỗ trợ đề xuất.

## Technical Context

| Hạng mục | Thiết kế |
| --- | --- |
| Ngôn ngữ và runtime | Node 24, TypeScript và NestJS + Fastify đích theo ADR-0036. Bổ sung điểm vào HTTP cho Core workspace hiện có từ A-05. Web Next.js App Router, TypeScript. Customer Mobile theo ADR-0016 khi có nền native/Gateway. Buaa Python chỉ dự kiến dùng schema dữ liệu tối thiểu. |
| Hợp đồng | Zod 4 trong `packages/contracts`. Core sở hữu schema nghiệp vụ, dùng chung Web/Mobile qua HTTP JSON. JSON Schema/Pydantic cho dữ liệu đọc cần dùng bởi Agent. Xác nhận phiên bản do app/BFF gửi. Event cấu trúc tối thiểu theo outbox. |
| Lưu trữ | DB PostgreSQL 16 logic Core, Drizzle và driver hiện dùng trên main. Với Redis bình thường, dùng điều phối nhanh theo ADR-0004. Khi Redis lỗi, dùng cùng giao dịch và ràng buộc PostgreSQL. Debezium/Kafka, bridge và Redis Pub/Sub chỉ chuyển thông báo vô hiệu snapshot. |
| Nền tảng | Core workspace, Customer Web trước. Mobile iOS/Android và Buaa dùng cùng hành vi. Các chặng di chuyển theo bằng chứng từng kênh, không tách thành một đặc tả sản phẩm mới. |
| Kiểm thử | Vitest/Testcontainers trên DB cô lập, `npm test` cho Web, kiểm hợp đồng riêng, Playwright, bằng chứng native, k6 theo NFR. Ranh giới B-05/B-06 thử bằng harness hợp đồng trong Phase 1, nghiệm thu mua đầy đủ thuộc downstream. |
| Ngưỡng | Kế thừa SC-01–06, gồm 300s, trước T−5/T, B01-R6 và không ghi lặp, p95 đọc ≤1s / tạo hold-lập đơn ≤2s và lỗi hệ thống <1% trong tải đã duyệt. SES-03 đo tối đa 5s từ Identity ghi bền tới tất cả điểm Core khi khỏe. Ngân sách transaction 500 ms khác lease 30s, hold 300s và timeout 10s của k6. |

## Constitution Check

| Nguyên tắc | Trước nghiên cứu và sau thiết kế |
| --- | --- |
| Cinema Core có thẩm quyền | Spec đặt giá, ghế và thời hạn tại Core. PostgreSQL và ranh giới commit giữ thẩm quyền trên cả đường Redis và fallback. |
| Buaa và xác nhận | App/BFF gửi lệnh đúng khách, đúng báo giá/phiên bản. Agent thực hiện đọc/đề xuất có quyền, nhận dữ liệu tối thiểu. Giao diện chỉ báo mua thành công từ Core đã kiểm chứng, không từ phản hồi AI hay redirect. |
| Hợp đồng và sở hữu DB | Core giữ mô hình lưu trữ nội bộ. Hợp đồng được sinh/kiểm từ Zod. Identity và Catalog trao đổi qua biên đã định, không mở SQL/FK chéo. |
| Bản sắc và trợ năng | Tái sử dụng shell đặt vé, token và chuẩn Ferrari Dark Cinema. Bổ sung trạng thái hết hạn/xung đột/dang dở có focus và thông báo truy cập được. Nếu cần thay bố cục hoặc thiết kế mới, dùng quy trình Figma của repo và duyệt thiết kế trước khi dựng. |
| Kiểm chứng và an toàn triển khai | Đặc tả, contract và mô hình có ca đọc/ghi, cạnh tranh, rollback, audit và phục hồi. Luồng thật cần bằng chứng quyền, Core DB và dữ liệu phát hành. Tách khỏi demo. Sai khác A-05/JWKS là phụ thuộc chặn bật luồng thật. |

Đối chiếu cuối Phase 1 không đề xuất ngoại lệ constitution. Các cổng dưới là điều kiện thực thi/đưa ra kênh thật, được phản ánh trong quickstart và hợp đồng.

## Luồng kỹ thuật

1. **Đọc và báo giá**. App dùng ID suất Core, lấy snapshot có giá hiển thị từng ghế/cặp và thành phần, giá, cách nhận và ca combo theo version (FR-02/07). Khách xác nhận nội dung quote Core cho lựa chọn cụ thể. App chỉ khôi phục nháp của đúng phiên/ngữ cảnh rồi hỏi lại Core. SSE báo thay đổi để đọc lại snapshot.
2. **Ghi**. Web BFF hoặc Mobile Gateway lấy assertion nội bộ theo session. Core kiểm quyền hiện hành, ghi audit riêng nếu từ chối trước nghiệp vụ, rồi tra outcome hoặc claim lệnh gắn xác nhận. Core kiểm lại quyền, giờ, version và fence sau chờ khóa. Tạo/sửa tiêu thụ quote cùng commit đơn/lượt/audit/outbox/outcome tương ứng. Khi mất phản hồi, tra cứu rồi phục hồi cùng lệnh. Không mở lệnh thay thế tự động.
3. **Sửa/B-08/bắt đầu mua cạnh tranh**. Core xem phiên bản, trạng thái và quyền dưới cùng ranh giới ghi. Các kết quả chi tiết theo AC-30–36 và hợp đồng. B-05 thật phải dùng cùng ranh giới và thế hệ thao tác để lệnh đến muộn không trở thành lần mua mới.
4. **Cập nhật và phục hồi**. Sau commit, outbox bền đi Debezium/Kafka → chuyển invalidation sang Redis Pub/Sub → SSE trên các Core replica. Client dùng cảnh báo như tín hiệu lấy snapshot, kể cả khi reconnect/stream mất tin/bị lỗi hoặc đến hạn. Audit chuyển bù riêng và có hạn lưu riêng. Agent dùng cùng backend qua executor của app/BFF.

## Các chặng và phụ thuộc

| Chặng | Kết quả và điểm kiểm |
| --- | --- |
| 1. Biên dữ liệu và Identity | Có nguồn dữ liệu Core tối thiểu cho M-02, M-03/M-04, M-08/M-09, L-02/M-10, và phiên khách có A-02. Nguồn thật phải publish đúng quyền và version. Fixture theo kênh dành riêng cho kiểm thử. Nối A-05 R5. Kiểm đồng thời hai hành động giữ/lập đơn trên cùng assertion và ngữ cảnh đã xác minh, chấp nhận khi cả hai đủ điều kiện. Chủ sở hữu Identity/contracts duyệt quyền sửa. Việc tích hợp thiết kế được phép dùng harness trước khi phụ thuộc hoàn tất. |
| 2. Core giao dịch | Migration và handler thật cho quote, create, revise, read, operation lookup và B-08 trước mua. Kiểm Core với PostgreSQL thật cô lập, nhiều request, không có Redis và phục hồi. D01–D06 từ research chốt cách thiết kế. B-05/B-06 tiếp nhận hợp đồng và ca race, vẫn sở hữu thanh toán/phát vé. |
| 3. Web trực tiếp | Tái sử dụng auth, route shell và UI hiện có. BFF mới gọi Core qua tuyến nội bộ và cùng biên ingress đã duyệt của A-05. Thay đường dẫn từ discovery bằng ID suất Core, bỏ timer cục bộ trên luồng thật. Màn đơn thật trình bày ghế, giá, CTA phù hợp, trạng thái chưa có bước mua nếu B-05 thật chưa nối. Kết quả commit/timeout và hết hạn luôn từ Core. Rà các route mô phỏng để không dẫn đơn thật sang trạng thái thanh toán giả. |
| 4. Customer Mobile và Buaa | Sau khi chức năng nền và A-02 Mobile/R11 sẵn sàng, dùng cùng contracts và native UX. Buaa đợi executor/quyền và quy trình xác nhận, dùng cùng lệnh Core. Chạy ca thật cho mọi cặp kênh của AC-32–35. Phiên bản/ID/thời hạn chuyển kênh không tạo quyền người khác. |

## Migration và quyết định cần duyệt

- Duyệt [thứ tự M1–M4](data-model.md#migration-và-quay-lui) để bổ sung dữ liệu Core từ nền 0004, dùng runner có lịch sử và transaction. Không lấy dữ liệu fixture Web làm dữ liệu nâng cấp.
- Duyệt thứ tự Core/Web trước, Mobile/Buaa sau phụ thuộc, cùng phương thức đối soát bằng chứng. Chứng minh từng bề mặt với dependency thật trước khi tuyên bố spec đủ mọi kênh.
- Chủ sở hữu Identity/Core cần xác nhận hợp đồng REVISE_ORDER và đường ký/verifier phù hợp ADR-0008. Giữ shared lock và fail-closed của A-05 R5/R9. Kiểm SES-03/05/06 dưới tranh chấp với mọi điểm Core trước khi bật luồng thật. Đo latency Identity riêng và đo từ mốc Identity ghi bền đến khi mọi điểm Core áp dụng.
- Chủ sở hữu mua cần xác nhận contract trạng thái/lần bắt đầu và quy tắc gắn version để thực hiện B-05/B-06. Với cổng/provider, OPEN-03 và các điều kiện Merchant thuộc chủ sở hữu bước mua. Khi chưa có, nghiệm thu B-01 dừng ở readiness và bản chốt.
- Reviewer Plan đánh giá cửa sổ admission/retention, lease và fencing, ngân sách transaction, kết quả giá cùng tổng và kiểm tải chồng ưu đãi theo [research](research.md).
- Baseline của nhánh review và baseline kỹ thuật ở đầu tài liệu khác nhau. Trước triển khai, đối chiếu lại base PR, main và nền dùng để viết mã. Xác minh lại A-05 R5/R9, ADR-0008, schema/runner Core, phiên bản contract và các nguồn giá/ghế/combo/voucher thực tế. Đồng bộ theo quyền được cấp và làm mới bằng chứng nếu có thay đổi đáng kể.

## Project Structure

### Documentation

```text
docs/05-specs/010-booking-order/
├── spec.md
├── plan.md
├── research.md
├── data-model.md
├── contracts/booking.md
└── quickstart.md
```

### Source Code (đích triển khai)

```text
packages/contracts/src/                  # Booking schemas, tương thích và export
services/identity-service/src/           # Cầu nối assertion/quyền dùng lại
services/cinema-core/src/                # HTTP, booking domain, DB đã chọn và event relay
services/cinema-core/src/infrastructure/migrations/
services/cinema-core/tests/              # Giá chính xác, quyền, giao dịch và phục hồi
apps/customer-web/src/app/api/booking/   # BFF Core thật
apps/customer-web/src/features/booking/  # Hành trình chọn, xác nhận, đơn chờ
apps/customer-web/tests/                 # Hợp đồng Web và hồi quy
apps/customer-mobile/                    # Khi đủ Gateway và tài khoản native
services/agent-service/                   # Read/proposal schema khi executor sẵn sàng
```

Giữ module trong workspace hiện có. Các dependency cần quản trị vận hành hoặc thay đổi cấp service/danh tính vẫn có owner riêng. Phase tiếp theo chỉ phân rã công việc sau Plan Gate.

## B-08 — Bỏ lượt giữ ghế chưa thanh toán

**Đầu vào**. [Spec B-08 bản sửa 2](https://github.com/NhiBuaa/movie-booking-agent/blob/7ca022ae50551ce4616a817df3c8b8d7d1da9464/docs/05-specs/010-booking-order/spec.md) tại `7ca022ae50551ce4616a817df3c8b8d7d1da9464` được chủ sản phẩm duyệt trong hội thoại. Plan này bổ sung phần B-08 của [Plan nền B-01](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/plan.md).

**Thiết kế**. Dùng đường release v1 hiện có và [kiểm ngữ cảnh xác nhận](contracts/booking.md#b-08--xác-nhận-và-kết-quả-release). Core dùng [transaction release](data-model.md#b-08--giao-dịch-bỏ-hold) với cùng khóa và dữ liệu điều phối mua của B-01/B-05. Claim trước trong transaction ngắn. Ghi kết quả cuối cùng cùng quyền ghế/lượt, audit và outbox khi bỏ thành công. Dùng operation lookup khi mất phản hồi. Bàn giao mua và đối soát tiếp tục do B-05/B-06 và R-03 sở hữu. [Căn cứ thiết kế](research.md#b-08--quyết-định-bổ-sung).

**Phụ thuộc và đầu mối**. Chủ sở hữu contracts B-01 tích hợp schema release, chủ sở hữu Core Auth nối `CANCEL_OWNED_HOLD` và chủ sở hữu transaction/Core tích hợp service, cấp phát, expiry và controller. Chủ lưu trữ Core giữ schema, runner và migration. Chủ Web BFF/Booking Web nối xác nhận và khôi phục trên màn đơn chờ sau khi Core bàn giao. Mobile cần Gateway R11 và luồng phiên đủ quyền. Buaa cần executor và xác nhận đã tích hợp trên kênh tương ứng. Dùng các đầu mối trong [bảng sở hữu file B-01](tasks.md#quyền-sở-hữu-file-và-ví-dụ-song-song). Chủ Core và chủ B-05/B-06 đối chiếu dữ liệu khóa mua và thứ tự ghi ở cùng điểm bàn giao. Kiểm chứng từng phần theo [quickstart B-08](quickstart.md#b-08--kiểm-chứng-release), với PostgreSQL và bằng chứng riêng từng cặp kênh.

**Constitution Check trước nghiên cứu và sau thiết kế**.

| Nguyên tắc | Đối chiếu cho B-08 |
| --- | --- |
| I · Thẩm quyền Core | Core sở hữu quyết định, thời gian và trạng thái ghế/lượt. Mất Redis hay phản hồi chỉ thay đường phục hồi. |
| II · An toàn hội thoại | Buaa đề xuất. App/BFF thực thi xác nhận đúng đối tượng và phiên bản dưới quyền khách. Kết quả hiển thị lấy từ Core và phân biệt trạng thái hold với mua. |
| III · Hợp đồng và DB | Core sở hữu hợp đồng Zod và DB nội bộ. Kênh dùng API hiện có. Kiểm schema và tương thích trước khi nối release thật. |
| IV · Bản sắc và trợ năng | Dùng màn đơn chờ và thành phần xác nhận hiện có. Kiểm focus, trình đọc màn hình và phản hồi trạng thái trên từng kênh được nối theo NFR-ACC-01. |
| V · Kiểm chứng | Kiểm tài liệu tại Plan. Sau triển khai kiểm Core trên PostgreSQL cô lập, chạy bộ test Customer Web và ghi bằng chứng riêng từng kênh. |

Không cần ngoại lệ Constitution. Trước khi bật release trên kênh thật, cần bằng chứng nối guard và cơ chế assertion theo ADR-0008, kiểm xác nhận đúng đối tượng, giữ nguyên kết quả khi mất phản hồi, và hoàn tất các ca PostgreSQL. Các cặp đa kênh và phép đo Buaa chỉ kết luận cho phạm vi đã có bằng chứng.

### Phục hồi B-08 khi chuyển kênh

Sau khi khách xác nhận, lớp thực thi tin cậy dùng chung của app/BFF tạo một cặp mã và cố định nội dung. Lớp này phải đăng ký bền tham chiếu phục hồi với Core trước khi phát lệnh release. Màn đơn trực tiếp lấy lại tham chiếu từ đường đọc đơn đã xác thực, kể cả khi phiên chat, bộ nhớ phiên trình duyệt hoặc lượt thực thi cũ không còn. [Hợp đồng phục hồi](contracts/booking.md#phục-hồi-b-08-khi-chuyển-kênh) mô tả thứ tự đọc và gửi lại. Chủ sở hữu executor/BFF, contracts và Core của B-01 cùng tích hợp vào một đường release. Kênh chỉ được kết luận đáp ứng AC-41 khi [ca chuyển kênh](quickstart.md#chuyển-từ-buaa-sang-kênh-trực-tiếp-ac-39-ac-41) chứng minh tự tìm lại được mã gốc trước lẫn sau khi Core nhận lệnh.
