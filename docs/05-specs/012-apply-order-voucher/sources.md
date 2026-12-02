# Nguồn và ranh giới đặc tả B-04

Tài liệu đi kèm [đặc tả B-04](spec.md). Nguồn cùng nhánh dùng đường dẫn tương đối để reviewer có thể đọc tại SHA của gate. Hai đặc tả đang làm trên nhánh khác dùng liên kết bất biến theo SHA.

## Nguồn quyết định

| Nguồn sở hữu | Nội dung dùng trong B-04 |
| --- | --- |
| [Mô hình sản phẩm](../../03-product/use-cases.md) và [mô tả use case](../../03-product/use-case-descriptions.md) | B-04 extend B-01 tại EP-VOUCHER. BR-20/Q74–Q78/Q81/Q171 chi phối số mã, thứ tự, phân bổ, tiền thực trả. BR-21/Q77/Q121 chi phối đơn 0đ. BR-22/Q79–Q87/Q109 chi phối khôi phục/cấp bù. BR-28/Q99/Q107/Q110–Q113 chi phối voucher đổi điểm, quyền và thu hồi. OPEN-02 theo dõi bằng chứng thuật toán, lượt và tích hợp. OPEN-03 giữ giới hạn thu/hoàn khoản dương nhỏ. |
| [B04-Q1/Q2](spec.md#clarifications) | Chủ sản phẩm chốt ngày 2026-12-02 trong trao đổi B-04. Core chọn cố định và trình phân bổ khi các phương án đồng hạng. Mã giảm 0đ không chiếm lượt. Chỉ phần có phân bổ voucher dương được xét là phần hưởng khi hủy. |
| [Constitution](../../../.specify/memory/constitution.md), [thiết kế bảy service](../004-service-decomposition/spec.md), [quyết định kiến trúc](../004-service-decomposition/decisions.md) và [đặc tả đặt vé qua chat](../conversational-booking.md) | Core quyết giá, lượt và xác nhận mua. Modules Ưu đãi/Voucher, Hội viên, Combo và Đơn hàng/Thanh toán có chủ sở hữu dữ liệu riêng trong Core, phối hợp giao dịch cục bộ ngắn. App/BFF thi hành sau xác nhận gắn đúng phiên bản. Kênh xác minh kết quả Core trước khi báo thành công. |
| [Thiết kế dữ liệu tổng thể](../005-data-design/spec.md) và [database Cinema Core](../005-data-design/databases/cinema-core.md) | Mốc đối chiếu phần tiền VND, bản phân bổ vé/combo, lượt voucher và phục hồi theo lượt gốc, chống lặp, xác nhận 0đ và hủy. Các chênh lệch cần Plan hòa giải ở cuối tài liệu này. |
| [NFR](../nfr/README.md) và [miền giao dịch](../domain-context.md) | COR/DUR cho cạnh tranh, retry và restart. SEC/PRIV cho danh tính, quyền, audit và log chẩn đoán. ACC/REL/PERF theo các kênh và luồng B-01. Ngưỡng thuộc nguồn NFR. |
| [Thuật ngữ](../../../GLOSSARY.md) | Giữ nghĩa của voucher, voucher đổi điểm, voucher cấp bù và tiền thực trả. |

## Ranh giới với B-01 và B-03

| Mốc đối chiếu trên GitHub | Ranh giới dùng cho B-04 |
| --- | --- |
| [B-01 #31](https://github.com/NhiBuaa/movie-booking-agent/pull/31) · [Spec](https://github.com/NhiBuaa/movie-booking-agent/blob/43926e900198b4c69e11cceabd624ffd2c72541f/docs/05-specs/010-booking-order/spec.md) · [Nguồn](https://github.com/NhiBuaa/movie-booking-agent/blob/43926e900198b4c69e11cceabd624ffd2c72541f/docs/05-specs/010-booking-order/sources.md) · `43926e900198b4c69e11cceabd624ffd2c72541f` | B-01 sở hữu báo giá/xác nhận/lập và sửa đơn, giữ ghế, khóa cạnh tranh và bàn giao mua. B01-Q1–Q3 và R1–R6 làm rõ giữ giá, tính lại khi sửa, thời điểm dành lượt, lựa chọn ưu đãi và thứ tự chia đồng. Đặc biệt FR-11/13/15/16 và AC-19…AC-22, AC-28…AC-36 là mốc so khớp. Dùng phần quyết định được ghi trong spec ở SHA này. |
| [B-03 #29](https://github.com/NhiBuaa/movie-booking-agent/pull/29) · [Spec](https://github.com/NhiBuaa/movie-booking-agent/blob/a64214ef7a37aa327d5f13854de0e1e72db473cb/docs/05-specs/011-add-order-combos/spec.md) · `a64214ef7a37aa327d5f13854de0e1e72db473cb` | B-03 sở hữu lựa chọn, giá gốc/số lượng, thành phần và ca nhận của dòng combo. B-04 nhận dòng combo qua B-01 và dùng cùng phân bổ. Chưa chốt cách xử lý khi nội dung/ca nhận đổi *sau* lập đơn mà combo vẫn bán. Áp B-03 với nội dung trước lập và với combo đã ngừng bán, giữ điểm mở sau lập ở B-01/B-03. |

Hai PR đối chiếu là Draft tại thời điểm lấy nguồn. Đối chiếu lại trước khi chốt hợp đồng Plan nếu upstream đổi. B-04 chỉ ghi trong `012-apply-order-voucher/`. B-01 #31 đang sửa mô hình, mô tả use case và chỉ mục `docs/05-specs/README.md`. Đầu mục dùng chung và các file của B-01/B-03 nằm ngoài diff B-04. Đường tra cứu B-04 của gate là PR và thư mục feature.

## Đối chiếu thiết kế và hiện trạng

- Thiết kế dữ liệu Core §4.8 có voucher, lượt, phân bổ và hồ sơ khôi phục. Cần Plan mô tả riêng quyền **dành trước khi mua**, mốc bàn giao, định danh lần dùng và ràng buộc cạnh tranh theo B01-Q3/R6. Cờ/trạng thái đã dùng trong thiết kế chưa đủ mô tả quyền dành. Kiểm cả khóa phạm vi/chủ, điều kiện cấp đúng, giới hạn dùng và kết hợp chương trình.
- Thiết kế dữ liệu Core §5 mục 3 mô tả snapshot bất biến tại tạo đơn. B-01 cho sửa đơn chờ có phiên bản. Plan cần hòa giải bằng căn cứ của từng phiên bản và bản bất biến dùng khi mua/hủy, giữ nguyên giá chốt cho bản chưa sửa. Với nhánh 0đ, đối chiếu §6.1 các mốc hold và đường hủy, cùng BR-21/B01-Q3.
- Tại nền `171ee8c516bd31ec621fe2a70575630577d3ccce`, [kiểu đơn hiện có](../../../packages/contracts/src/orders/types.ts) có `voucherCode`, giảm tổng và thông tin voucher, chưa mô tả xác nhận phiên bản, phân bổ theo dòng hay quyền dành ở ranh giới đó. [Mã Core](../../../services/cinema-core/src) tại nền không có module hay handler B-04. Các file kiểu, mô phỏng và thiết kế chỉ làm nguồn đối chiếu, chưa chứng minh hành vi tích hợp.
- B-05/B-06 tự chịu trách nhiệm kết quả mua. R-02/R-07 xác định phần được hủy, dùng phân bổ gốc để chuyển nghĩa vụ dương sang R-03 và xử lý voucher theo BR-22. M-02 sở hữu chính sách công bố. L-02 sở hữu trừ điểm/cấp voucher, gồm thứ tự dùng lô điểm và cấp một lần. B-04 dùng đầu ra của hai nghiệp vụ này trong tính giá.
