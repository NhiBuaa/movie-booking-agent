# Checklist tính đúng đắn khi cạnh tranh và phục hồi — B-02

**Mục đích** — Rà mức đầy đủ, nhất quán và đo được của yêu cầu giữ ghế trước Plan.
**Ngày** — 2026-12-02
**Tính năng** — [B-02 v0.1.1](../spec.md) · reviewer nghiệp vụ và giao dịch Core.

**Quyền đánh dấu** — Reviewer đánh dấu `[x]` khi câu hỏi đã được đặc tả đáp ứng. Dấu tích chỉ ghi nhận chất lượng yêu cầu.

## Tính nguyên tử và quyền đặt

- [x] CHK001 Điều kiện bắt đầu, nội dung khách xác nhận và quyền đặt đã được mô tả cho mọi kênh chưa? [Độ đầy đủ, Spec FR-01–02]
- [x] CHK002 Đặc tả đã định nghĩa cách đếm 1–6 ghế vật lý, ghế lặp, cặp Sweetbox và sơ đồ áp dụng cho suất chưa? [Độ rõ, Spec FR-03, AC-03]
- [x] CHK003 Kết quả của yêu cầu thua đã nói rõ cả số ghế riêng của tập thua và sự vắng mặt của quyền giữ từng phần chưa? [Độ rõ, Spec AC-07, FR-04]
- [x] CHK004 Spec có đối chứng đủ mạnh để phân biệt tính đúng đắn với việc từ chối cả yêu cầu không tranh chấp không? [Đo được, Spec AC-08, SC-01]
- [x] CHK005 Giới hạn một lượt cho tài khoản đã bao gồm hai xác nhận khác mã, khác suất và khác thiết bị chưa? [Bao phủ, Spec AC-09, FR-05]
- [x] CHK006 Ranh giới giữ ghế và tạo đơn B-01 đã mô tả kết quả khi một phần của lần ghi không thành công chưa? [Nhất quán, Spec AC-01, FR-04]

## Thời gian và cạnh tranh với thay đổi suất

- [x] CHK007 Spec phân biệt mốc đóng nhận giữ mới T−5, thời điểm hết hạn và mốc T của B-05 chưa? [Độ rõ, Spec FR-06–07, FR-10]
- [x] CHK008 Các yêu cầu và tiêu chí có nói rõ ngay trước, tại và sau hạn, kể cả dọn trạng thái muộn không? [Bao phủ, Spec AC-05, AC-13, SC-02]
- [x] CHK009 Spec xác định hai thứ tự kết quả chấp nhận được khi giữ ghế cạnh tranh với đổi phim, giờ, phòng hoặc sơ đồ chưa? [Bao phủ, Spec AC-06, FR-07]
- [x] CHK010 Điều kiện suất đang chờ duyệt hủy và giữ nguyên thời hạn của lượt đã có có nhất quán với BR-12/BR-18/Q49 không? [Nhất quán, Spec AC-05, FR-06–07]

## Gửi lại, đổi kênh và phục hồi

- [x] CHK011 Spec phân biệt gửi lại cùng mã/cùng nội dung, xung đột nội dung và tra cứu ngoài quyền chưa? [Độ đầy đủ, Spec AC-11, FR-02, FR-08]
- [x] CHK012 Đặc tả tách kết quả gốc của thao tác khỏi trạng thái hiện hành khi qua T−5, sau hết hạn hoặc sau khi đã giải phóng chưa? [Nhất quán, Spec AC-10, AC-13, FR-09–10]
- [x] CHK013 Spec có nêu cách phục hồi khi phản hồi chưa rõ và cách tìm lại lượt giữ khi kênh đích thiếu mã thao tác không? [Bao phủ, Spec AC-10, AC-12, FR-08–09]
- [x] CHK014 Quy tắc tra cứu và tiếp nhận của B-01 có ngăn thao tác cũ trở thành lệnh mới sau khi không còn tra được kết quả không? [Độ rõ, Spec FR-08–09]
- [x] CHK015 Ba mốc gián đoạn và ngưỡng khôi phục có điểm bắt đầu/kết thúc và bằng chứng phân biệt trước/sau ghi bền không? [Đo được, Spec AC-14, SC-04]
- [x] CHK016 Tiêu chí cạnh tranh, gửi lặp và mất phản hồi quy định số vòng và trạng thái phải đối chiếu chưa? [Đo được, Spec SC-01, SC-03]
- [x] CHK017 Tiêu chí tải có nêu rõ phép đo tích hợp B-01 và tách từ chối đúng khỏi lỗi hệ thống chưa? [Đo được, Spec SC-05]

## Điểm bàn giao

- [x] CHK018 Spec nêu đầu vào có thẩm quyền từ A-02 và M-03/M-04, cùng điều kiện tiếp tục sau xác minh email chưa? [Phụ thuộc, Spec AC-04, FR-02–03]
- [x] CHK019 Điểm bàn giao B-08 và B-05/B-06 có giữ riêng trạng thái quyền giữ và kết quả mua chưa rõ không? [Nhất quán, Spec AC-15, FR-10]
- [x] CHK020 Quan hệ bắt buộc với B-01 đã làm rõ ai sở hữu hợp đồng, đơn chờ và kết quả thao tác chung chưa? [Phụ thuộc, Spec FR-04, FR-08, FR-10]

## Quyền hiện hành và ranh giới chat

- [x] CHK021 Spec có nêu rõ thiếu căn cứ kiểm phiên chặn cả ghi mới và đọc riêng, ngay khi token còn hạn, cùng đối chứng phiên đủ quyền không? [Bao phủ, Spec FR-02, AC-16, SC-06]
- [x] CHK022 Yêu cầu có phân biệt thu hồi có hiệu lực trước/sau ghi, ngoài phạm vi thu hồi, và cấm tự hủy, gia hạn hoặc phát lại do phiên không? [Nhất quán, Spec FR-02, AC-17, SC-06]
- [x] CHK023 Spec có phân biệt đề xuất, xác nhận phiên bản Core, thực thi bởi app/BFF, kiểm lại tại Core và việc báo kết quả đã xác minh, với giới hạn credential của Agent/model không? [Độ đầy đủ, Spec FR-01, AC-18, SC-06]
- [x] CHK024 Yêu cầu về kết quả nguyên tử có định nghĩa đúng một hold, một đơn chờ và kết quả cùng ghi bền, cùng 0 bản ghi mồ côi khi thua hoặc gián đoạn không? [Độ rõ, Spec FR-04, AC-07–09, AC-14, SC-01]
- [x] CHK025 Đặc tả có nêu cả từ chối dứt khoát được trả lại sau khi ghế trống, phạm vi loại lệnh và điều kiện nhận một ý định thực sự mới không? [Bao phủ, Spec FR-08–09, AC-11, AC-19]
- [x] CHK026 Vòng đời có phân biệt hết hạn, giải phóng B-08, chuyển thành quyền vé B-06 và điều kiện mở lại sau khi bác hủy suất không? [Nhất quán, Spec FR-05–07, AC-20–21]

## Ghi chú

Ghi phát hiện kèm mã CHK và đoạn yêu cầu liên quan. [Checklist tự rà của tác giả](requirements.md) có vòng đời riêng.
