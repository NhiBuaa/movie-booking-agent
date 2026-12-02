# Yêu cầu combo — Checklist rà soát B-03

- **Mục đích** Đánh giá độ rõ và độ phủ của yêu cầu trước gate Plan.
- **Ngày tạo** 2026-12-02
- **Đặc tả** [B-03 v0.1.0](../spec.md)

Người rà soát đánh dấu khi yêu cầu viết đủ rõ để nghiệm thu. Dấu `[x]` xác nhận chất lượng yêu cầu tại gate Spec.

## Phạm vi và tính nhất quán

- [ ] CHK001 Điểm kích hoạt, thời điểm kết thúc và tính tùy chọn của EP-COMBO có rõ trong B-01 không? [Consistency, Spec §FR-01, AC-04]
- [ ] CHK002 Đặc tả có phân biệt chọn lại trước xác nhận, thay đổi trên đơn chờ mua và sự cố trên phần đã mua không? [Consistency, Spec §Edge Cases, FR-04, FR-06]
- [ ] CHK003 Quyền sở hữu danh mục/giá của M-08, cung cấp tại rạp của M-09 và kiểm tra/tính giá của Core có được phân định rõ không? [Completeness, Spec §FR-02–03, Assumptions]
- [ ] CHK004 Đặc tả có giữ quyền xác nhận nội dung và ghi nhận giao dịch theo B-01 trên các kênh trực tiếp và Buaa không? [Consistency, Spec §FR-01, Non-functional Requirements]

## Độ rõ và khả năng nghiệm thu

- [ ] CHK005 Tên, thành phần, đơn giá, rạp và khoảng nhận theo ngày chiếu có đủ rõ để đối chiếu cả ca qua 0 giờ không? [Clarity, Spec §FR-02, AC-01, SC-04]
- [ ] CHK006 Các quy tắc số lượng nguyên dương, bỏ dòng và nguồn giá có xác định được cho từng loại combo không? [Clarity, Spec §FR-03, AC-03, AC-07]
- [ ] CHK007 Tổng đơn, tiền từng dòng và cách dùng phân bổ từ B-01 có tiêu chí đối chiếu khách quan cho đơn có hoặc không có combo không? [Measurability, Spec §FR-03, AC-02–04, SC-01]
- [ ] CHK008 Yêu cầu thao tác số lượng, đọc ca nhận/lỗi và bỏ qua có bao phủ cách tiếp cận của từng kênh giao diện không? [Coverage, Spec §Non-functional Requirements]

## Ngoại lệ và bàn giao

- [ ] CHK009 Từ chối nội dung cũ, lý do theo dòng và yêu cầu khách chọn lại/xác nhận lại có rõ cho cả trường hợp đổi giá mà tổng giữ nguyên hoặc rạp ngừng cung cấp không? [Coverage, Spec §FR-04, AC-05–06]
- [ ] CHK010 Đặc tả có phân biệt danh sách rỗng do Core xác nhận với dữ liệu chưa xác minh và nêu điều kiện tiếp tục đơn chỉ vé không? [Clarity, Spec §FR-05, AC-04, AC-08]
- [ ] CHK011 Yêu cầu giữ nhất quán giữa từ chối báo giá cũ và trạng thái hold/đơn có đủ rõ khi dữ liệu đổi sát xác nhận hoặc khi khách gửi lại không? [Coverage, Spec §FR-04, Non-functional Requirements, SC-02]
- [ ] CHK012 Căn cứ đã chốt cho O-04/O-07 có đủ rõ về các dòng mua, ca, số tiền và điều kiện xác nhận mua, kể cả đơn 0đ không? [Completeness, Spec §FR-06, AC-09, SC-04]
- [ ] CHK013 Đặc tả có giữ ranh giới giữa bàn giao dữ liệu và thực hiện giao, thay thế, thu/hoàn chênh lệch không? [Consistency, Spec §FR-06, Assumptions]

## Notes

- Người rà soát giữ các ô chưa đánh dấu khi còn phát hiện hoặc cần làm rõ.
- `speckit-implement` đọc trạng thái checklist. Người rà soát sở hữu các dấu kiểm.
- [Bảng tự kiểm đặc tả](requirements.md) có vòng đời riêng trong `speckit-specify` và `speckit-clarify`.
