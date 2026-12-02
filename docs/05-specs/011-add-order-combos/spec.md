# Feature Specification — B-03 Thêm combo vào đơn

- **Phiên bản** v0.1.0 · **Trạng thái** Dự thảo · **Ngày tạo** 2026-12-02
- **Nhánh** `feat/add-order-combos`
- **Đầu vào** Yêu cầu B-03 của chủ sản phẩm và [mô tả use case B-03](../../03-product/use-case-descriptions.md#b-03--thêm-combo-vào-đơn).

## User Scenarios & Testing

Khách hàng đang lập đơn B-01 cho một suất chiếu. B-03 mở rộng tại **EP-COMBO**, trước khi khách xác nhận tổng giá. Các điều kiện lập đơn, giữ ghế và quyền của chủ đơn đến từ B-01. An toàn giao dịch và thẩm quyền kiểm tra giá áp dụng cho mọi kênh B-01 hỗ trợ.

### US1 — Xem và chọn combo tại rạp của suất (P1)

Khách xem được phần sẽ mua và khi nào có thể nhận. Có thể nghiệm thu với một suất đang bán và không cần dùng mã voucher.

| Mã | Điều kiện và thao tác | Kết quả mong đợi |
| --- | --- | --- |
| AC-01 | Suất thuộc rạp A. Một combo chỉ được cung cấp ở A, một combo chỉ được cung cấp ở B. Khách mở EP-COMBO. | Khách chỉ thấy combo của A có thể chọn, kèm tên, thành phần, đơn giá và thời gian nhận tại rạp. Ca qua 0 giờ hiển thị rõ ngày kết thúc. |
| AC-02 | Khách chọn hai phần của combo 50.000đ. Vé có giá 100.000đ và đơn thử không có ưu đãi. | Core báo tiền dòng combo 100.000đ và tổng đơn 200.000đ. Khi khách xác nhận đúng nội dung còn hiệu lực và B-01 lập đơn thành công, đơn gốc ghi hai phần theo giá đã xác nhận và combo vẫn ở trạng thái chưa mua. |
| AC-03 | Khách chọn hai phần loại A giá 35.000đ và một phần loại B giá 20.000đ, rồi bỏ loại B. Vé giá 100.000đ và đơn thử không có ưu đãi. | Core trả hai dòng 70.000đ và 20.000đ với tổng 190.000đ. Sau khi bỏ B, chỉ còn dòng A và tổng 170.000đ. |
| AC-04 | Khách bỏ qua EP-COMBO, bỏ hết combo đã chọn, hoặc Core xác nhận rạp chưa có combo khả dụng. | Khách có thể xem và xác nhận đơn chỉ có vé theo B-01. Tổng do Core trả về không chứa dòng hoặc tiền combo. |

### US2 — Xem lại khi lựa chọn thay đổi (P1)

Khách quyết định có tiếp tục mua combo sau khi điều kiện thay đổi. Có thể nghiệm thu bằng cách đổi giá hoặc tắt cung cấp giữa một lần xem báo giá và xác nhận lập đơn.

| Mã | Điều kiện và thao tác | Kết quả mong đợi |
| --- | --- | --- |
| AC-05 | Giá của một combo đã chọn thay đổi trước lúc Core chấp nhận xác nhận, kể cả khi tổng cuối bằng tổng cũ vì một khoản giảm khác. | Core từ chối nội dung cũ và khách được báo dòng bị ảnh hưởng. Khách có thể chọn lại theo thông tin hiện hành hoặc bỏ dòng đó. Khách cũng có thể chủ động chọn lại cùng combo theo giá mới. Sau đó khách xác nhận tổng mới. Xác nhận cũ không tạo đơn hoặc lượt giữ ghế. |
| AC-06 | Combo trong báo giá bị tắt ở rạp của suất, dù vẫn bán ở rạp khác. Khách xác nhận báo giá cũ. | Core từ chối nội dung cũ, chỉ rõ combo không còn cung cấp tại rạp. Khách tự bỏ hoặc chọn lại trong danh sách hợp lệ. B-01 chỉ nhận xác nhận mới sau khi Core tính lại các dòng và tổng. |
| AC-07 | Kênh gửi số âm, số lẻ, combo thuộc rạp khác hoặc đơn giá do khách tự khai. | Core từ chối số lượng và combo không hợp lệ. Giá được tính từ dữ liệu Core. Giá tự khai không thể thay đổi dòng tiền hoặc thay cho nội dung Core đã xác minh. |
| AC-08 | Tạm thời không lấy hoặc không kiểm được dữ liệu combo từ Core. | Khách được biết dữ liệu chưa xác minh và có thể thử lại, hoặc chủ động bỏ combo. Nhánh chỉ vé tiếp tục khi Core vẫn xác minh được các phần B-01 cần. Lỗi tra cứu không được diễn giải thành rạp không bán combo. |

### US3 — Giữ căn cứ của phần đã mua để bàn giao (P2)

Khách có căn cứ về phần đã mua và thời gian nhận nếu sau đó cần hỗ trợ. Đối chiếu với một đơn có combo trước và sau xác nhận mua của Core.

| Mã | Điều kiện và thao tác | Kết quả mong đợi |
| --- | --- | --- |
| AC-09 | Đơn có combo chờ mua. Sau khi Core xác nhận mua, đổi giá hoặc tắt cung cấp combo tại rạp. Đối chiếu cả ca đơn 0đ theo B-06. | Trước xác nhận mua, không có quyền nhận combo. Sau xác nhận mua, căn cứ bàn giao vẫn là số lượng, giá, giảm, tiền thực trả và ca của phần đã mua. Nếu rạp không cung cấp phần đã mua, dữ liệu đó được dùng cho O-07. |

### Edge Cases

- **Ca phục vụ qua 0 giờ.** Quyền nhận sau khi mua gắn với ca phục vụ của ngày chiếu. Đến 0 giờ không tự kết thúc ca.
- **Nhiều loại combo.** Core tính theo số lượng của từng loại. Nếu một dòng thay đổi, báo dòng đó và để khách quyết định. Nội dung đang xem lại chưa phải đơn xác nhận.
- **Chênh lệch sau khi lập đơn.** B-01 và bước bắt đầu mua sở hữu việc bảo toàn bản giá đã chốt, kiểm lại khả năng cung cấp và xử lý đơn còn hạn giữ ghế. Quy tắc chọn lại trong B-03 áp dụng lúc chuẩn bị hoặc xác nhận lập đơn, trước khi có đơn chờ mua.
- **Thay đổi sau mua.** Giá hoặc cung cấp mới không ghi đè căn cứ của lần mua. Thiếu hàng của combo đã mua chuyển cho O-07.

## Requirements

### Functional Requirements

| Mã | Yêu cầu | Nguồn và ca nghiệm thu |
| --- | --- | --- |
| FR-01 | B-03 chỉ nhận lựa chọn trong ngữ cảnh B-01 của khách cho suất/rạp đã chọn. Khách có thể bỏ qua, thêm, đổi số lượng hoặc xóa lựa chọn trước khi xác nhận tổng. B-01 vẫn lập được đơn chỉ có vé. | B-01, B-03, EP-COMBO · AC-01–04 |
| FR-02 | Core xác định rạp từ suất của B-01. Combo có thể chọn phải có tên, thành phần và giá hiện hành theo M-08, đang được cung cấp tại rạp theo M-09 và có ca nhận xác minh được theo ngày chiếu. Khách xem được các thông tin này, gồm ca qua 0 giờ và cách nhận toàn bộ combo của đơn một lần sau mua. | BR-13, BR-23, Q53–Q56 · AC-01–02, AC-08 |
| FR-03 | Core kiểm lại combo, rạp, số lượng và nội dung đang được xác nhận trước khi B-01 lập đơn. Mỗi dòng combo được chọn có số lượng nguyên dương. Bỏ dòng đồng nghĩa không mua phần đó. Core tính tiền dòng theo đơn giá × số lượng, trả chi tiết combo để B-01 đưa vào tổng và áp dụng quy tắc phân bổ hiện có khi có ưu đãi. Các kênh trình bày kết quả Core. | B-01, B-03, BR-20, BR-23 · AC-02–04, AC-07 |
| FR-04 | Khi giá hoặc khả năng cung cấp thay đổi trước khi chấp nhận xác nhận lập đơn, Core từ chối nội dung cũ ngay cả khi tổng bằng nhau. Khách thấy lý do, dòng cần chọn lại và lựa chọn tự bỏ hoặc chọn lại. Kênh không tự thay, xóa hay áp giá mới. Khách xem tổng mới do Core tính và xác nhận lại qua B-01. Yêu cầu cũ không để lại đơn hay lượt giữ ghế mới. | B-01, B-03, BR-17 · AC-05–06 |
| FR-05 | Khi chưa xác minh được dữ liệu combo, khách được báo rõ và có thể thử lại hoặc chủ động đi tiếp với lựa chọn chỉ vé. Core không xác nhận nội dung còn chứa combo chưa kiểm được. B-01 vẫn phải kiểm đủ điều kiện của đơn chỉ vé. | Constitution I, B-01, B-03 · AC-04, AC-08 |
| FR-06 | Đơn chờ lưu căn cứ đã chốt theo đơn/rạp/suất gồm combo, tên/thành phần, số lượng, đơn giá, khoản giảm được phân bổ nếu có, số tiền theo dòng và thông tin ca nhận gắn ngày chiếu. Chỉ sau khi mua được Core xác nhận, kể cả tổng 0đ theo B-06, dữ liệu đã mua mới là đầu vào xác minh quyền nhận của O-04 và xử lý sự cố của O-07. Thay đổi danh mục/cung cấp không hồi tố dữ liệu đã mua. | BR-13, BR-20–21, BR-23–24, Q54–Q56, Q73 · AC-02, AC-09, SC-04 |

### Non-functional Requirements

- Áp dụng [NFR-COR-01](../nfr/recovery-and-correctness.md) ở ranh giới xác nhận B-01. Kiểm giá hoặc tình trạng cung cấp đổi ngay trước lúc xác nhận và yêu cầu xác nhận gửi lặp. Không để lại hold/đơn một phần hoặc lập thêm đơn vì gửi lại.
- Áp dụng [NFR-ACC-01](../nfr/accessibility.md) cho các kênh giao diện trong phạm vi nghiệm thu. Khách phải đọc được danh sách, giá, ca nhận, lý do lỗi, chỉnh số lượng và bỏ qua bằng phương thức tiếp cận phù hợp từng nền tảng. Trạng thái và lỗi có thông tin ngoài màu sắc.
- Trong Buaa, kênh hiển thị lựa chọn và giá đã được Core kiểm tra. Thực thi xác nhận theo [hiến pháp](../../../.specify/memory/constitution.md) và [đặc tả đặt vé trong chat](../conversational-booking.md), với xác nhận nội dung của khách và danh tính của khách. B-03 không xác nhận đã mua hoặc đã có vé.

### Key Entities

- **Combo** là mục danh mục chuỗi của M-08, gồm định danh, tên, thành phần và đơn giá.
- **Cung cấp tại rạp** là trạng thái M-09 theo từng combo và rạp. **Ca phục vụ** là khoảng nhận tại rạp gắn với ngày chiếu, có thể kết thúc ngày kế tiếp.
- **Dòng combo** là lựa chọn theo số lượng trong báo giá B-01. Khi lập đơn, dòng đã xác nhận cùng thông tin ca nhận là căn cứ chờ mua. Sau xác nhận mua, căn cứ đã mua mang thông tin tiền thực trả phục vụ giao và xử lý sự cố.

## Success Criteria

### Measurable Outcomes

- **SC-01.** Mọi ca hợp lệ trong bộ nghiệm thu cho đơn không có combo, có một loại combo và có nhiều loại đều cho tổng bằng các dòng Core tính theo quy tắc B-01, đến từng đồng.
- **SC-02.** Có 0 combo sai rạp hoặc không xác minh được xuất hiện như lựa chọn có thể xác nhận. Mỗi ca đổi giá hoặc ngừng cung cấp trước xác nhận đều có lý do, dòng ảnh hưởng và đường chọn lại. Có 0 đơn và lượt giữ ghế mới từ nội dung cũ bị từ chối.
- **SC-03.** Trong mọi ca bỏ qua, xóa hết hoặc rạp không cung cấp combo, khách vẫn lập được đơn chỉ vé nếu B-01 hợp lệ. Trong ca không truy vấn được, khách phân biệt được lỗi với danh sách rỗng và thấy đường thử lại hoặc bỏ qua.
- **SC-04.** Đối chiếu hai mẫu ca trong ngày và ca qua 0 giờ. Cả hai đều giữ đúng rạp, ngày chiếu, khoảng nhận và từng dòng đã xác nhận. Mỗi mẫu trước khi mua có 0 quyền giao combo. Sau khi mua, thay đổi giá hoặc tắt cung cấp không đổi dữ liệu đã mua dùng cho O-04/O-07.

## Assumptions

| Nguồn sở hữu | Phần B-03 sử dụng hoặc bàn giao |
| --- | --- |
| [B-01 và bảng quan hệ](../../03-product/use-cases.md#5-kiểm-tra-quan-hệ-uml) | B-01 sở hữu ngữ cảnh suất/rạp, báo giá và xác nhận toàn đơn, giữ ghế, đơn chờ và ranh giới bàn giao mua. B-03 đưa lựa chọn combo hợp lệ và chi tiết giá vào cùng luồng. Hợp đồng chi tiết và hòa giải bản B-01 phải chốt ở Plan. |
| [M-08](../../03-product/use-case-descriptions.md#m-08--quản-lý-danh-mục-và-giá-combo) · [M-09](../../03-product/use-case-descriptions.md#m-09--bậttắt-cung-cấp-combo-tại-rạp) | B-03 tiêu thụ danh mục/giá chuỗi và trạng thái cung cấp từng rạp trong [module Combo của Cinema Core](../004-service-decomposition/decisions.md#quyết-định-đã-duyệt-combo-trong-cinema-core). Quản trị danh mục, bật/tắt và cấu hình ca là phụ thuộc đầu vào. Quản lý tồn kho vật lý nằm ngoài B-03. |
| [O-04](../../03-product/use-case-descriptions.md#o-04--xác-nhận-giao-combo) · [O-07](../../03-product/use-case-descriptions.md#o-07--xử-lý-sự-cố-giao-combo) | Sau khi Core xác nhận mua, O-04 dùng quyền nhận toàn bộ đơn một lần trong ca. O-07 xử lý thiếu hàng, giao nhầm, thay thế, giao bù và chênh lệch. Quy trình quầy, xác minh người nhận, hủy/hoàn, thu thêm và các chính sách còn mở ở OPEN-07 thuộc các use case tương ứng. |
| [Thiết kế dữ liệu Core](../005-data-design/databases/cinema-core.md) · [Mô hình sản phẩm](../../03-product/use-cases.md) | Kiểm chiếu thiết kế cung cấp theo rạp, giá đã chốt và ca. Plan làm rõ hợp đồng và cấu trúc cần có dựa trên thiết kế, gồm nguồn dữ liệu ca gắn suất/ngày và cách kiểm bằng dữ liệu thử. Spec không dùng danh mục, hẹn giờ hoặc giới hạn số lượng của bản mô phỏng làm chính sách sản phẩm. |

Phạm vi nghiệp vụ là combo. B-04 sở hữu voucher và quy tắc ưu đãi hiện hành được áp dụng trong tổng B-01. Thứ tự giao Web, Mobile và Buaa, nguồn dữ liệu tích hợp và bằng chứng cho từng kênh sẽ được xác định ở Plan theo phụ thuộc B-01.
