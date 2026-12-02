# Checklist review yêu cầu ưu đãi B-04

- **Mục đích** · Đánh giá chất lượng [đặc tả](../spec.md) trước Gate Plan.
- **Ngày** · 2026-12-02
- **Chủ sở hữu đánh giá** · Reviewer độc lập đánh dấu khi yêu cầu đã đủ rõ và có thể nghiệm thu.

## Phạm vi và quyền dùng mã

- [ ] CHK001 Có định nghĩa rõ EP-VOUCHER tùy chọn và đường tiếp tục B-01 cho đơn chỉ vé hoặc có combo không? [FR-01, AC-01]
- [ ] CHK002 Có nói rõ giới hạn một mã, kể cả voucher đổi điểm, và phân biệt chọn thêm, bỏ và thay mã không? [FR-01, AC-02]
- [ ] CHK003 Có quy định đủ lỗi sai, hết hạn, đã dùng, hết lượt, thu hồi, khác chủ, lỗi tra cứu tạm thời và giới hạn thông tin được tiết lộ không? [FR-02, AC-03/22]
- [ ] CHK004 Có phân định chính sách M-02/M-10, đổi điểm và cấp voucher L-02, đề nghị L-09, duyệt sửa sai/điều kiện cấp bù L-10 và việc B-04 dùng kết quả có hiệu lực không? [FR-12, AC-04/23/26/32, ranh giới nghiệp vụ]

## Chọn và phân bổ ưu đãi

- [ ] CHK005 Giới hạn một ưu đãi tự động/dòng, điều kiện chồng trên cùng dòng và điều kiện áp mã trên dòng khác khi chỉ một phần đơn xung đột có nhất quán không? [FR-03/04, AC-05/06/33, B04-Q3]
- [ ] CHK006 Có định nghĩa đúng cơ sở ngưỡng đơn, cơ sở mã, trần, thứ tự tính và làm tròn đến đồng không? [FR-03/05, AC-05/08/09]
- [ ] CHK007 Có định nghĩa phương án ưu tiên theo mã khách chọn, lựa chọn không mã khi lợi hơn và việc khách quyết định khi xung đột hoặc hết phương án hợp lệ không? [FR-04, AC-06/10/33]
- [ ] CHK008 Có tách thứ tự chọn phương án đồng hạng và thứ tự chia đồng lẻ, đồng thời ràng buộc phân bổ trước khi khách xác nhận không? [Clarifications, FR-04/05/06, AC-07/08]
- [ ] CHK009 Có đủ tiêu chí bảo toàn tổng, trần, không âm, phạm vi dòng, Sweetbox và thứ tự không phụ thuộc đầu vào không? [FR-05, AC-08/09, SC-02]
- [ ] CHK010 Có phân biệt mã giảm 0đ, dòng được phân bổ 0đ và đơn có tổng 0đ không? [FR-04/08/09/11, AC-10/16/18]

## Ghi nhận, cạnh tranh và tích hợp

- [ ] CHK011 Có rõ thời điểm giá thay đổi, giá được giữ, lúc báo lại toàn đơn và trường hợp tổng bằng nhau vẫn cần xác nhận không? [FR-06/07, AC-11/12]
- [ ] CHK012 Có tách báo giá, dành, trả, chuyển giao và tiêu lượt, gồm hạn trước khi bắt đầu mua và khi kết quả chưa rõ không? [FR-08/09, AC-13…AC-16, AC-23…AC-26]
- [ ] CHK013 Tiêu chí cho sửa/bỏ, mất lượt và hai lệnh mua cạnh tranh có ràng buộc trạng thái lưu của cả yêu cầu thắng và thua không? [FR-08/09, AC-13/14/15]
- [ ] CHK014 Yêu cầu 0đ có phân biệt thu hồi có hiệu lực trước mua, hết hold/hạn mã lúc ghi, yêu cầu Q107 khi giao dịch đang xử lý/chưa rõ và kết quả dứt khoát không? Có đủ xác nhận riêng, trả kết quả khi lặp và giới hạn không gọi cổng, ghi khoản thu giả hay đối soát thu muộn không? [FR-07/08/09/12, AC-16/23/24/25/26]
- [ ] CHK015 Ranh giới B-01/B-03 có nguồn ghim, chủ sở hữu và cách giữ điểm còn mở nhất quán không? [Assumptions, nguồn đối chiếu]

## Hủy, phục hồi và yêu cầu phi chức năng

- [ ] CHK016 Dữ liệu gốc và tiêu chí hủy một phần có đủ để tính nghĩa vụ hoàn, kể cả 0đ, mà không định giá lại không? [FR-10, AC-17]
- [ ] CHK017 Có tiêu chí riêng cho khôi phục lượt gốc khi còn hạn, cấp bù khi hết hạn đủ Q82/Q86, tự hủy xử lý đúng hạn, sự cố giữ lịch sử soát, phần hưởng giữ lại, điều chỉnh Q87 và chống khôi phục/cấp bù lặp không? [FR-11/12, AC-18/19/27/28/29/30/31/32, SC-04]
- [ ] CHK018 Phục hồi sau mất phản hồi/restart, quyền, bảo mật, kiểm toán, trợ năng, hiệu năng và cô lập AI có nguồn và kết quả quan sát rõ không? [NFR-B04-01…03, AC-20/21, SC-05]

## Ghi chú

Các ô trên do reviewer đánh dấu khi chất lượng yêu cầu đạt. [Tự rà của tác giả](requirements.md) ghi riêng.

## Rà bổ sung B04-Q3

- [ ] CHK019 Spec có nêu rõ dòng xung đột giữ ưu đãi tự động vẫn tính vào tổng dùng để xét ngưỡng mua, đồng thời dòng đó nằm ngoài cơ sở tính giảm và phân bổ voucher không? [Clarity, FR-03/05, AC-05/33]
- [ ] CHK020 AC-33 có nêu đủ điều kiện chương trình và số giảm, số thực trả của từng dòng cho cả trường hợp được áp theo phần và bắt buộc áp cả hai dòng, để phân biệt hai kết quả 110.000đ và 120.000đ không? [Measurability, B04-Q3, AC-33, SC-02]
- [ ] CHK021 Quy tắc chọn phương án ở FR-04 có giữ ưu tiên mã giảm dương hợp lệ theo B01-R2 khi phương án bỏ ưu đãi tự động và phương án chỉ áp mã lên phần còn lại cùng được phép không? [Consistency, B01-R2, FR-03/04, AC-33]
- [ ] CHK022 Quy tắc lưu phân bổ và khôi phục voucher có nhất quán với B04-Q3, để dòng giữ ưu đãi tự động và nhận 0đ từ mã không bị tính là phần hưởng voucher khi hủy không? [Coverage, B04-Q2/Q3, FR-10/11, AC-18/33]

## Rà bổ sung B04-Q4

- [ ] CHK023 B04-Q4 có phân biệt quyền hiện hành của voucher gốc với lịch sử sử dụng, lượt chưa khôi phục, hết hạn và voucher cấp bù khác ID không? [FR-09/11/12, AC-34/36/39]
- [ ] CHK024 Core có phải kiểm mọi thao tác chưa kết luận của đúng voucher kể cả sau 0đ hết hạn/dọn quyền, và chỉ xét lại Q107 khi đủ mọi điều kiện không? [AC-35/37/39]
- [ ] CHK025 Quyền L-10, ledger Hội viên, hoàn phần điểm đúng theo Q108 và chống xử lý lặp phần sai có rõ cả ở retry và khi đã từng thực thi Q105 không? [AC-34/36/37/38]
- [ ] CHK026 Có đối chứng Q80/Q83, mua lại, cạnh tranh hai thứ tự, rollback và khôi phục sau restart, đồng thời giữ lịch sử soát và phạm vi Q109 không? [AC-34…AC-39]
