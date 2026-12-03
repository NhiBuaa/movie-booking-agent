# Hợp đồng đọc dành cho khách B-07

**Định dạng** Đề xuất HTTP/JSON cho [Plan](../plan.md), do Cinema Core sở hữu. Schema runtime dùng chung đặt trong `packages/contracts` ở giai đoạn được phép triển khai. [B-01](../../010-booking-order/contracts/booking.md) sở hữu payload mặc định và API giao dịch hiện có. Tên DTO dưới đây thuộc đề xuất thiết kế.

## Bề mặt và định danh

| Core | Kết quả thành công | Bề mặt khách và tương thích |
| --- | --- | --- |
| `GET /api/v1/booking/orders?limit&cursor` | `OrderHistoryPage` | Web BFF `GET /api/orders`, thêm phương thức GET song song với POST hiện có. Mobile Gateway dùng cùng hợp đồng đọc. |
| `GET /api/v1/booking/orders/{orderId}` | `OrderView` mặc định của B-01 | Giữ đường phục hồi của B-01 và payload mặc định, kể cả consumer kiểm schema nghiêm ngặt. B-07 không thay `active-hold` hay `operations`. |
| `GET /api/v1/booking/orders/{orderId}?view=customer-detail` | `CustomerOrderDetail` | Web BFF `GET /api/orders/{orderId}` và đường đọc Mobile tương ứng. Opt-in vào schema chi tiết, dùng chung resolver và `OrderView` cơ sở. |
| `GET /api/v1/booking/orders/{orderId}/ticket` | `TicketPresentationView` | Web BFF `GET /api/orders/{orderId}/ticket` và đường đọc Mobile tương ứng. S16 chỉ lấy QR khi cần hiển thị. S20 điều hướng bằng tham chiếu đơn. Với link S16 cũ, chỉ giải alias từ dữ liệu Core nếu có ánh xạ đáng tin và sau kiểm quyền; alias không ánh xạ dùng cùng kết quả không tìm thấy. |

Web BFF và Mobile Gateway lấy danh tính từ phiên đã xác thực để truyền theo đường xác thực nội bộ của kiến trúc. Core kiểm caller, tình trạng phiên/quyền còn căn cứ hiện hành và quyền chủ trước projection. `orderId` là định danh tra cứu, không cấp quyền. Email, QR, token đại diện gửi từ UI và cursor không thay quyền của phiên. Tài khoản chờ đóng vẫn được đọc đơn cũ đúng chủ theo BR-38. Điều kiện mua mới thuộc đường ghi.

## Dữ liệu phản hồi

| DTO | Trường và quy tắc |
| --- | --- |
| `OrderHistoryPage` | `items`, `nextCursor` hoặc `null`. Mỗi mục có `orderId`, `createdAt`, suất/phim/rạp/phòng và tóm tắt trạng thái đơn/tiền/phát hành, trạng thái vé/hủy–hoàn ở mức danh sách, tổng Core xác nhận và `readStamp`. QR, proof, thông tin liên hệ và hồ sơ chi tiết được giữ ngoài danh sách. |
| `CustomerOrderDetail` | `order` theo `OrderView` của B-01, `readStamp`, `purchase`, `issuance`, `seatEntitlements[]`, `seatChange` nếu đã biết, `comboEntitlement`, `presentationPurposes[]` và `refundSummary`. Chi tiết chỉ chứa dữ liệu đúng chủ cần xem. Thông tin tham chiếu thanh toán phục vụ B-01 được lọc theo phạm vi vốn có, dữ liệu mới không thêm mã cổng, ứng viên quyền khách khác hoặc QR. |
| `TicketPresentationView` | Cùng `orderId`, `readStamp`. Nhánh `PRESENTABLE` có `ticketRef`, QR chung nguyên gốc, evidence B-06, mục đích ghế/combo, mốc suất/địa điểm và thông tin ghế tối thiểu, mốc hết ca hoặc thiếu mốc có căn cứ. Nhánh `NOT_PRESENTABLE` có kết quả đã xác nhận (`NOT_ISSUED` hoặc `NO_REMAINING_ENTITLEMENT`) và dấu đọc, không có QR/evidence. Chủ vẫn đọc được lịch sử. Bằng chứng thiếu/sai với một vé Core tuyên bố đã phát hành, hoặc dữ liệu chưa đủ để kết luận, đi qua đường suy giảm bên dưới. |

- `purchase` phân biệt chờ thanh toán, đang xử lý, chưa rõ và kết quả dứt khoát theo B-05/B-06. Đơn 0đ chỉ xác nhận Core nội bộ. Giữ `holdStatus` riêng và giữ tóm tắt khoản thu muộn/đang hoàn khi có căn cứ. `issuance` tách kết quả phát hành khỏi kết quả tiền.
- `seatEntitlements` gắn từng ghế với trạng thái quyền hiện hành và lịch sử soát. Ghế chưa phát hành có thể xuất hiện trong dòng đơn/hold mà chưa có quyền vé. Giữ quan hệ ghế thay theo B-09, quyền ghế không đổi và các khoản tiền/ưu đãi/combo đã chốt. Thay ghế chưa rõ đứng riêng, không suy quy tắc luân chuyển QR của OPEN-05.
- `comboEntitlement` phân biệt không có, còn quyền, đã giao, hết ca, bị vô hiệu và nguồn chưa xác nhận. `presentationPurposes` phản ánh quyền có thể xuất trình Core đã xác nhận trong cùng lát cắt, kể cả chỉ còn combo. Mốc hết ca là instant có thẩm quyền, gắn ca qua 0 giờ. Ứng dụng không suy thời điểm kết thúc suất hay ca từ đồng hồ thiết bị.
- `refundSummary` phân biệt phần bị ảnh hưởng, hồ sơ hủy, kết quả hoàn và mốc cập nhật theo R-04. Số tiền VND và giờ theo [mô hình dữ liệu](../data-model.md). Giá trị chưa biết và số tiền 0đ có nghĩa khác nhau.
- Hợp đồng B-06 cung cấp định dạng chứng cứ, nguồn tin cậy, khóa xác minh và quy tắc thay thế/thu hồi. Phía tin cậy của Web/Gateway kiểm evidence, ràng buộc đúng đơn/lượt vé và payload QR trước khi cấp cho renderer. Mobile validate envelope, liên kết với phiên/chủ hiện hành và bằng chứng phát hành theo hợp đồng B-06 trước hiển thị hoặc ghi bản lưu. Khóa ký chỉ ở Core; cách xác minh không gửi khóa bí mật xuống client. B-07 không chọn QR rotation, thuật toán mới hoặc tái ký QR. Thiếu provider/evidence hợp lệ chặn đường trình QR.

## Phân trang lịch sử

- Mặc định 20 mục, giới hạn 1–50. Khóa sắp xếp `(createdAt, orderId)` giảm dần. Core kiểm cursor opaque có bảo vệ toàn vẹn, gắn với chủ thể đã xác thực, phiên bản sắp xếp và tham số limit. Dùng lại cùng cursor/limit khi thử lại.
- Trang đầu lấy mốc thành viên đã commit theo chủ (`historyOrdinal`) trong cùng lượt đọc. Trang tiếp theo giữ mốc và lấy khóa nhỏ hơn khóa cuối đã trả. Đọc thêm một mục để xác định `nextCursor`; không dựa tổng trang hoặc offset. Cursor mang mốc và khóa tiếp tục, không mang thông tin riêng được UI dùng trực tiếp. Tập thành viên ổn định cho lượt duyệt, trạng thái của từng đơn vẫn đọc mới. Đơn thêm sau mốc chỉ vào danh sách mới sau làm mới. Nếu quyền xem mất hoặc dữ liệu đã bị loại hợp lệ, việc kiểm quyền hiện hành được ưu tiên hơn thành viên ở mốc cũ.
- App gộp theo `orderId` trong cùng lượt duyệt, cập nhật một mục theo dấu đọc mới hơn, bỏ phản hồi từ bộ lọc/ngữ cảnh/lần tải đã thay. Cursor hỏng hoặc không còn dùng được báo lỗi và cho bắt đầu lại từ đầu; UI chỉ báo danh sách trống sau lượt đọc thành công.

## Độ mới và hàng rào quyền

1. Core trả `readStamp` gồm revision đơn, revision điều kiện suất/ca và `evaluatedAt`, cùng thế hệ liên kết khi nguồn ca thay đổi, trong [cùng lát cắt](../data-model.md#lát-cắt-đọc-và-tính-nhất-quán). So trong cùng chủ/đơn/phạm vi revision. Chấp nhận tiến lên khi không có thành phần revision giảm; nếu mọi thành phần bằng nhau, lấy mốc đánh giá Core mới hơn để nhận thay đổi theo thời gian. Dữ liệu không so được hoặc thời điểm Core lùi làm suy giảm chứng cứ độ mới thì đọc lại và không thay bằng QR/bản lưu cũ. Áp quy tắc chuyển thế hệ nếu nguồn ca đã đổi theo mô hình dữ liệu. Giá trị giống nhau chỉ dùng ghép phần biểu diễn bị thiếu khi ràng buộc cùng trạng thái và dấu đọc.
2. Lịch sử/chi tiết/xuất trình dùng chung mốc cao nhất đã chấp nhận cho đơn. Lượt đọc mới xác nhận hết quyền thì ẩn QR và ghi dấu vô hiệu. Nếu dữ liệu tóm tắt/chi tiết mới hơn làm QR đã lấy không còn cùng dấu, đọc lại endpoint xuất trình trước khi dùng online. Phản hồi cũ dù đến sau ở route khác không ghi đè được quyền, hoàn tiền, QR hay snapshot mới. Dấu vô hiệu của bản lưu được giữ tại thiết bị qua khởi động lại trong ngữ cảnh còn hợp lệ.
3. Mọi yêu cầu gắn ngữ cảnh chủ, phiên logic và thế hệ tài khoản trên kênh. Đăng xuất, đổi tài khoản hoặc thu hồi đã xác nhận chặn cả kết quả đang bay; kiểm lại trước hiển thị và trước ghi bền. Một từ chối có thẩm quyền cho tài nguyên không cấp thêm metadata nội bộ. Trước phục hồi QR sau từ chối đúng quyền cần lượt đọc mới bắt đầu sau hàng rào từ chối và xác nhận lại quyền. Lỗi tạm thời không được chuyển thành từ chối dứt khoát.

## Lỗi và suy giảm

| Trạng thái | Phản hồi và hành vi |
| --- | --- |
| `400 INVALID_INPUT` | Query sai, limit sai, cursor sai chủ/hỏng/khác ngữ cảnh hoặc view không hỗ trợ. Không tiết lộ nội dung cursor. |
| `401` | Thiếu/hỏng phiên, phiên hết hạn thông thường hoặc đã bị thu hồi. Dùng mã phiên chuẩn theo biên Identity để ứng dụng tách xác thực lại và thu hồi đã xác nhận. Không trả dữ liệu đơn. |
| `404 ORDER_NOT_FOUND` | Cùng status, body, header quan sát được và thông báo chung cho ID không tồn tại hoặc ngoài chủ sau xác thực. Áp dụng cho chi tiết và xuất trình. Không lộ ID hoặc metadata tài nguyên. |
| `503` | Tách không xác minh được phiên hiện hành với không đọc được Core/nguồn bắt buộc hoặc bằng chứng phát hành suy giảm. Không cấp dữ liệu mới thiếu căn cứ. Fallback UI theo AC-09 và điều kiện bản lưu Mobile, không dùng adapter hay fixture. |
| `200` không có mục / vé chưa có QR | Lịch sử rỗng chỉ sau đọc thành công. Đơn đúng chủ chưa phát hành hoặc hết quyền xuất trình vẫn có biểu diễn nghiệp vụ theo DTO. |

Tất cả phản hồi riêng tư, gồm lỗi và trang hiển thị, dùng chính sách `private, no-store` và tắt lưu/preload ngoài phạm vi phiên tương ứng. Dữ liệu Core mới không thay thế quy tắc bảo vệ bản lưu. Giữ QR, proof, token và hồ sơ đầy đủ ngoài đường dẫn, nhật ký, cache dùng chung, analytics, AI và telemetry. Middleware log chỉ giữ ID tương quan và mã kết quả được phép. Cursor được truyền khi tải trang theo giao thức trên và phải lọc khỏi log URL. Việc soát hoặc ghi giao combo là lệnh riêng của Organizer qua Core online.
