# Hợp đồng B-01 — Core, Web BFF và điểm bàn giao mua

HTTP JSON v1 là thiết kế hợp đồng. Core sở hữu schema Zod 4 ở `packages/contracts` và quyết định nghiệp vụ. Web/Mobile dùng TypeScript types suy từ schema. Nếu Agent nhận dữ liệu có cấu trúc thì xuất JSON Schema và sinh Pydantic theo ADR-0014, kiểm vector tương thích. Agent không nhận lệnh ghi, assertion, mã voucher thô hoặc toàn bộ hồ sơ. BFF/Gateway cung cấp cùng ngữ nghĩa và mapping lỗi, kiểm session/origin và không truyền credentials nội bộ xuống client.

## Hợp đồng HTTP

| Bề mặt Core đề xuất | Đầu vào | Kết quả chính |
| --- | --- | --- |
| `GET /api/v1/booking/showtimes/{showtimeId}/snapshot` | ID suất hiện hành, kiểm schema và công bố theo chính sách bán. | `showtimeId`, rạp/phòng, `layoutVersion`, sơ đồ ghế, nhóm Sweetbox, trạng thái ghế, thời điểm chiếu/đóng bán và giờ Core. Danh mục combo đủ điều kiện sơ bộ và điều kiện vào rạp. Không lộ chủ ghế/đơn. |
| `GET /api/v1/booking/showtimes/{showtimeId}/events` | Cùng phạm vi khả dụng với snapshot. Stream SSE. | Chỉ sự kiện invalidation có ID, suất, giờ và gợi ý phiên bản. Bất kỳ mất kết nối/resume/gap, expiry, poll định kỳ thì đọc lại snapshot. Không áp event trực tiếp vào quyền ghế. |
| `POST /api/v1/booking/showtimes/{showtimeId}/quotes` | Chủ xác thực, `seatIds[1..6]`, `combos[{comboId,quantity}]` (được rỗng), `voucherCode` tùy chọn. | `QuoteView` mục đích CREATE. Báo giá không tạo hold/đơn hoặc dành lượt. |
| `POST /api/v1/booking/orders/{orderId}/quotes` | Chủ đủ quyền sửa, `baseRevision`, danh sách combo đích và lựa chọn mã đích. Ghế/suất lấy từ đơn hiện hành. | `QuoteView` mục đích REVISE, gắn đúng đơn, hold và revision, có hạn gốc. Báo giá đã sửa tính toàn đơn. |
| `POST /api/v1/booking/orders` | `operationId`, `quoteId`, `quoteVersion`, xác nhận nội dung và nhóm đáp ứng điều kiện đã hiển thị. | `201 OrderView` với đúng một hold và đơn chờ mua. Kết quả từ duyệt toàn nội dung. 0 lần thu, QR/vé hoặc thông báo phát hành. |
| `POST /api/v1/booking/orders/{orderId}/revision` | `operationId`, `baseRevision`, báo giá REVISE và xác nhận phiên bản đó. | `200 OrderView` phiên bản kế tiếp với cùng đơn/ghế/hold/hạn. Lỗi trả outcome đầy đủ, không cập nhật một phần. |
| `POST /api/v1/booking/orders/{orderId}/release` | `operationId`, `baseRevision`, `holdId` và xác nhận bỏ. | `200` với trạng thái đã giải phóng/hết hạn hoặc `409` khi khóa mua/xung đột phiên bản. Lặp cùng mã không giải phóng thêm. Đây là phần tích hợp B-08 với đơn chờ. |
| `GET /api/v1/booking/orders/{orderId}` và `GET /api/v1/booking/me/active-hold` | Chủ đã xác minh quyền hiện hành. Là bề mặt phục hồi chung qua các kênh. | `OrderView` hiện hành, hoặc kết quả không có lượt giữ đang hiệu lực. Trả trạng thái quyền đã hết dù trình dọn trì hoãn. |
| `GET /api/v1/booking/operations/{type}/{operationId}` | Cùng subject và loại lệnh của yêu cầu gốc, kiểm lại quyền xem tài nguyên. | `OperationView` gồm trạng thái đang xử lý hoặc outcome đã ghi và ref bản hiện hành. Gọi tra cứu sau kết quả không rõ trước khi thử lại. |

Đường BFF đề xuất `/api/booking/v1/...` phản chiếu bề mặt B-01 qua allowlist. Các route `/api/hold`, `/api/orders` và trang checkout fixture giữ phân ranh với đường cũ cho tới khi có cắt đổi đã kiểm. B-01 gộp B-02 và lập đơn thành một lệnh Core. Không cho frontend gắn hold thật vào đường checkout mô phỏng. Dùng `Cache-Control: private, no-store` cho dữ liệu chủ thể. Cùng-origin Web giữ kiểm Origin/session cho endpoint ghi. Bản nháp là lựa chọn chưa xác nhận, giới hạn theo phiên/ngữ cảnh. Với A-02, quay lại trang chọn ghế theo đường được kiểm. Nếu chuyển kênh có hỗ trợ chuyển nháp, chỉ chuyển ref đã kiểm quyền của cùng chủ thể. Kênh đích lấy snapshot/báo giá mới và không gửi lại lệnh từ nháp.

## Dữ liệu trao đổi

- **QuoteView**. ID opaque Core và version, mục đích, định danh suất, ghế hoặc tập ghế theo dòng, lựa chọn combo và voucher dạng đã lọc, điều kiện vào rạp/version, bản tóm tắt giá gốc, ưu đãi, số phải trả từng dòng và tổng, `expiresAt`, `serverTime`, yêu cầu xác nhận. Có thể trả phương án bỏ mã có lợi hơn như một báo giá riêng cho khách chủ động chọn. Core không tự chuyển sang phương án đó. Material change gồm sự khác biệt của ghế, điều kiện, dòng tiền, phạm vi, combo và phân bổ dù tổng không đổi.
- **OrderView**. ID đơn, revision, suất, bundle snapshot hiện hành, `holdId`, `holdExpiresAt`, `holdStatus`, trạng thái đơn chờ/đang mua/đã bỏ/hết hạn hoặc xác nhận Core khi downstream đã ghi có bằng chứng, `serverTime`, trạng thái quyền lượt, `purchaseGeneration` và ref thao tác mua nếu có quyền. Dòng Sweetbox có hai `seatIds` nhưng một dòng giá. Trạng thái đơn và hold đọc riêng, kể cả khi đang đối soát với hold hết hạn.
- **OperationView**. `operationId`, `type`, `state` đề xuất PROCESSING/SUCCEEDED/REJECTED, định danh đơn/hold, revision và kết quả gốc tối thiểu. Quyền hiện hành luôn được kiểm. Trả thêm trạng thái mới qua tài nguyên chính khi outcome là snapshot lịch sử. Khi chưa rõ có thể nhận `202` kèm link/ref tra cứu. Kết quả bị từ chối nghiệp vụ đã ghi vẫn được trả lại cho cùng mã và nội dung.
- **Kiểu giá và thời gian**. Chuỗi số nguyên VND không dấu, không phần lẻ hoặc ký pháp mũ trên wire. Core kiểm miền lưu trữ số nguyên đã định trong schema, không làm tròn tổng client gửi. UTC RFC 3339 cho instant, quy đổi theo ngày nghiệp vụ của rạp trên giao diện. Client đếm từ `holdExpiresAt` và `serverTime` rồi đồng bộ lại. Thời điểm quyết định thuộc Core.
- **Dấu xác nhận và mã thao tác**. Mỗi lệnh ghi có UUIDv7 do caller sinh một lần, phân phạm vi theo subject và loại lệnh. Lệnh mới chỉ được nhận trong 24h kể từ timestamp cố định trong ID, cho lệch tương lai tối đa 60 giây theo giờ Core. Timestamp không cấp quyền. Kiểm nội dung canonical đã xác nhận dựa trên dữ liệu báo giá được Core lưu, không nhận tổng tự khai. Lookup có thể trả kết quả đã lưu dài hơn cửa sổ nhập nếu còn trong phạm vi giữ dữ liệu. Mã cũ chưa có kết quả bị từ chối khi quá cửa sổ. Lượt mua đang xử lý hoặc cần đối soát giữ ref riêng đến lúc có kết luận. Mã lệnh khác loại không được coi là cùng tác dụng phụ.

## Phân loại lỗi và khôi phục

| Trạng thái | Mã minh họa | Hành vi |
| --- | --- | --- |
| 400 | `INVALID_INPUT`, `INVALID_OPERATION_ID` | Payload sai/không hỗ trợ. Báo trường có thể sửa. |
| 401 / 403 / 503 | `INVALID_AUTH_CLAIM`, `SESSION_REVOKED`, `EMAIL_VERIFICATION_REQUIRED`, `ACCOUNT_PENDING_CLOSURE`, `AUTH_VERIFICATION_DEGRADED` | Giữ precedence A-05 ở biên Core. BFF chuyển lỗi phù hợp, private no-store, Core từ chối nếu thiếu căn cứ hiện hành. |
| 404 | `ORDER_NOT_FOUND`, `OPERATION_NOT_FOUND` | Không lộ tài nguyên ngoài quyền. Có thể ánh xạ sai chủ từ 403 nội bộ sang 404 bên ngoài. Mã thao tác chưa thấy sau timeout chưa chứng minh lệnh cũ thất bại. Nếu đủ điều kiện thì thử lại cùng mã. |
| 409 | `SEATS_UNAVAILABLE`, `ACTIVE_HOLD_EXISTS`, `SHOWTIME_NOT_BOOKABLE`, `HOLD_EXPIRED`, `QUOTE_STALE`, `ORDER_REVISION_CHANGED`, `VOUCHER_UNAVAILABLE`, `PURCHASE_LOCKED`, `OPERATION_MISMATCH` | Chỉ ra bước phục hồi, giữ trạng thái cũ theo spec. Mã voucher sai/khác chủ có phản hồi đã lọc, không lộ quyền người khác. Mất hiệu lực hoặc lượt mới thiếu khi sửa giữ lượt cũ còn hợp lệ. |
| 410 / 503 | `OPERATION_WINDOW_ELAPSED`, `AUDIT_SOURCE_UNAVAILABLE`, `BOOKING_TEMPORARILY_UNAVAILABLE` | Mã cũ hết cửa sổ không được tạo lệnh mới. Thiếu lưu bền audit hoặc Core lỗi thì dừng ghi, client tra outcome nếu chưa rõ. Không đọc adapter demo thay cho trạng thái thật. |

## Bàn giao B-05/B-06

Hợp đồng trạng thái đề xuất để phía mua tích hợp trong use case riêng. B-05 nhận `orderId`, `expectedRevision`, `expectedPurchaseGeneration`, `operationId`, xác nhận mua gắn nội dung và nhánh, với khoản dương thêm phương thức thu đã được xác nhận. Core đối chiếu snapshot, quyền hiện hành, nguồn cung, hold, lượt và mốc bán. Không nhận amount từ client làm căn cứ. Khi đã có thao tác cùng thế hệ, Core trả ref thao tác đó theo quyền kể cả nó đã chuyển terminal, và không mở lần mới tự động. Nếu sửa chốt trước thì phải xác nhận lại theo revision mới dù tổng giữ nguyên. Nếu B-08 chốt trước thì không còn quyền mua bằng hold đó.

- **Khoản dương**. B-05 sở hữu khởi tạo đúng một thao tác với đúng tiền/kênh. B-06 xác minh, quản lý khoản chưa rõ và chỉ ghi nhận đã dùng voucher khi xác nhận mua. Phần thu sau mất ghế theo R-03.
- **0đ**. B-05 nhận xác nhận riêng. B-06 kiểm hold, từng quyền ghế, điều kiện ưu đãi/lượt lúc ghi và chỉ trả kết quả Core. 0 payment attempt, gọi cổng hoặc đối soát khoản thu muộn. AC-36 bắt buộc cho kết quả chờ 0đ. Hợp đồng B-01 không cấp quyền khởi tạo lần thu/phát vé trước khi các bước đó được triển khai và duyệt.

[Quyết định dữ liệu](../data-model.md) · [Lộ trình kiểm chứng](../quickstart.md)
