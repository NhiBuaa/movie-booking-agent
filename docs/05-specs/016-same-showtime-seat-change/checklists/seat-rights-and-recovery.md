# Checklist yêu cầu về quyền ghế và phục hồi — B-09

- **Mục đích** Giúp reviewer rà yêu cầu nghiệp vụ rủi ro cao ở gate Spec.
- **Ngày tạo** 2026-12-03 · **Phiên bản** 0.4 · **Trạng thái** Bản thảo chờ reviewer
- **Phạm vi** Đổi một phần/toàn bộ, tranh chấp quyền và phục hồi trên ba kênh.
- **Nguồn** [Đặc tả B-09](../spec.md) và [NFR-COR-01/NFR-DUR-01/NFR-DR-01](../../nfr/recovery-and-correctness.md).

Reviewer đánh dấu từng mục khi nội dung yêu cầu đã đáp ứng câu hỏi.

## Quyền ghế và phạm vi

- [x] CHK001 Yêu cầu có mô tả cùng suất, cùng số lượng/loại, cả cặp Sweetbox, lựa chọn một phần và ánh xạ một-một của nội dung đã xác nhận trên cả ba kênh? [Độ rõ, FR-001–FR-004, AC-20–AC-24, SC-001–SC-002]
- [x] CHK002 Yêu cầu có phân biệt vé gốc, vé thay thế và lượt đổi của cặp, kể cả khi hai lệnh khác mã tranh cùng vé? [Tính nhất quán, FR-004, AC-09]
- [x] CHK003 Yêu cầu có nêu đủ tiền thực trả, phân bổ ưu đãi, combo, điểm và ca vé 0đ? [Độ đầy đủ, FR-006, AC-04]
- [x] CHK004 Yêu cầu có phân biệt quyền nguồn, quyền đích, phần ngoài tập, QR lưu và quyền hiện hành ở B-07/O-01/O-05? Quy tắc về QR cũ có khớp quyết định [OPEN-05/QR](../spec.md#làm-rõ-yêu-cầu)? [Tính nhất quán, FR-008, AC-13]
- [x] CHK005 Yêu cầu có chốt việc dành riêng ghế đích hay cạnh tranh khi xác nhận, với TTL được duyệt nếu dùng giữ ghế? [Độ rõ, FR-002, AC-03, AC-08, quyết định OPEN-05/HOLD]

## Cạnh tranh và mốc nghiệp vụ

- [x] CHK006 Điều kiện xác nhận có nêu đúng chủ, trạng thái vé/suất và mốc trước, đúng, sau T−30? Đặc tả có phân biệt ghế khả dụng khi xem với ghế khả dụng tại lần kiểm quyết định của Core, trước khi giải phóng quyền nguồn? [Khả năng đo, FR-002, FR-003, AC-05–AC-08, AC-23–AC-26]
- [x] CHK007 Các ca lỗi trước ghi nhận và tranh B-02/B-06 hoặc B-09 khác có kết quả quan sát cho toàn bộ quyền nguồn/đích, lượt và thông báo? [Độ bao phủ, FR-005, AC-08–AC-09, AC-20–AC-26]
- [x] CHK008 Đặc tả có tách các thứ tự hợp lệ ở điểm giao soát, hủy vé và hủy suất, gồm mở lại sau từ chối lẫn phần ghế ngoài tập? [Tính nhất quán, FR-005, FR-007–FR-008, AC-07, AC-10–AC-13]

## Gửi lặp, phục hồi và thông báo

- [x] CHK009 Yêu cầu có đủ cùng mã/cùng nội dung, cùng mã/khác nội dung, tra cứu đúng quyền, còn xử lý và chưa rõ sau mất phản hồi hoặc đổi kênh? [Độ bao phủ, FR-009–FR-010, AC-14–AC-17]
- [x] CHK010 Yêu cầu có tách kết quả thao tác lịch sử khỏi quyền hiện hành, và nêu rõ Core quyết định, ứng dụng/BFF xác minh bằng chứng theo Constitution, Buaa chỉ báo thành công sau xác minh? [Độ rõ, FR-010, AC-12, AC-15, AC-17, AC-22, SC-006]
- [x] CHK011 Yêu cầu có nêu lỗi N-01 và gửi lặp mà không thay đổi quyền/lượt, đồng thời tách ba mốc DUR-01…DUR-03 khỏi bài mất Core DB, với kỳ vọng bảo toàn kết quả đã lưu và mốc ≤ 5 phút cho từng bài đủ điều kiện? [Độ bao phủ, AC-18–AC-19, SC-004]
- [x] CHK012 Bộ nghiệm thu có ca thành công, từ chối đúng, 0 vi phạm, kết quả lưu và tác dụng phụ, cùng điều kiện dữ liệu thử cô lập? [Khả năng đo, SC-001–SC-006]
- [x] CHK013 Có đủ tiêu chí cho nguồn/đích trùng, thiếu cặp, chọn lại ghế nguồn, đích thuộc vé ngoài tập, hoán đổi hoặc chuỗi trong tập, và từ chối nguyên tử khi một đích không đủ điều kiện? [Độ bao phủ, FR-001, FR-003–FR-005, AC-20–AC-21, AC-23–AC-26, SC-002, quyết định OPEN-05/MAPPING]
