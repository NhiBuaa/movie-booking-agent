# Checklist review yêu cầu ưu đãi B-04

- **Mục đích** · Đánh giá chất lượng [đặc tả](../spec.md) trước Gate Plan.
- **Ngày** · 2026-12-02
- **Chủ sở hữu đánh giá** · Reviewer độc lập đánh dấu khi yêu cầu đã đủ rõ và có thể nghiệm thu.

## Phạm vi và quyền dùng mã

- [ ] CHK001 Có định nghĩa rõ EP-VOUCHER tùy chọn và đường tiếp tục B-01 cho đơn chỉ vé hoặc có combo không? [FR-01, AC-01]
- [ ] CHK002 Có nói rõ giới hạn một mã, kể cả voucher đổi điểm, và phân biệt chọn thêm, bỏ và thay mã không? [FR-01, AC-02]
- [ ] CHK003 Có quy định đủ lỗi sai, hết hạn, đã dùng, hết lượt, thu hồi, khác chủ, lỗi tra cứu tạm thời và giới hạn thông tin được tiết lộ không? [FR-02, AC-03/22]
- [ ] CHK004 Có phân biệt chính sách công bố M-02 với quyền, điều kiện lúc cấp và thu hồi voucher của L-02 không? [FR-12, AC-04]

## Chọn và phân bổ ưu đãi

- [ ] CHK005 Giới hạn một ưu đãi tự động/dòng và điều kiện chồng trên cùng dòng có diễn đạt nhất quán không? [FR-03, AC-05/06]
- [ ] CHK006 Có định nghĩa đúng cơ sở ngưỡng đơn, cơ sở mã, trần, thứ tự tính và làm tròn đến đồng không? [FR-03/05, AC-05/08/09]
- [ ] CHK007 Có định nghĩa phương án ưu tiên theo mã khách chọn, lựa chọn không mã khi lợi hơn và việc khách quyết định khi xung đột hoặc hết phương án hợp lệ không? [FR-04, AC-06/10]
- [ ] CHK008 Có tách thứ tự chọn phương án đồng hạng và thứ tự chia đồng lẻ, đồng thời ràng buộc phân bổ trước khi khách xác nhận không? [Clarifications, FR-04/05/06, AC-07/08]
- [ ] CHK009 Có đủ tiêu chí bảo toàn tổng, trần, không âm, phạm vi dòng, Sweetbox và thứ tự không phụ thuộc đầu vào không? [FR-05, AC-08/09, SC-02]
- [ ] CHK010 Có phân biệt mã giảm 0đ, dòng được phân bổ 0đ và đơn có tổng 0đ không? [FR-04/08/09/11, AC-10/16/18]

## Ghi nhận, cạnh tranh và tích hợp

- [ ] CHK011 Có rõ thời điểm giá thay đổi, giá được giữ, lúc báo lại toàn đơn và trường hợp tổng bằng nhau vẫn cần xác nhận không? [FR-06/07, AC-11/12]
- [ ] CHK012 Có tách báo giá, dành, trả, chuyển giao và tiêu lượt, gồm hạn trước khi bắt đầu mua và khi kết quả chưa rõ không? [FR-08/09, AC-13…AC-16]
- [ ] CHK013 Tiêu chí cho sửa/bỏ, mất lượt và hai lệnh mua cạnh tranh có ràng buộc trạng thái lưu của cả yêu cầu thắng và thua không? [FR-08/09, AC-13/14/15]
- [ ] CHK014 Hợp đồng 0đ với B-05/B-06 có đủ xác nhận riêng, quyền tại mốc ghi, thử lại và kết quả khi hết hạn không? [FR-09, AC-16]
- [ ] CHK015 Ranh giới B-01/B-03 có nguồn ghim, chủ sở hữu và cách giữ điểm còn mở nhất quán không? [Assumptions, nguồn đối chiếu]

## Hủy, phục hồi và yêu cầu phi chức năng

- [ ] CHK016 Dữ liệu gốc và tiêu chí hủy một phần có đủ để tính nghĩa vụ hoàn, kể cả 0đ, mà không định giá lại không? [FR-10, AC-17]
- [ ] CHK017 Có nêu đủ phần còn hưởng, quyền đã dùng, mã còn/hết hạn, xử lý trễ, ngoại lệ sự cố và chống cấp bù lặp không? [FR-11, AC-18/19]
- [ ] CHK018 Phục hồi sau mất phản hồi/restart, quyền, bảo mật, kiểm toán, trợ năng, hiệu năng và cô lập AI có nguồn và kết quả quan sát rõ không? [NFR-B04-01…03, AC-20/21, SC-05]

## Ghi chú

Các ô trên do reviewer đánh dấu khi chất lượng yêu cầu đạt. [Tự rà của tác giả](requirements.md) ghi riêng.
