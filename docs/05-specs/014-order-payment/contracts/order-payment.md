# Phase 1 — Hợp đồng B-05 với B-01, khách và B-06

**Bản thiết kế** · v0.1.0 · 2026-12-03 · [Plan](../plan.md) · [Mô hình dữ liệu](../data-model.md)

Core sở hữu namespace và schema public ở `packages/contracts` theo Constitution III và ADR-0014. Các bảng dưới là hợp đồng thiết kế v1, dùng để thống nhất trước nối thật. Module nội bộ dùng interface đã định kiểu của Core, không tạo service riêng. Đường B-01 dùng chung lấy theo [hợp đồng booking](../../010-booking-order/contracts/booking.md). Web BFF và Mobile Gateway ánh xạ allowlist cùng ngữ nghĩa. App/BFF của Buaa gửi lệnh ghi đã được khách xác nhận, với thông tin quyền ở phía máy chủ.

## Core và kênh khách

| Bề mặt Core đề xuất | Đầu vào và kết quả |
| --- | --- |
| `GET /api/v1/booking/orders/{orderId}` | Dùng `OrderView` B-01 cùng chủ thể, revision/generation, hold/hạn gốc, `serverTime`, breakdown VND. Trả ref thao tác hiện hành nếu có quyền. B-05 bổ sung trạng thái mua/kênh khả dụng khi Core xác minh được cho đúng bản và số tiền. Đọc không bắt đầu mua hay gia hạn. |
| `POST /api/v1/booking/orders/{orderId}/purchase` | Chủ đủ quyền gửi `operationId`, `confirmationId`, `expectedRevision`, `expectedPurchaseGeneration`, dấu xác nhận nội dung Core và nhánh. `POSITIVE` yêu cầu lựa chọn `channelOptionRef` Core đã nêu. `ZERO` yêu cầu xác nhận mua riêng và không nhận lựa chọn cổng. Không lấy tiền từ payload làm nguồn quyết định. B-05 trả `202` khi đã nhận nhưng còn chờ, `200` với kết quả truy xuất/tiếp tục đã có. Cả hai có ref tra theo quyền. |
| `GET /api/v1/booking/operations/{type}/{operationId}` | Tái dùng B-01, `type` là loại PURCHASE_START. Dùng sau mất phản hồi. Trả ref/outcome lệnh gốc và liên kết trạng thái hiện hành liên quan. Vắng mặt là chưa quan sát thấy, không kết luận chắc chắn chưa có tác dụng. |
| `GET /api/v1/booking/orders/{orderId}/purchases/{purchaseRef}` | Chủ đủ quyền đọc `PurchaseView` của lần mua gốc và khả năng bắt đầu lần mua tiếp theo nếu Core cho phép. Kênh dùng khi quay về/đổi thiết bị. GET đọc không cấp quyền egress hay tạo ref/link mới. Có thể đọc chỉ dẫn đã phát hợp lệ cho cùng lần khi còn dùng được theo chính sách profile, không gia hạn. Với VNPAY lần phát đầu nằm ở biên bàn giao của nhánh start, không phát lần đầu từ GET trạng thái. |

Đầu ra public dùng chuỗi số nguyên VND theo B-01 và thời điểm UTC RFC 3339. `channelOptionRef` opaque ràng buộc profile/nguồn và bản Core tương ứng, không cho client tự nhập merchant, mã nguồn tùy ý, số tiền hoặc URL trả về. Nếu cổng chỉ cho chọn nguồn tại cổng, xác minh tất cả nguồn có thể chọn hỗ trợ chính xác hoặc cấu hình được tập cho phép. Một profile chưa đủ chứng cứ không xuất hiện ở luồng thật. 0đ dùng discriminated union khác với POSITIVE. Loại mã lệnh, schema/generation/confirmationId dùng với admission và replay của B-01.

`PurchaseView` chứa `purchaseRef`, order/revision/generation, nhánh, số tiền, trạng thái bắt đầu/chờ/chưa gửi/không mua, kết quả Core nếu đã có, hold status/hạn riêng và chỉ dẫn phù hợp. Selector và xác nhận hiển thị cùng bản; bản khác dù cùng tổng cần xem lại. Raw payload, merchant secret, mã voucher và chữ ký thô nằm ngoài view. Nếu có bằng chứng mua Core từ B-06, app/BFF đối chiếu chủ thể, order, revision, purchaseRef trước khi trình bày. Bằng chứng mật mã/chữ ký xác minh của Core cho Buaa dùng biên riêng theo Constitution II. Chỉ đưa trạng thái đã lọc cho Agent. Gateway/BFF giữ credentials và xác minh phía server. Đường Web kiểm Origin/session cho thao tác ghi và dùng private/no-store cho dữ liệu chủ thể.

### Replay và lỗi

| Kết quả | Hành vi |
| --- | --- |
| Trùng mã và nội dung | Sau khi kiểm quyền hiện hành, trả outcome/ref gốc. Trùng mã đổi nội dung trả `OPERATION_MISMATCH`. Thử dùng xác nhận của lệnh khác bị chặn như B-01. |
| Mã khác, cùng generation đã được nhận | Sau kiểm quyền và ý định tương ứng, trả ref lần thắng kể cả đã dứt khoát. Không di chuyển yêu cầu cũ sang generation hiện hành hoặc cho chọn cổng mới qua retry. |
| Thiếu quyền, phiên hoặc không thể xác minh | Theo precedence A-05/B-01 cho claim sai, thu hồi đã biết, trạng thái xác minh suy giảm rồi quyền khách, chủ đơn, email và trạng thái tài khoản. Kênh không lộ ref/trạng thái ngoài quyền. Ghi audit từ chối riêng. |
| Bản đã cũ, không đủ quyền ghế/lượt, hết hold hoặc suất dừng | Lần bắt đầu mới bị từ chối theo lỗi nghiệp vụ B-01/booking. Nếu attempt đã ghi mà chắc chắn chưa gửi, chạm mốc chặn B05-Q1 chốt `CLOSED_UNSENT`. Phục hồi theo trạng thái Core và cần phù hợp FR-09. |
| Kênh hoặc nguồn thiếu bảo đảm cho số VND | `PAYMENT_OPTION_UNAVAILABLE`. Cho xem lại các lựa chọn hợp lệ, giữ tổng và hạn gốc. Không fallback sang cổng/khoản tiền khác, fixture hay cơ chế thu tay. |
| Nguồn audit không giữ bền được | `AUDIT_SOURCE_UNAVAILABLE` cho thao tác nhạy cảm mới. Nếu bắt đầu trước đó đã được ghi, vẫn giữ ref/trạng thái có căn cứ. Collector hỏng nhưng nguồn còn giữ bền không chặn. |
| Gateway timeout, response thiếu căn cứ, tra cứu chưa rõ, hoặc lỗi Core sau commit | Nếu tra được ref, giữ ref gốc và trạng thái chờ. Sau timeout chưa biết, tra theo operationId hoặc đọc từ đơn theo quyền. Tín hiệu redirect/return là điều hướng tới trạng thái. Không dùng trường ở URL quay về để xác nhận tiền hoặc phát vé. |

## Bàn giao nghiệp vụ trong Core

| Bên | Nội dung và bằng chứng |
| --- | --- |
| **B-01/B-02/B-03/B-04 → B-05** | Cùng phiên bản/hold/nguồn. B-01 trả bản chốt revision, generation, tổng/phân bổ, nhóm/điều kiện vào rạp đã xác nhận, T và hold gốc. B-02 trả quyền từng ghế, B-03 kiểm cung cấp còn hợp lệ và B-04 trả quyền voucher/lượt gắn đúng nguồn và bản. B-08 cùng hàng rào để tranh chấp thắng/thua nhất quán. |
| **B-05 → B-06, POSITIVE** | Tham chiếu bất biến `purchaseRef`, revision/generation, order/subject, snapshot tổng/phân bổ, hold/ghế/hạn gốc, voucher/source/ref lượt, `paymentAttemptRef`, merchant/profile/version, số tiền/đơn vị, create IDs/TxnRef và nếu có ref giao dịch, cùng trạng thái và bằng chứng bàn giao đã lọc. B-06 có thể tra đúng lần ngay cả khi không nhận create response. Không dùng trả lời create hợp lệ làm bằng chứng mua. |
| **B-05 → B-06, ZERO** | Cùng ref mua, đúng revision/generation và căn cứ xác nhận 0đ nội bộ. B-06 kiểm đúng ưu đãi/lượt, hold và từng quyền ghế ở mốc ghi. Bàn giao có thể replay theo ref, B-06 ghi tối đa một kết quả mua và không phát tác dụng phụ lặp. Không có attempt, merchant ref, IPN, query hay đối soát thu. |
| **B-06 → trạng thái Core và L-10** | B-06 cập nhật outcome có phiên bản trên đúng thao tác và ghi cùng nghiệp vụ. Kết quả phải phân biệt đang chờ, chưa rõ, dứt khoát không mua, đã mua, hoặc khoản đã thu nhưng đơn không phát hành được. Kết quả không mua chỉ mở lại theo FR-09. Cho L-10 căn cứ trạng thái mua/lượt hiện hành theo exact voucherId để áp Q107, kể cả sau khi dọn reservation. |
| **B-06 → R-03** | Khi đã thu và mất quyền ghế, chuyển nghĩa vụ đúng khoản thu đã xác minh theo BR-06. Định danh bất biến nối khoản thu gốc và nghĩa vụ chống lặp của R-03. Khách đọc trạng thái Core; R-03 sở hữu thực hiện, theo dõi và xác nhận hoàn. |

### Biên đối tác và điều kiện chấp nhận

- B-05 adapter MoMo tạo yêu cầu dưới profile đã ghim. VNPAY PAY tạo URL ký cục bộ, chỉ cấp cho chủ qua biên handoff có kiểm Q1. Return là đường điều hướng được allowlist theo profile, trạng thái do Core cung cấp. Secret và thông tin cấu hình nhạy cảm giữ ở Core. Với payload ký theo trường, giới hạn kiểu trường và cấu hình parser theo đúng profile.
- B-06 sở hữu IPN/query và xác minh kết quả. Profile MoMo dùng IPN theo POST JSON/ACK của merchant contract, VNPAY PAY dùng GET query/ACK riêng. Query dùng giao thức riêng từng cổng, bao gồm loại request và canonical signing đã xác minh. B-06 so bằng chứng đúng cổng/merchant, attempt, số tiền/đơn vị, trạng thái và ref giao dịch theo profile. Đã kiểm bằng chứng chữ ký cổng chưa xác nhận quyền ghế hoặc chữ ký kết quả Core.
- B-06 dùng bản đồ trạng thái và căn cứ dứt khoát theo merchant được xác minh. Query còn mơ hồ, không tìm thấy hoặc lỗi phiên cổng vẫn đưa về xử lý/chưa rõ. Giữ khóa mở lần mua mới. B-05 có thể dùng harness với đầu ra mô tả ở trên. Nối thật cần chủ B-06 chốt version, cách lưu chứng cứ/ACK, xác minh độc lập và hoàn cảnh đến muộn. [Quickstart](../quickstart.md)
