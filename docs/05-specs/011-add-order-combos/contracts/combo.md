# Hợp đồng combo của B-03

Phần bổ sung cho [HTTP Core/BFF B-01](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/contracts/booking.md) của Draft PR #31. Tên trường/mã dưới đây dùng cho review Plan. Core sở hữu luật và schema Zod 4. Slice combo được ghép vào schema của thao tác cha theo [ADR-0014](../../../06-decisions/0014-zod-json-schema-and-pydantic-contracts.md).

## Điểm nối và phạm vi

| Bề mặt B-01/B-05 | Phần của B-03 |
| --- | --- |
| `GET /api/v1/booking/showtimes/{showtimeId}/snapshot` | Core dùng `BookingSnapshot` với `comboOffers[]` và `comboMenuVersion` theo B-01. B-03 đề xuất thêm `comboAvailability` để phân biệt rỗng với chưa xác minh. Dùng ID suất do Core kiểm để tra rạp, ngày và ca. |
| `POST /api/v1/booking/showtimes/{showtimeId}/quotes` | Nhận `combos` là danh sách ý định, có thể rỗng. Core kiểm lại, tính toàn đơn, trả dòng đã kiểm trong QuoteView. |
| `POST /api/v1/booking/orders/{orderId}/quotes` | Nhận combo đích đầy đủ cùng `baseRevision` và lựa chọn mã theo B-01. Chủ đủ quyền, đơn chưa bị khóa. Core lấy suất/ghế từ đơn và báo giá toàn đơn. |
| `POST /api/v1/booking/orders` và `POST /api/v1/booking/orders/{orderId}/revision` | Dùng `quoteId`, `quoteVersion`, `confirmationId` và `operationId` theo B-01. Khi lập/sửa thành công, Core tiêu thụ quote trong cùng commit. Đọc lại nguồn, giữ bất biến tiền, dùng giao dịch B-01. Bản sửa cần đúng `baseRevision`. |
| Báo đơn và tra thao tác B-01 | Đọc `OrderView` hiện hành hoặc `OperationView` cùng quyền. Dòng combo của bản chốt chưa mua chỉ có số phải trả. `holdExpiresAt` và `serverTime` đến từ Core. |
| Bắt đầu mua B-05 | Dùng cùng `orderId`, `expectedRevision`, `expectedPurchaseGeneration`, mã thao tác và xác nhận của bước mua. Core gọi kiểm B-03 **trước khi ghi bắt đầu mua** cho cả nhánh khoản dương và 0đ. |
| B-06 → O-04/O-07 | Chủ sở hữu đọc phiên bản đã mua và dữ liệu nhận/giá trị thực trả theo giao diện Core nội bộ. B-03 không có lệnh giao combo hoặc xử lý sự cố. |

BFF dùng allowlist theo hợp đồng B-01, map lỗi cùng ngữ nghĩa, áp `private, no-store` cho kết quả gắn chủ thể. App/BFF xác thực phiên và yêu cầu phát assertion theo đường server đã duyệt. Core kiểm quyền riêng, tình trạng phiên hiện hành và thu hồi ở điểm ghi. Các action sửa/khởi tạo 0đ cần chủ B-01/B-05 ghép vào chính sách quyền hiện hành, với ca thiếu quyền và thiếu bằng chứng phải bị chặn. Agent dùng dữ liệu đọc/đề xuất đã lọc, không nhận assertion, mã voucher thô hoặc lệnh ghi. App/BFF thực thi sau xác nhận của khách. Mọi kênh trình bày kết quả với nghĩa Core đã xác minh.

Giao thức [khóa nguồn](../data-model.md#giao-thức-khóa-nguồn) nằm trong transaction xác nhận lập đơn, xác nhận sửa và ghi bắt đầu mua của Core. Nếu tập neo suy từ báo giá/revision lệch với nguồn đã xác minh sau khóa, Core hoàn nguyên lần đánh giá và chỉ thử lại từ đầu dưới cùng mã khi yêu cầu vẫn hợp lệ theo B-01. BFF vẫn nhận kết quả theo hợp đồng cha: `QUOTE_STALE` cho báo giá cũ, `ORDER_REVISION_CHANGED` cho revision cũ, chi tiết cần xem lại cho phương án B, hoặc lỗi tạm thời/tra cứu nếu Core chưa xác minh được kết quả. BFF giữ nguyên danh tính, `confirmationId` và `operationId` khi tra cứu hoặc thử lại cùng xác nhận. Nếu đã gửi COMMIT mà chưa rõ kết quả, tra cứu trước mọi lần gửi lại. Hợp đồng không cấp thao tác khóa riêng cho kênh.

## Dữ liệu B-03 bổ sung

| Thành phần | Trường và ý nghĩa |
| --- | --- |
| `comboAvailability` | Giá trị `AVAILABLE` đi với `comboOffers[]` khác rỗng. `EMPTY` xác nhận không có lựa chọn hợp lệ. `UNVERIFIED` báo Core chưa xác minh được nguồn combo. Hai trạng thái sau không trả lựa chọn có thể xác nhận. Trạng thái UNVERIFIED không cấp lựa chọn có thể xác nhận. Khi snapshot Core không đọc được toàn bộ, dùng lỗi tạm thời chung của B-01. |
| `ComboOffer` | `comboId`, `name`, `components` gồm tên/số lượng/đơn vị do Core công bố, `unitDisplayPriceVnd` và `pickupWindow` gồm `shiftId`, `businessDate`, múi giờ IANA, mốc mở/đóng UTC. Rạp/suất ở snapshot cha. Trình ngày kết thúc nếu ca qua 0 giờ. |
| `ComboSelection` | `comboId` và `quantity` nguyên dương. `[]` là bỏ qua hoặc bỏ hết. Trùng ID, phân số, số âm, dòng với số lượng 0 hay vượt miền biểu diễn bị từ chối. Chọn chỉ chứa ý định. Core lấy giá, rạp, ca và quyền từ ngữ cảnh đã xác minh. |
| Dòng COMBO trong `QuoteView` / `OrderView` | Tham chiếu ID dòng theo báo giá/revision, ID combo, bản chụp tên/thành phần, số lượng, đơn giá, ca nhận, tổng gốc dòng, khoản giảm theo nguồn và số phải trả. Tiền VND là chuỗi số nguyên không dấu theo B-01. Đơn chờ dùng số phải trả đã chốt. |
| Lý do đổi trên dòng | Dùng phần chi tiết lỗi có kiểu của B-01 theo quyền của caller, gồm `comboId` và một hoặc nhiều lý do trong nhóm dưới. Chỉ trả giá/ca hiện hành nếu Core vừa xác minh và caller có quyền xem. Nếu chưa đủ thông tin, yêu cầu làm mới snapshot/báo giá. B-01/B-05 giữ quyền ưu tiên kiểm xác thực và quyền tài nguyên trước chi tiết lỗi. |

### Kết quả và cách phục hồi

| Tình huống | Kết quả đề xuất theo hợp đồng cha |
| --- | --- |
| Combo sai rạp, tắt chuỗi hoặc tắt để bán tại rạp | Bỏ khỏi snapshot có thẩm quyền. Nếu đã có trong lựa chọn, trả chi tiết `WRONG_CINEMA`, `CATALOG_INACTIVE` hoặc `CINEMA_UNAVAILABLE` tương ứng trong lỗi nghiệp vụ của B-01. Cho khách tự sửa và lấy báo giá mới. |
| Thành phần, ca hoặc giá đổi trước xác nhận lập/sửa | `409 QUOTE_STALE`, chi tiết `COMPONENTS_CHANGED`, `PICKUP_WINDOW_CHANGED` hoặc `PRICE_CHANGED`. Khoảng nhận đã xác minh nhưng không còn phù hợp có thể trả `PICKUP_WINDOW_UNAVAILABLE`. Trả lỗi cả khi tổng bằng nhau, trước khi ghi đơn/hold hoặc thay revision. |
| Thành phần/ca thay đổi trên đơn chờ, combo vẫn bán | B-05 trả lỗi nghiệp vụ 409 cần xem lại, đề xuất `COMBO_REVIEW_REQUIRED` cùng lý do theo dòng và ref đọc đơn. Không tự tạo báo giá sửa đã được chấp thuận, bản sửa hay thao tác mua. Khi khách chủ động giữ lựa chọn mới, đổi hoặc bỏ, B-01 lấy báo giá toàn đơn và chỉ áp sau xác nhận. |
| Chỉ giá/ưu đãi đổi trên đơn chờ chưa sửa | Không phát sinh lỗi thay đổi nội dung combo theo phương án B. B-05 kiểm các điều kiện còn lại và dùng giá, phân bổ và tổng đã chốt nếu vẫn hợp lệ. |
| Lỗi tra cứu combo hoặc nguồn chưa xác minh tại mốc ghi | Hiển thị trạng thái chưa xác minh. Nếu lệnh cần căn cứ combo để xác nhận thì dùng `503 BOOKING_TEMPORARILY_UNAVAILABLE` theo B-01. Cho khách thử lần đọc lại, hoặc chủ động chọn chỉ vé khi phần B-01 còn xác minh được. Không dùng giá dự phòng hoặc tiêu thụ lựa chọn chưa xác minh. |
| Mất phản hồi sau lệnh ghi hoặc tranh chấp | Dùng tra cứu B-01 trước khi thử lại. Cùng chủ thể/loại/mã/nội dung đã liên kết xác nhận trả kết quả gốc, gồm từ chối đã ghi. Một xác nhận chỉ gắn một lệnh. Quote đã tiêu thụ hoặc dùng mã khác cho xác nhận đã gắn xử lý theo B-01. Cùng phạm vi/mã khác nội dung trả `OPERATION_MISMATCH`. Mua cùng thế hệ cạnh tranh trỏ tới thao tác đã ghi theo quyền. Bản sửa thắng khiến xác nhận mua/sửa của revision cũ phải xem lại. |

BFF giữ ranh giới auth/ownership và các mã hết hạn, khóa mua, xung đột phiên bản của B-01. Trong UI, khi đổi lựa chọn, báo giá đang hiển thị không còn đủ để xác nhận. Bỏ phản hồi cũ đến lệch thứ tự và đợi báo giá Core tương ứng. Hiển thị lý do bằng chữ, chuyển focus tới vùng có lỗi phù hợp và giữ đường bỏ qua. Các nút mua chỉ phản ánh kết quả Core, cả khi chuyển giữa Web/Mobile/Buaa.

[Mô hình dữ liệu và các mốc ghi](../data-model.md) · [Kiểm chứng theo kịch bản](../quickstart.md)
