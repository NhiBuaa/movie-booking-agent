# Feature Specification — B-03 Thêm combo vào đơn

- **Phiên bản** v0.1.1 · **Trạng thái** Dự thảo · **Ngày tạo** 2026-12-02
- **Nhánh** `feat/add-order-combos`
- **Đầu vào** Yêu cầu B-03 của chủ sản phẩm và [mô tả use case B-03](../../03-product/use-case-descriptions.md#b-03--thêm-combo-vào-đơn).

## User Scenarios & Testing

Khách hàng đang lập đơn B-01 cho một suất chiếu. B-03 mở rộng tại **EP-COMBO**, trước khi khách xác nhận tổng giá. Các điều kiện lập đơn, giữ ghế và quyền của chủ đơn đến từ B-01. An toàn giao dịch và thẩm quyền kiểm tra giá áp dụng cho mọi kênh B-01 hỗ trợ.

### US1 — Xem và chọn combo tại rạp của suất (P1)

Khách xem được phần sẽ mua và khi nào có thể nhận. Có thể nghiệm thu với một suất đang bán và không cần dùng mã voucher.

| Mã | Điều kiện và thao tác | Kết quả mong đợi |
| --- | --- | --- |
| AC-01 | Suất thuộc rạp A. Có một combo còn hoạt động toàn chuỗi, rạp A bật và có ca phục vụ cho ngày chiếu. Thử riêng combo chỉ bán ở B, combo chuỗi đã ngừng hoạt động dù A vẫn bật và combo không có ca cho suất/ngày này. | Chỉ combo đáp ứng đủ điều kiện mới có thể chọn. Core xác định rạp và ngày từ suất B-01. Khách xem tên, thành phần, đơn giá và khoảng nhận. Ca qua 0 giờ hiển thị rõ ngày kết thúc. |
| AC-02 | Khách chọn hai phần của combo 50.000đ. Vé có giá 100.000đ và đơn thử không có ưu đãi. | Core báo tiền dòng combo 100.000đ và tổng đơn 200.000đ. Khi khách xác nhận đúng nội dung còn hiệu lực và B-01 lập đơn thành công, đơn gốc ghi hai phần theo giá đã xác nhận và combo vẫn ở trạng thái chưa mua. |
| AC-03 | Khách chọn hai phần loại A giá 35.000đ và một phần loại B giá 20.000đ, rồi bỏ loại B. Vé giá 100.000đ và đơn thử không có ưu đãi. | Core trả hai dòng 70.000đ và 20.000đ với tổng 190.000đ. Sau khi bỏ B, chỉ còn dòng A và tổng 170.000đ. |
| AC-04 | Khách bỏ qua EP-COMBO, bỏ hết combo đã chọn, hoặc Core xác nhận rạp chưa có combo khả dụng. | Khách có thể xem và xác nhận đơn chỉ có vé theo B-01. Tổng do Core trả về không chứa dòng hoặc tiền combo. |

### US2 — Xem lại khi lựa chọn thay đổi (P1)

Khách quyết định có tiếp tục mua combo sau khi điều kiện thay đổi. Có thể nghiệm thu bằng cách thay đổi riêng giá, thành phần, ca phục vụ hoặc trạng thái danh mục/cung cấp giữa lúc khách xem báo giá và lúc Core nhận xác nhận lập đơn.

| Mã | Điều kiện và thao tác | Kết quả mong đợi |
| --- | --- | --- |
| AC-05 | Giá của một combo đã chọn thay đổi trước lúc Core chấp nhận xác nhận, kể cả khi tổng cuối bằng tổng cũ vì một khoản giảm khác. | Core từ chối nội dung cũ và khách được báo dòng bị ảnh hưởng. Khách có thể chọn lại theo thông tin hiện hành hoặc bỏ dòng đó. Khách cũng có thể chủ động chọn lại cùng combo theo giá mới. Sau đó khách xác nhận tổng mới. Xác nhận cũ không tạo đơn hoặc lượt giữ ghế. |
| AC-06 | Combo trong báo giá bị tắt ở rạp của suất, dù vẫn bán ở rạp khác. Khách xác nhận báo giá cũ. | Core từ chối nội dung cũ, chỉ rõ combo không còn cung cấp tại rạp. Khách tự bỏ hoặc chọn lại trong danh sách hợp lệ. B-01 chỉ nhận xác nhận mới sau khi Core tính lại các dòng và tổng. Xác nhận cũ tạo 0 đơn và 0 lượt giữ ghế mới. |
| AC-07 | Kênh gửi số âm, số lẻ, combo thuộc rạp khác hoặc đơn giá do khách tự khai. | Core từ chối số lượng và combo không hợp lệ. Giá được tính từ dữ liệu Core. Giá tự khai không thể thay đổi dòng tiền hoặc thay cho nội dung Core đã xác minh. |
| AC-08 | Tạm thời không lấy hoặc không kiểm được dữ liệu combo từ Core. | Khách được biết dữ liệu chưa xác minh và có thể thử lại, hoặc chủ động bỏ combo. Nhánh chỉ vé tiếp tục khi Core vẫn xác minh được các phần B-01 cần. Lỗi tra cứu không được diễn giải thành rạp không bán combo. |
| AC-11 | M-08 đổi thành phần của combo đã chọn sau khi khách xem báo giá, chẳng hạn từ hai nước xuống một nước. Đơn giá, trạng thái cung cấp, ca và tổng tiền giữ nguyên. | Core từ chối nội dung cũ, chỉ rõ dòng và thành phần cần xem lại. Khách xem thành phần hiện hành rồi tự chọn giữ, bỏ hoặc thay combo và xác nhận nội dung mới. Xác nhận cũ tạo 0 đơn và 0 lượt giữ ghế mới. |
| AC-12 | Sau khi khách xem báo giá, ca nhận của suất đổi giờ kết thúc từ 00:30 sang 00:15 ngày kế tiếp. Combo vẫn có thể chọn, thành phần, đơn giá và tổng giữ nguyên. | Core từ chối nội dung cũ, chỉ rõ ca đã đổi và cho khách xem lại giờ/ngày nhận hiện hành. Khách quyết định lựa chọn theo ca mới và xác nhận lại. Xác nhận cũ tạo 0 đơn và 0 lượt giữ ghế mới. |
| AC-13 | Combo còn hợp lệ khi khách xem báo giá. M-08 ngừng hoạt động combo toàn chuỗi trước xác nhận. Rạp của suất vẫn bật cung cấp và ca nhận còn nguyên. | Core từ chối báo giá cũ, chỉ rõ combo không còn hoạt động trong danh mục chuỗi. Danh sách hiện hành không cho chọn combo đó. Khách tự bỏ hoặc chọn combo khác hợp lệ rồi xem và xác nhận báo giá mới. Xác nhận cũ tạo 0 đơn và 0 lượt giữ ghế mới. |

### US3 — Đối chiếu dòng tiền combo và bàn giao phần đã mua (P2)

Khách xem được khoản giảm và số tiền phải trả của từng phần trước khi xác nhận, sau đó có căn cứ về phần đã mua và thời gian nhận. Đối chiếu một đơn có combo và ưu đãi từ báo giá đến sau xác nhận mua của Core.

| Mã | Điều kiện và thao tác | Kết quả mong đợi |
| --- | --- | --- |
| AC-09 | Đơn có combo chờ mua. Sau khi Core xác nhận mua, đổi giá hoặc tắt cung cấp combo tại rạp. Đối chiếu cả ca đơn 0đ theo B-06. | Trước xác nhận mua, không có quyền nhận combo. Sau xác nhận mua, căn cứ bàn giao vẫn là số lượng, giá, giảm, tiền thực trả và ca của phần đã mua. Nếu rạp không cung cấp phần đã mua, dữ liệu đó được dùng cho O-07. |
| AC-10 | Vé 100.000đ và combo 50.000đ đều đủ điều kiện nhận cùng khoản giảm 30.000đ theo B-01/B-04. Đối chiếu báo giá, đơn chờ và dữ liệu khi Core xác nhận mua. | Khoản giảm của vé và combo lần lượt là 20.000đ và 10.000đ. Số tiền theo dòng là 80.000đ và 40.000đ, tổng 120.000đ. Đơn chờ lưu số phải trả đã xác nhận. Chỉ khi Core xác nhận mua với căn cứ này, 80.000đ và 40.000đ mới là tiền thực trả của từng dòng. |
| AC-14 | Hai dòng vé và một dòng combo đều 100.000đ, đủ điều kiện chia khoản giảm 10.000đ. Một combo khác giá 20.000đ nằm ngoài phạm vi. Dùng hai dòng vé có thứ tự xác định theo B-01 FR-09. | Theo thứ tự B-01, giảm 3.334đ cho vé đầu, 3.333đ cho vé sau, 3.333đ cho combo đủ điều kiện và 0đ cho combo ngoài phạm vi. Các dòng phải trả lần lượt 96.666đ, 96.667đ, 96.667đ và 20.000đ. Tổng 310.000đ, đủ 10.000đ tiền giảm và 0 dòng âm. |

### Edge Cases

- **Ca phục vụ qua 0 giờ.** Quyền nhận sau khi mua gắn với ca phục vụ của ngày chiếu. Đến 0 giờ không tự kết thúc ca.
- **Nhiều loại combo.** Core tính theo số lượng của từng loại. Nếu một dòng thay đổi, báo dòng đó và để khách quyết định. Nội dung đang xem lại chưa phải đơn xác nhận.
- **Đơn chờ mua, khách chưa sửa.** Trong hạn hold, B-01 giữ giá, khoản giảm, phân bổ và tổng đã xác nhận khi giá niêm yết hoặc mức ưu đãi tự động đổi. Nếu danh mục chuỗi hoặc rạp của suất tắt combo, Core chặn bắt đầu mua bằng đơn còn chứa combo đó. (B01-Q1/Q2/R1, B-01 AC-17/18.)
- **Đơn chờ mua, khách chủ động sửa.** Khi còn hạn và được phép sửa, khách tự bỏ/thay combo. Core báo giá lại toàn bộ đơn theo chính sách hiện hành, gồm cả giá vé và ưu đãi thay đổi, và kiểm lại điều kiện voucher theo B-01 FR-15. Khách xem phần thay đổi và xác nhận báo giá mới. Bản sửa hợp lệ giữ nguyên đơn, suất, ghế, hold và hạn gốc. Chỉ nội dung hiện hành có thể bắt đầu mua nếu đủ điều kiện B-05. (B01-Q1/Q2/R1, B-01 AC-18/21.)
- **Khóa sửa khi đã bắt đầu mua.** Core chặn sửa combo khi khoản thu đang xử lý, kết quả còn chưa rõ, đang chờ kết quả xác nhận nội bộ 0đ hoặc Core đã xác nhận mua. Core chỉ mở lại nếu đã xác minh lần thu thất bại/hủy dứt khoát hoặc xác nhận nội bộ 0đ bị từ chối dứt khoát, đơn chưa mua, không còn kết quả đang xử lý/chưa rõ, hold còn hạn gốc và khách đủ quyền. Core kiểm lại điều kiện voucher khi khách sửa theo B-01. (B01-R3, B-01 FR-11/15 và AC-28/29.)
- **Thay đổi sau mua.** Giá, thành phần, ca nhận hoặc cung cấp mới không ghi đè căn cứ của lần mua. Thiếu hàng của combo đã mua chuyển cho O-07.

## Requirements

### Functional Requirements

| Mã | Yêu cầu | Nguồn và ca nghiệm thu |
| --- | --- | --- |
| FR-01 | B-03 chỉ nhận lựa chọn trong ngữ cảnh B-01 của khách cho suất/rạp đã chọn. Khách có thể bỏ qua, thêm, đổi số lượng hoặc xóa lựa chọn trước khi xác nhận tổng. B-01 vẫn lập được đơn chỉ có vé. | B-01, B-03, EP-COMBO · AC-01–04 |
| FR-02 | Core xác định rạp và ngày chiếu từ suất hợp lệ của B-01. Một combo chỉ có thể chọn nếu đồng thời đang hoạt động trong danh mục chuỗi M-08, đang được cung cấp tại rạp của suất theo M-09 và có ca nhận xác minh được cho suất/ngày chiếu đó. Core kiểm tên, thành phần, đơn giá và khoảng nhận mà khách được xem, gồm ca qua 0 giờ và cách nhận toàn bộ combo của đơn một lần sau mua. | B-01 FR-07, BR-13, BR-23, Q53–Q56 · AC-01–02, AC-08, AC-13 |
| FR-03 | Trước khi B-01 lập đơn, Core kiểm lại đồng thời các điều kiện đủ để chọn ở FR-02 và số lượng của từng dòng. Số lượng phải là số nguyên dương. Bỏ dòng đồng nghĩa không mua phần đó. Core tính tiền gốc theo đơn giá × số lượng. Khi có ưu đãi hợp lệ, B-01 áp dụng BR-20 và quy tắc của B-04 cho khoản giảm phân bổ và số tiền phải trả đến từng đồng. Phần ngoài phạm vi nhận 0đ giảm. Các dòng và tổng bảo toàn số tiền sau làm tròn, mỗi dòng không âm và khoản giảm ở mỗi dòng không vượt giá trị đủ điều kiện. Kênh hiển thị căn cứ và tổng từ Core. | B-01 FR-07/09, B-04, BR-20, Q74/Q171 · AC-02–04, AC-07, AC-10, AC-13–14 |
| FR-04 | Khách xác nhận đúng nội dung B-01 đã được Core kiểm, gồm combo cụ thể, số lượng, thành phần, đơn giá, ca nhận theo rạp/suất/ngày và các dòng tiền của đơn. Trước khi lập đơn, Core từ chối xác nhận cũ nếu thành phần, ca nhận hoặc giá đã thay đổi, hoặc nếu combo không còn đủ điều kiện FR-02. Quy tắc áp dụng cả khi tổng bằng nhau. Core cho biết lý do và dòng bị ảnh hưởng để khách xem nội dung hiện hành, tự bỏ hoặc chọn lại và xác nhận mới. Kênh không tự thay, xóa hay áp giá mới. Xác nhận cũ bị từ chối tạo 0 đơn và 0 lượt giữ ghế mới. | Constitution II, B-01 FR-03/07, BR-17 · AC-05–06, AC-11–13 |
| FR-05 | Khi chưa xác minh được dữ liệu combo, khách được báo rõ và có thể thử lại hoặc chủ động đi tiếp với lựa chọn chỉ vé. Core không xác nhận nội dung còn chứa combo chưa kiểm được. B-01 vẫn phải kiểm đủ điều kiện của đơn chỉ vé. | Constitution I, B-01, B-03 · AC-04, AC-08 |
| FR-06 | Đơn chờ lưu căn cứ đã xác nhận theo đơn/rạp/suất gồm combo, tên/thành phần, số lượng, đơn giá, khoản giảm phân bổ, số phải trả từng dòng và ca nhận gắn ngày chiếu. Chỉ khi Core xác nhận mua hợp lệ, kể cả tổng 0đ theo B-06, dữ liệu đã mua mới mang căn cứ tiền thực trả đã xác nhận cho từng dòng để O-04 xác minh quyền nhận và O-07 xử lý sự cố. Thay đổi nguồn danh mục/cung cấp/ca không hồi tố căn cứ đã mua. | B-01 FR-09/10/11, B-04, BR-13, BR-20–21, BR-23–24, Q54–Q56, Q73–Q75 · AC-02, AC-09–10, SC-04 |

### Non-functional Requirements

- Áp dụng [NFR-COR-01](../nfr/recovery-and-correctness.md) ở ranh giới xác nhận B-01. Kiểm thay đổi giá, thành phần, ca hoặc khả năng cung cấp ngay trước lúc xác nhận và yêu cầu xác nhận gửi lặp. Không để lại hold/đơn một phần hoặc lập thêm đơn vì gửi lại.
- Áp dụng [NFR-ACC-01](../nfr/accessibility.md) cho các kênh giao diện trong phạm vi nghiệm thu. Khách phải đọc được danh sách, giá, ca nhận, lý do lỗi, chỉnh số lượng và bỏ qua bằng phương thức tiếp cận phù hợp từng nền tảng. Trạng thái và lỗi có thông tin ngoài màu sắc.
- Trong Buaa, kênh hiển thị lựa chọn và giá đã được Core kiểm tra. Thực thi xác nhận theo [hiến pháp](../../../.specify/memory/constitution.md) và [đặc tả đặt vé trong chat](../conversational-booking.md), với xác nhận nội dung của khách và danh tính của khách. B-03 không xác nhận đã mua hoặc đã có vé.

### Key Entities

- **Combo** là mục danh mục chuỗi của M-08, gồm định danh, tên, thành phần, đơn giá và trạng thái hoạt động của danh mục chuỗi.
- **Cung cấp tại rạp** là trạng thái M-09 theo từng combo và rạp. **Ca phục vụ** là khoảng nhận tại rạp gắn với ngày chiếu, có thể kết thúc ngày kế tiếp.
- **Dòng combo** là lựa chọn theo số lượng trong báo giá B-01. Khi lập đơn, dòng đã xác nhận cùng thông tin ca nhận là căn cứ chờ mua. Sau xác nhận mua, căn cứ đã mua mang thông tin tiền thực trả phục vụ giao và xử lý sự cố.

## Success Criteria

### Measurable Outcomes

- **SC-01.** Mọi ca hợp lệ cho đơn chỉ vé, một hoặc nhiều loại combo, có và không có ưu đãi, đều khớp khoản giảm và số phải trả từng dòng đến từng đồng. Tổng khớp tổng các dòng. Có 0 dòng âm và 0 khoản giảm phân cho phần không đủ điều kiện. Dữ liệu khi Core xác nhận mua khớp căn cứ tiền thực trả của từng dòng của bản đã mua.
- **SC-02.** Có 0 combo được Core chấp nhận để chọn khi không đủ hoặc chưa xác minh được điều kiện danh mục chuỗi, rạp, suất hay ca. Mỗi ca đổi thành phần, giá, ca nhận hoặc mất điều kiện trước xác nhận đều có lý do, dòng ảnh hưởng và đường xem lại, chọn lại, xác nhận mới, kể cả tổng giữ nguyên. Có 0 đơn và 0 lượt giữ ghế mới từ xác nhận cũ bị từ chối.
- **SC-03.** Trong mọi ca bỏ qua, xóa hết hoặc rạp không cung cấp combo, khách vẫn lập được đơn chỉ vé nếu B-01 hợp lệ. Trong ca không truy vấn được, khách phân biệt được lỗi với danh sách rỗng và thấy đường thử lại hoặc bỏ qua.
- **SC-04.** Đối chiếu hai mẫu ca trong ngày và ca qua 0 giờ. Cả hai đều giữ đúng rạp, ngày chiếu, khoảng nhận và từng dòng đã xác nhận. Mỗi mẫu trước khi mua có 0 quyền giao combo. Sau khi mua, thay đổi giá hoặc tắt cung cấp không đổi dữ liệu đã mua dùng cho O-04/O-07.

## Assumptions

| Nguồn sở hữu | Phần B-03 sử dụng hoặc bàn giao |
| --- | --- |
| [B-01 trong mô hình sản phẩm](../../03-product/use-cases.md#5-kiểm-tra-quan-hệ-uml) và [đặc tả B-01 v0.1.0 tại SHA đối chiếu](https://github.com/NhiBuaa/movie-booking-agent/blob/39413bc0a949843f22640c601d943951e938c19b/docs/05-specs/010-booking-order/spec.md#clarifications) | B-01 sở hữu ngữ cảnh, báo giá và xác nhận toàn đơn, giữ ghế, đơn chờ và bàn giao mua. B-03 đưa lựa chọn và chi tiết giá vào EP-COMBO. B01-Q1/Q2/R1/R3 là căn cứ cho hành vi đơn chờ ở Edge Cases. Đặc tả B-01 trên PR #31 đang ở trạng thái dự thảo tại mốc đối chiếu. Hợp đồng kỹ thuật và cách kiểm tích hợp thuộc Plan. |
| [M-08](../../03-product/use-case-descriptions.md#m-08--quản-lý-danh-mục-và-giá-combo) · [M-09](../../03-product/use-case-descriptions.md#m-09--bậttắt-cung-cấp-combo-tại-rạp) | B-03 tiêu thụ danh mục, giá, trạng thái hoạt động cấp chuỗi và trạng thái cung cấp từng rạp trong [module Combo của Cinema Core](../004-service-decomposition/decisions.md#quyết-định-đã-duyệt-combo-trong-cinema-core). Quản trị danh mục, bật/tắt và cấu hình ca là phụ thuộc đầu vào. Quản lý tồn kho vật lý nằm ngoài B-03. |
| [O-04](../../03-product/use-case-descriptions.md#o-04--xác-nhận-giao-combo) · [O-07](../../03-product/use-case-descriptions.md#o-07--xử-lý-sự-cố-giao-combo) | Sau khi Core xác nhận mua, O-04 dùng quyền nhận toàn bộ đơn một lần trong ca. O-07 xử lý thiếu hàng, giao nhầm, thay thế, giao bù và chênh lệch. Quy trình quầy, xác minh người nhận, hủy/hoàn, thu thêm và các chính sách còn mở ở OPEN-07 thuộc các use case tương ứng. |
| [Thiết kế dữ liệu Core](../005-data-design/databases/cinema-core.md) · [Mô hình sản phẩm](../../03-product/use-cases.md) | Kiểm chiếu thiết kế cung cấp theo rạp, giá đã chốt và ca. Plan làm rõ hợp đồng và cấu trúc cần có dựa trên thiết kế, gồm nguồn dữ liệu ca gắn suất/ngày và cách kiểm bằng dữ liệu thử. Spec không dùng danh mục, hẹn giờ hoặc giới hạn số lượng của bản mô phỏng làm chính sách sản phẩm. |

Phạm vi nghiệp vụ là combo. [B-04](../../03-product/use-case-descriptions.md#b-04--áp-dụng-voucher-vào-đơn) sở hữu voucher và quy tắc ưu đãi hiện hành được áp dụng trong tổng B-01. Thứ tự giao Web, Mobile và Buaa, nguồn dữ liệu tích hợp và bằng chứng cho từng kênh sẽ được xác định ở Plan theo phụ thuộc B-01.

**Quyết định còn mở của B-01.** Nếu thành phần hoặc ca nhận đã xác nhận của một đơn chờ đổi trong lúc combo vẫn đủ điều kiện bán, B-01 cần xác định Core giữ cam kết cũ để tiếp tục mua hay chặn bắt đầu mua cho đến khi khách xem và xác nhận lại. FR-04 điều chỉnh giai đoạn trước khi lập đơn. Các quyết định đã chốt về giá và ngừng cung cấp của đơn chờ vẫn áp dụng.
