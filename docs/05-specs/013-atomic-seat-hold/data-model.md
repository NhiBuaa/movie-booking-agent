# Phase 1 — Mô hình dữ liệu và giao dịch giữ ghế

[Mô hình B-01 đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/data-model.md) sở hữu từ điển bảng, migration và vòng đời thao tác dùng chung. Tài liệu này xác định bất biến và thứ tự của phần giữ trong cùng giao dịch.

## Thực thể và ràng buộc

| Thực thể | Dữ liệu/ràng buộc tại ranh giới B-02 |
| --- | --- |
| Suất, phòng, sơ đồ, cặp ghế | ID suất, giờ bắt đầu T, trạng thái bán, phòng và version sơ đồ áp dụng, ghế có thể bán và cặp Sweetbox cùng sơ đồ. M-03/M-04 cung cấp nguồn. Mỗi ghế thuộc tập 1–6 vị trí phân biệt, cả hai vị trí của mỗi Sweetbox. |
| Hold và thành viên | Một hold có mã, chủ, suất, tập ghế, `createdAt`, `expiresAt`, và trạng thái `ACTIVE/RELEASED/CONVERTED/EXPIRED`. Unique có điều kiện theo chủ khi trạng thái lưu là ACTIVE. Hiệu lực thực cần cả ACTIVE và giờ Core < hạn. Trước tạo, dưới khóa chủ thể, chuyển ACTIVE đã hết của đúng chủ khỏi vị trí unique. |
| Quyền ghế | Một dòng hiện tại cho mỗi `(showtimeId, seatId)`, loại HOLD hoặc TICKET, trỏ đúng một hold hoặc vé. Cấp phát HOLD cùng hạn tuyệt đối với hold. Ghi có điều kiện để nhận ghế trống hoặc thay HOLD đã hết. Quyền vé không thể bị CREATE đè. |
| Đơn chờ B-01 | Một đơn OPEN v1 gắn đúng hold đã xác nhận, có bản chốt và quyền dành voucher khi áp dụng. Owner B-01 giữ ràng buộc nối hold–đơn và số liệu mua. |
| Kết quả và sự kiện | Cùng khóa thao tác B-01 gồm chủ thể, loại lệnh, ID và dấu nội dung. Lưu PROCESSING và chủ kỳ ghi, lease/fence hoặc kết quả dứt khoát. Thành công trỏ đúng hold/đơn đã ghi. Core ghi audit và outbox trong biên phù hợp. Thông báo đổi snapshot có ID sự kiện chống lặp, version/suất và giờ Core, không công khai danh tính chủ ghế. |

## Thứ tự ghi và điều kiện sau chờ

1. App/BFF gửi xác nhận B-01. Core kiểm cấu trúc, phiên hiện hành và quyền. Nếu cần quyết định live Identity, lấy ngoài transaction và gắn đúng hành động/chủ/SID/epoch. Sau kiểm quyền đối chiếu nội dung và kết quả trước khi thử claim. Claim ngắn chỉ ghi PROCESSING và ràng buộc xác nhận theo B-01.
2. Một transaction nghiệp vụ PostgreSQL 16 Read Committed. Theo thứ tự chung B-01, lấy khóa chủ thể đồng bộ với consumer thu hồi, neo suất/phiên bản nguồn, đơn/hold bị tác động, quote, cấp phát theo thứ tự ổn định (suất, ghế), hạn mức voucher và kỳ ghi của lệnh. Quyền ghế dùng khóa duy nhất và ghi có điều kiện cho cả dòng chưa tồn tại, rồi đối chiếu đúng số ghế thực ghi. Nếu cần đổi quyền một HOLD đã hết của người khác, thay có điều kiện trên chính cấp phát, dọn hold/đơn cũ sau theo đường dọn. Tránh lấy khóa chủ khác sau khóa ghế.
3. Neo suất của booking cho phép cùng đọc phiên bản khi lấy ghế khác nhau, nhưng phải xung đột với writer đổi phim, giờ, phòng, sơ đồ hoặc trạng thái bán. Dùng khóa dòng chia sẻ chặn cả cập nhật không đổi khóa, hoặc tính tương đương đã chứng minh trên cùng neo. Writer quản trị/cancel kiểm tồn tại hold hiệu lực và vé sau khi đã giữ khóa xung đột, rồi cập nhật các version liên quan. Nếu giữ chốt trước, writer tuân BR-18. Nếu writer chốt trước, CREATE đọc phiên bản/điều kiện hiện tại và yêu cầu xác nhận mới khi nội dung không còn khớp. Đề nghị hủy có hiệu lực chặn CREATE trên cùng neo.
4. Kiểm lại sau mọi lần chờ có thể làm đổi kết quả, gồm chờ xung đột chèn ghế. Dưới khóa kiểm lại quyền với A-05 R5/R9, độ mới projection hoặc quyết định live tin cậy, hạn credential/evidence, version nguồn, quote, trạng thái suất, ghế, cơ hội dành lượt và fence/lease. Dùng `clock_timestamp()` của Core DB tại điểm quyết định, không dùng giờ client hoặc thời điểm bắt đầu transaction. Chỉ nhận giữ mới nếu `decisionAt < T − 300 giây`. Tất cả dòng của hold dùng đúng `createdAt = decisionAt` và `expiresAt = decisionAt + 300 giây`. Nếu đã thử ghi để phân xử khoá, dữ liệu vẫn tạm trong transaction. Chốt cùng một mốc sau kiểm cuối hoặc hoàn nguyên khi không còn đủ điều kiện.
5. Cùng commit giữ đủ ghế, hold, đơn/revision/bản chốt, quyền voucher khi có, quote tiêu thụ, audit/outbox và outcome thành công có fence. Từ chối nghiệp vụ xác định được hoàn nguyên toàn bộ ghi thử rồi lưu kết quả từ chối và audit áp dụng theo B-01. Có thể dùng savepoint trong cùng transaction để hoàn nguyên ghi thử khi từ chối dứt khoát, giữ đúng thứ tự khóa và hàng rào ghi kết quả. Lỗi hạ tầng/lock timeout/commit chưa rõ cần tra Core và phục hồi cùng mã, giữ trạng thái chưa rõ cho tới khi có căn cứ. Không tạo các hiệu ứng một phần.
6. Nằm trong ngân sách B-01 D04: 500 ms cho transaction, dành 100 ms cuối cho commit/rollback hoặc hủy kết nối, tối đa 100 ms mỗi lần chờ khóa và 250 ms mỗi statement, đều giới hạn theo phần ngân sách còn lại. Lời gọi ngoài và chờ retry nằm ngoài khóa. Quá ngân sách trước khi gửi COMMIT thì hoàn nguyên; mất phản hồi sau khi gửi COMMIT thì xác minh outcome trên Core trước khi tiếp tục.

## Hiệu lực và dọn

| Tình huống | Quyền ghế và kết quả |
| --- | --- |
| ACTIVE trước hạn | Chủ hiện hành giữ đủ tập ghế. Gửi lại chỉ đọc kết quả đã ghi theo quyền. B-01 sửa đơn đủ điều kiện giữ nguyên tập và hạn. |
| ACTIVE tại/sau hạn | Tra cứu cho biết hết hiệu lực ngay cả khi trạng thái lưu chưa đổi. Ghế chỉ được giữ mới qua CREATE hợp lệ. Dọn chuyển EXPIRED và chỉ gỡ dòng quyền vẫn là HOLD của chính hold cũ, đúng suất/ghế và đã đến hạn. |
| B-08 giải phóng | Vô hiệu quyền giữ khi B-08 chốt, theo kiểm phiên bản, chủ, trạng thái mua và đúng hold. Không tính là active. Lần lặp không gỡ quyền thứ hai. |
| B-06 chuyển quyền | Không tính là hold active sau khi B-06 ghi nhận chuyển hợp lệ. Dọn cũ phải bỏ qua TICKET và mọi dòng đã đổi sang chủ/hold khác. B-02 không tạo vé, hủy vé hay quyết định trạng thái thu. |
| Tạm dừng, sau đó bác hủy | Dừng CREATE khi chờ duyệt hủy. B-05 và giao dịch đã bắt đầu áp Q45/Q47. Sau khi bác, chỉ khôi phục thao tác còn đủ điều kiện, không đổi hạn hoặc hồi sinh hold đã kết thúc. |

Worker dọn lấy các khóa theo cùng thứ tự cho các đối tượng chung, kiểm lại id/loại quyền/điều kiện và giờ DB, so số dòng và cho chạy lại an toàn. Dọn hết hạn hoặc release không xóa kết quả thao tác, xác nhận hoặc hồ sơ mua chưa rõ theo hạn riêng của B-01. Outbox gửi bù theo ID gốc. Client dùng cảnh báo để lấy lại snapshot, kể cả khi không nhận sự kiện hết hạn.

## Vòng đời thao tác

Kế thừa [B-01 đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/data-model.md#vòng-đời-thao-tác-và-dọn-dữ-liệu). Một khóa hợp lệ gắn chủ, loại lệnh và mã, canonical nội dung gồm xác nhận/báo giá/version, đích và ngữ nghĩa lệnh. Kiểm quyền trước khi tra hoặc claim. Cùng khóa/khác nội dung xung đột. PROCESSING đang chạy trả trạng thái, chỉ tiếp quản theo lease và fence của B-01. Terminal thành công hoặc từ chối bất biến, tra theo quyền dù đã qua hạn hold hoặc báo giá. Không dọn PROCESSING hoặc biến kết quả thiếu căn cứ thành terminal. Giữ cùng điều kiện tiếp nhận UUIDv7, cửa sổ ID và dọn terminal của B-01. Khi dọn và claim cạnh tranh, kiểm lại giờ DB và khóa duy nhất trước khi nhận bất kỳ mã vắng mặt nào. Kết quả X từ chối vẫn từ chối sau khi ghế trống. Khách muốn thử ý định mới phải có xác nhận và mã mới đúng điều kiện B-01.

## Migration và quay lui

- **M1.** Owner B-01/Core chọn migration kế tiếp tại baseline thực thi. Thêm một nhóm DDL booking theo [mô hình đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/data-model.md#migration-và-quay-lui), gồm nguồn version/sơ đồ, hold, cấp phát, đơn, outcome, audit/outbox và phần khác của lệnh dùng chung. Giữ nguyên 0004 và quyền sở hữu từng DB. Không có phép chuyển Map/fixture Web thành dữ liệu Core thật.
- **M2.** Runner dùng lịch sử phiên bản/checksum, một runner dưới khóa migration và cùng connection cho DDL/DML có thể rollback. Kiểm DB trống và DB có 0004 giữ dữ liệu thu hồi. Phiên bản/schema/checksum lệch phải dừng. Bằng chứng đóng gồm ngắt giữa chừng, rollback, chạy lại và lần chạy lặp không làm mất dữ liệu.
- **M3.** Nạp nguồn fixture chỉ trong DB test cô lập. Khi tích hợp nguồn thật, xác minh dữ liệu và khóa writer M-03/M-04 rồi mở luồng Core/BFF theo chặng. Luồng cũ chỉ dùng ở phạm vi fixture. Không ghép hold thật vào checkout mô phỏng. Phép đo Core dùng dữ liệu đã định danh, đường đọc theo quyền và fallback không trộn hai backend.
- **M4.** Trước khi có dữ liệu thật, tắt đường ghi mới và xác minh tương thích/khôi phục theo runbook B-01. Sau khi có hold/đơn thật, dừng tạo mới khi cần, giữ khả năng đọc/đối soát và quyền hiện có, ưu tiên bản tương thích hoặc sửa tiến về trước. Không dùng reset/restore làm mất quyền hoặc outcome đã cam kết. Rehearsal trên clone thử, không suy thành bằng chứng khôi phục thảm họa.
