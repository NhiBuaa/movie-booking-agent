# Checklist chất lượng yêu cầu thanh toán — B-05

**Mục đích** · Review yêu cầu tại gate Spec, tập trung vào tác dụng phụ, trạng thái chưa rõ và phần bàn giao

**Ngày** · 2026-12-02

**Feature** · [Đặc tả B-05](../spec.md)

**Quyền đánh dấu** · Reviewer đánh dấu `[x]` khi tiêu chí chất lượng yêu cầu đã được xem xét và đạt. Nội dung kiểm chứng thực thi thuộc các ca nghiệm thu và kế hoạch kiểm chứng.

## Quyền, tổng tiền và thời hạn

- [x] CHK001 · Spec đã nêu đầy đủ điều kiện chủ đơn, phiên, quyền mua, bản chốt và xác nhận, kể cả quyền đọc kết quả sau mất phản hồi chưa? [Độ đầy đủ, FR-01/02 và AC-03/04]
- [x] CHK002 · Yêu cầu có phân biệt thời điểm dừng tạo hold, hạn hold gốc, giờ chiếu và thời điểm suất chờ duyệt hủy, kể cả ca đúng mốc và mở lại không? [Độ rõ, FR-03 và AC-05]
- [x] CHK003 · Spec có quy định lựa chọn theo đúng số tiền đã xác minh, tình huống thiếu kênh và khoản dương nhỏ, đồng thời giữ nguyên tổng và hạn gốc không? [Độ đầy đủ, FR-04 và AC-02]

## Lặp, tranh chấp và kết quả chưa rõ

- [x] CHK004 · Yêu cầu có phân biệt gửi lại cùng mã/nội dung, đổi nội dung dưới cùng mã, mã khác cùng lần bắt đầu và ý định mới sau kết luận dứt khoát không? [Độ rõ, FR-06/09 và AC-09/13]
- [x] CHK005 · Spec có chỉ rõ giới hạn tiếp tục sau lỗi trước khi gửi, sau khi có thể đã gửi, và sau kết quả tra cứu vắng mặt hoặc chưa kết luận không? [Độ bao phủ, FR-07 và AC-10]
- [x] CHK006 · Yêu cầu có nhất quán về kết quả ở cả hai thứ tự bắt đầu mua với sửa hoặc bỏ đơn, kể cả tổng của bản sửa bằng bản cũ không? [Tính nhất quán, FR-08 và AC-12]
- [x] CHK007 · Spec có diễn tả riêng trạng thái hold, tín hiệu quay về cổng và kết quả Core, cùng đường tiếp tục khi Buaa gián đoạn không? [Độ rõ, FR-07/11 và AC-11/14]
- [x] CHK008 · Bộ tiêu chí có định lượng tác dụng phụ, giữ hạn và sai quyền, kể cả khi thao tác hợp lệ vẫn phải tiến được không? [Khả năng đo, SC-01–SC-04 và NFR-B05-01/02]

## Hai nhánh và bàn giao

- [x] CHK009 · Nhánh 0đ có yêu cầu xác nhận riêng, không phát sinh tác dụng phụ tiền, và nêu mốc B-06 kiểm lại ưu đãi/quyền ghế/lượt không? [Độ đầy đủ, FR-05/08 và AC-06–AC-08]
- [x] CHK010 · Spec có nêu rõ dữ liệu và quyền ở biên B-05/B-06/R-03, kể cả kết quả chưa rõ và khoản đã thu khi mất quyền ghế không? [Ranh giới, FR-10 và AC-11]
- [x] CHK011 · Yêu cầu có tách chính sách sản phẩm đã duyệt khỏi phụ thuộc merchant/cổng còn mở, đồng thời nêu trạng thái của nguồn B-01/B-04/B-06 không? [Phụ thuộc, Assumptions và AC-02]

## Audit và thu hồi voucher

- [x] CHK012 · Yêu cầu có phân biệt collector lỗi, mất khả năng giữ bền và phục hồi, đồng thời nêu cách xử lý kết quả bên ngoài đã xảy ra với 0 tác dụng phụ trùng không? [Độ đầy đủ, NFR-B05-04, SC-05 và AC-15–AC-17]
- [x] CHK013 · Yêu cầu có phân biệt thu hồi đã có hiệu lực, Q107 đang hoãn và voucher tự hết hạn, đồng thời giữ quyền xét lại của L-10 không? [Độ rõ, FR-12, SC-06 và AC-18–AC-20]

## Notes

`speckit-checklist` tạo checklist này cho lượt review trên PR. `speckit-implement` chỉ đọc trạng thái các mục.
