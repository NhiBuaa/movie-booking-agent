# Hợp đồng B-04 — voucher trong báo giá và lệnh mua

Cinema Core sở hữu hợp đồng này theo Constitution I–III. Đây là delta cho [hợp đồng B-01](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/contracts/booking.md) và [dòng combo B-03](https://github.com/NhiBuaa/movie-booking-agent/blob/1f7687237c82fa265d662ce437f5ec8a2a3832bb/docs/05-specs/011-add-order-combos/contracts/combo.md). B-01 sở hữu tên route, phong bì dữ liệu, xác nhận và lỗi chung. Thống nhất phần mở rộng schema cùng chủ B-01. Mã bên dưới chỉ tên trường logic hoặc lỗi hiện có của thiết kế B-01.

## Điểm vào và xác nhận

| Điểm vào B-01 | Đầu vào và kết quả của B-04 |
| --- | --- |
| `POST /api/v1/booking/showtimes/{showtimeId}/quotes` | B-01 nhận suất, ghế và combo, tùy chọn một `voucherCode`. Core tính phương án trên toàn đơn và trả nội dung quote hoặc lý do mã không áp được. Báo giá CREATE chưa có hold/lượt. |
| `POST /api/v1/booking/orders/{orderId}/quotes` | Chủ có quyền sửa, `baseRevision`, combo đích và lựa chọn voucher đích. B-01 lấy ghế/suất/hold từ đơn. Lựa chọn đích phân biệt giữ mã hiện hành qua ref thuộc phiên bản, bỏ mã, hoặc chọn mã mới. Giữ mã vẫn kiểm lại quyền/điều kiện. Mọi phương án REVISE rà toàn đơn và không vượt hạn hold gốc. |
| `POST /api/v1/booking/orders` và `POST /api/v1/booking/orders/{orderId}/revision` | Tái dùng `operationId`, `confirmationId`, `quoteId`, `quoteVersion` và nội dung xác nhận B-01, thêm `baseRevision` cho sửa. Dữ liệu voucher và tiền lấy từ quote Core. Core kiểm lại nội dung và quyền, ghi phiên bản/lượt hoặc từ chối toàn bộ như [mô hình](../data-model.md). |
| `POST /api/v1/booking/orders/{orderId}/release` và đường tra cứu đơn/lệnh | B-08 trả quyền còn dành đúng một lần hoặc trả trạng thái đã hết. Kênh thấy ref/phiên bản và trạng thái theo quyền. Sau mất phản hồi, tra `GET /api/v1/booking/operations/{type}/{operationId}`, rồi thử lại cùng cặp ID và đúng nội dung khi hợp đồng B-01 cho phép. |

Xác nhận bao phủ nội dung khách thấy, gồm đúng người, thao tác, suất/ghế, dòng và nội dung combo, lựa chọn voucher, giảm theo nguồn, phân bổ từng dòng, tổng và phiên bản. Dữ liệu nội bộ có dấu kiểm nguồn riêng. Quote không có quyền tự mua, thay đổi quan trọng cần quote phù hợp và xác nhận mới dù tổng giữ nguyên. Một quote tiêu thụ thành công một lần. Khi lệnh bị từ chối dứt khoát, dùng quyền xin xác nhận mới trên quote còn đúng và còn hiệu lực theo B-01. Kênh không gửi tổng tiền hoặc phân bổ để Core tin cậy.

## Dữ liệu trao đổi

| Thành phần | Trường và ngữ nghĩa |
| --- | --- |
| Giá dòng trong `QuoteView/OrderView` của B-01 | ID dòng hoặc ref đơn vị giá, loại dòng, ghế/cặp hoặc `comboId` và số lượng từ B-01/B-03, `originalVnd`, `automaticDiscountVnd`, `voucherDiscountVnd`, `payableVnd`. Danh sách khoản giảm gắn nguồn và nhãn được phép hiển thị. Khoản không hưởng thể hiện 0đ ở nguồn tương ứng. |
| Tổng và lựa chọn | Tổng giá gốc, giảm theo nguồn và tổng trả. Voucher chỉ hiện là áp dụng khi giảm dương và có phương án hợp lệ. Dùng ref/nhãn được phép thay mã thô trong kết quả. Trạng thái nêu rõ điều kiện, xung đột hoặc mã không tạo giảm. Nhánh bỏ mã rẻ hơn có giá và phân bổ riêng với ref quote riêng để khách chủ động chọn/xác nhận. |
| Trạng thái lượt | Chỉ hiển thị cho chủ đủ quyền, gồm ref tối thiểu, tình trạng chưa dành/đang dành/đang bàn giao/đã dùng hoặc mất hiệu lực và thời gian Core tương ứng. Khi quyền mất hiệu lực, vẫn có thể đọc bản chốt hợp lệ về mặt lịch sử. Không dùng bản trả cũ làm chứng cứ quyền đang có. |
| Quy ước | Tiền là chuỗi VND không dấu, nguyên, có giới hạn của B-01. Instant RFC 3339 UTC, đối chiếu `serverTime`. Tất cả kênh hiển thị đúng dữ liệu Core, dùng trạng thái và lý do có thể đọc qua trợ năng. |

## Từ chối và phục hồi

- B-01 `VOUCHER_UNAVAILABLE` hoặc kết quả đánh giá báo giá cùng ngữ nghĩa: nhóm chung cho mã sai và mã ngoài quyền, không tiết lộ tồn tại/chủ/hạn. Với chủ thể có quyền biết, phân biệt chưa hiệu lực, hết hạn, đã dùng/hết lượt, bị thu hồi, chưa đạt ngưỡng/phạm vi/kết hợp hoặc giảm 0đ. Nêu cách chủ động bỏ/đổi nếu có thể. Khoản không dùng mã chỉ là lựa chọn Core báo riêng khi phù hợp với quy tắc B-04.
- Dùng `QUOTE_STALE`, `ORDER_REVISION_CHANGED`, `PURCHASE_LOCKED` hoặc `HOLD_EXPIRED` của B-01 cho điều kiện tương ứng. Nếu mất lượt mới khi sửa, giữ đơn/bản giá và lượt cũ còn hợp lệ. Nếu B-03 phát hiện điều kiện bán/nội dung/ca không khớp, dùng kết quả theo hợp đồng B-03 đã hòa giải với B-01. Không tự chọn combo hoặc mã thay khách.
- Lỗi nguồn/tìm nghiệm chưa hoàn tất dùng `BOOKING_TEMPORARILY_UNAVAILABLE`, tách từ chối nghiệp vụ. Khi thao tác ghi có thể đã commit, ưu tiên lookup outcome gốc. BFF/Gateway kiểm phiên/origin theo kênh và trả `private, no-store` cho dữ liệu chủ thể. Core kiểm quyền hiện hành. Mã thô chỉ truyền trên đường nhập có quyền tới Core, không đưa vào log/audit, URL, dữ liệu trả về hoặc ngữ cảnh Buaa.

## Bàn giao nội bộ Core

| Biên | Yêu cầu liên kết và kết quả |
| --- | --- |
| Ưu đãi/Voucher → B-01 | Cùng ngữ cảnh được Core kiểm, dòng giá/phiên bản nguồn, quyết định giá, ngưỡng, tập hưởng, lý do và phân bổ. B-01 gọi nghiệp vụ dành/đổi/bỏ trong transaction cha. Đổi mã nhận đúng đơn/revision/hold và quyền cũ từ Core, rồi áp [sức chứa sau chuyển đổi](../data-model.md#sức-chứa-sau-chuyển-đổi) theo phạm vi nguồn, mã và chủ. Từ chối giữ bản chốt và quyền cũ còn hiệu lực. |
| B-01 → B-05 | `orderId`, `expectedRevision`, `expectedPurchaseGeneration`, xác nhận mua và `operationId`. Bản chốt bên trong Core mang số phải trả, hold, phạm vi ghế, ref lượt nếu có. Khoản dương thêm phương thức thu, 0đ có xác nhận riêng và không nhận phương thức thu. Một thao tác hợp lệ mỗi generation, yêu cầu sau tra ref theo quyền. |
| B-05 → B-06 | Thao tác đúng nhánh và phiên bản. Khoản dương giữ quyền đã bàn giao qua chưa rõ và dùng căn cứ thu đã xác thực. 0đ dùng ref nội bộ, kiểm lại hiệu lực ở lúc ghi. Mọi thao tác đã bắt đầu có voucher giữ liên kết bền tới đúng `voucherId`, kể cả sau khi quyền dành hết hạn hoặc được dọn. Tạo, đổi trạng thái, chốt và phục hồi thao tác dùng cùng khóa nguồn quyền voucher. B-06 chỉ ghi dùng voucher khi chốt mua và trả kết quả Core mà kênh có thể xác minh. Với thu dương mất ghế, chuyển nghĩa vụ độc lập sang R-03 đúng khoản thu đã xác minh. |
| B-06 → R-02/R-07 | Bản chốt mua bất biến, ID dòng/ghế gốc/cặp/combo, khoản thực trả, phân bổ từ voucher, ID lượt gốc và điều kiện áp gốc. R-02/R-07 gửi quyết định hủy, phạm vi quyền đã vô hiệu và căn cứ sử dụng/ngoại lệ. Ưu đãi/Voucher trả kết quả khôi phục duy nhất hoặc cấp bù khi đủ điều kiện. Chỉ R-03 thực hiện hoàn tiền có nghĩa vụ dương. |
| M-02/M-10, L-02, L-09/L-10 | Dùng bản công bố và quyền đã cấp đúng, hoặc kết quả sửa sai/cấp bù hợp lệ. Q107 chỉ thực thi khi Core xác minh dưới khóa chung rằng không còn bất kỳ thao tác mua đang xử lý/chưa rõ gắn đúng voucher và các điều kiện khác đạt. Hoãn thu hồi không có tác dụng phụ lên lượt hoặc điểm. Thử lại quyết định đã thực thi trả kết quả gốc. L-10 giữ quyền sửa sai và bàn giao Q105/Q108. Dùng lại/khôi phục không tự trừ/hoàn điểm. |

Web/Mobile đọc schema Zod 4 do Core sở hữu tại `packages/contracts`, cùng quy trình ADR-0014 cho phần Buaa cần JSON Schema/Pydantic. Buaa nhận đề xuất đã lọc, app/BFF gửi lệnh dưới danh tính khách sau xác nhận. Kênh xác minh kết quả Core trước khi báo mua hoặc phát vé. [ADR-0014](../../../06-decisions/0014-zod-json-schema-and-pydantic-contracts.md) · [Constitution](../../../../.specify/memory/constitution.md)
