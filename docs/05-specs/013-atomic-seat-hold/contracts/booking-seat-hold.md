# Biên hợp đồng B-02 trong CREATE của B-01

[Hợp đồng Booking của B-01 đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/contracts/booking.md) là nguồn duy nhất cho route, trường wire, schema, mã lỗi và chính sách lưu/nhận thao tác. Tài liệu này mô tả trách nhiệm và kết quả tại bước giữ ghế.

## Biên gọi và trả kết quả

| Thao tác | Trách nhiệm liên quan B-02 |
| --- | --- |
| Snapshot và quote B-01 | Khách chọn từ snapshot Core của suất. Quote xác định tập ghế và phiên bản nội dung đã kiểm để khách xác nhận. Bước đọc và quote không phát sinh quyền giữ. |
| CREATE · `POST /api/v1/booking/orders` | App/BFF gửi xác nhận, quote/version và mã thao tác ổn định dưới danh tính khách. Bộ điều phối B-01 gọi logic B-02 trong cùng transaction Core, truyền ngữ cảnh quyền đã kiểm, phiên bản suất, tập ghế đã xác nhận và giao dịch đang mở. Helper kiểm tập và quyền ghế, dùng giờ Core, trả hold ID và hạn hoặc kết quả từ chối có căn cứ. Commit/rollback thuộc bộ điều phối. Thành công đã commit xuất cùng `OrderView` gồm hold, hạn, giờ Core, đơn chờ. Không có tuyến ghi hold riêng. |
| Tra cứu thao tác, đơn và hold còn hiệu lực | Dùng đúng các đường lookup B-01. Cùng scope và cùng nội dung theo hợp đồng: PROCESSING, thành công gốc hoặc từ chối dứt khoát. Nội dung khác bị từ chối. Chủ/loại sai không nhận kết quả gốc. Kênh tra mã cũ trước khi thử lại. Đổi kênh có thể tra lượt hiện hành theo chủ thể khi thiếu mã thao tác. |
| Thể hiện kết quả | `holdId`, `holdExpiresAt`, `holdStatus` và `serverTime` giữ ngữ nghĩa `OrderView`. Outcome lịch sử tách khỏi trạng thái hiện hành. BFF áp dụng private/no-store, xác thực phiên và Origin theo biên ghi Web. Hết hạn hoặc mất SSE làm kênh lấy snapshot mới. Countdown chỉ diễn giải giờ Core và hạn tuyệt đối. |
| B-08/B-05/B-06 | Dùng cùng tham chiếu order/hold và điều kiện hiện hành. Release kiểm mua trước khi giải phóng. B-05 chỉ bắt đầu khi trước T và đủ điều kiện. B-06 xử lý kết quả theo quyền ghế/căn cứ mua, kể cả giao dịch đã bắt đầu hợp lệ cần đối soát. Trạng thái hold không xác định kết quả thanh toán. |

## Quyền và ranh giới kênh

- Giữ thứ tự xác thực của B-01/A-05: assertion không hợp lệ, thu hồi đã biết, thiếu căn cứ xác minh hiện hành, rồi quyền/chủ thể/email/trạng thái. Không lộ nội dung riêng khi chặn. Kiểm hai hành động `CREATE_HOLD` và `CREATE_ORDER` theo đúng phạm vi và cùng ngữ cảnh, không dùng kết quả hành động này thay hành động kia. Với đọc riêng và replay, kiểm phiên hiện hành, chủ thể và quyền tài nguyên trước khi trả kết quả. Giữ audit từ chối và thứ tự lỗi của B-01 kể cả khi nơi ghi từ chối lỗi.
- Redis/CDC/SSE không làm bằng chứng quyền hay kết quả ghi. Khi Core chưa biết kết quả, kênh báo chưa rõ và tra lại theo hợp đồng. Từ chối nghiệp vụ dứt khoát phát từ Core. B-01 giữ khi nào được nhận một xác nhận mới, loại lỗi và cửa sổ retry.
- **CHK023.** Buaa chỉ đọc trong phạm vi được cấp và lập đề xuất. App/BFF gửi lệnh sau khi khách xác nhận đúng nội dung/phiên bản Core, Core kiểm lại quyền và điều kiện. Credential giao dịch rộng của khách không được cấp cho cả tiến trình Agent, model hay checkpoint. Token và bí mật không vào prompt, checkpoint hoặc model logs. Lấy chủ thể từ phiên xác thực, không từ dữ liệu mô hình. Chỉ chuyển kết quả tối thiểu đã lọc và đúng quyền. Không cấp công cụ ghi CREATE cho Agent.
- App/BFF xác minh kết quả Core đúng khách, xác nhận và phạm vi lệnh trước khi hiển thị trạng thái giữ/đơn chờ. Lời chat, checkpoint, timeout, phản hồi AI hoặc redirect không chứng minh đã ghi. Với hiển thị đã mua/phát hành vé, downstream và app/BFF tuân cơ chế xác minh mật mã/chữ ký của Constitution II. [Quyết định Feature 004](../../004-service-decomposition/decisions.md), [Constitution](../../../../.specify/memory/constitution.md).
- Core/B-01 sở hữu **một** nguồn Zod 4. Tái sử dụng cùng vector valid/invalid cho Core, BFF và Mobile; nếu có phần đọc cần cho Agent, sinh JSON Schema/Pydantic giới hạn theo ADR-0014 và kiểm tương thích tải dữ liệu qua biên. Không phát hành bản sao schema, API hoặc enum độc lập trong B-02.
