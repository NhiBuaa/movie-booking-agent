# Checklist chuyên đề — Quyền, trạng thái và vé lưu B-07

**Mục đích** Rà yêu cầu bảo vệ dữ liệu, hiển thị đúng trạng thái, và xuất trình offline ở gate Spec.

**Ngày tạo** 2026-12-02

**Feature** [B-07 v0.2](../spec.md)

**Người đánh dấu** Reviewer của Spec. Mục `[x]` thể hiện yêu cầu đã được rà và đạt mục tương ứng.

## Đầy đủ và nhất quán về quyền

- [x] CHK001 Có quy tắc cùng chủ áp dụng cho lịch sử, các đợt tiếp theo, truy cập trực tiếp chi tiết và vé không? [Đầy đủ, Spec FR-001/AC-01–AC-04]
- [x] CHK002 Kết quả công khai khi đơn sai chủ và khi không tồn tại có yêu cầu tương đương về lộ thông tin không? [Rõ, Spec FR-002/AC-02]
- [x] CHK003 Quyền xuất trình bằng QR nhóm và quyền xem đơn có ranh giới rõ ràng không? [Nhất quán, Spec FR-001/FR-006/AC-02/AC-07]
- [x] CHK004 Quyền của tài khoản chờ đóng và việc từ chối khi quyền hiện hành chưa kiểm được có điều kiện phân biệt được không? [Biên, Spec AC-03/AC-04/FR-008]

## Độ rõ của trạng thái và bằng chứng

- [x] CHK005 Các yêu cầu có phân biệt trạng thái hold, kết quả mua có tiền/0đ, phát hành và điều kiện xuất trình QR không? [Rõ, Spec AC-05/AC-06]
- [x] CHK006 Có xác định cách diễn đạt cho đơn có ghế đã soát, đã hủy và còn quyền cùng lúc, kể cả khi lịch sử soát cần giữ sau hủy suất không? [Bao phủ, Spec AC-07/FR-007]
- [x] CHK007 Có phân biệt số tiền phải trả, thực trả, đã hoàn/đang hoàn và khoản chưa có kết quả, với nguồn R-04 rõ không? [Nhất quán, Spec AC-08/FR-004/FR-007]
- [x] CHK008 Yêu cầu có phân biệt dữ liệu lần cuối, kết quả chưa rõ, trống sau khi đọc thành công và sự cố dịch vụ không? [Rõ, Spec AC-04/AC-09/FR-008]
- [x] CHK009 Có tiêu chí đo riêng quyền, độ đúng trạng thái, khả năng tiếp cận và độ trễ không? [Đo được, Spec SC-001–SC-006]

## Ranh giới bản vé lưu

- [x] CHK010 Điều kiện lưu, điều kiện mở lại, dấu hiệu bản cũ và phần dữ liệu tối thiểu có được mô tả và truy tới ADR-0023 không? [Đầy đủ, Spec AC-10/FR-009]
- [x] CHK011 Cách ly tài khoản, đăng xuất khi offline, Back, dữ liệu đến muộn, bản hỏng/hết hạn và phục hồi quyền có được quy định không? [Biên, Spec AC-11–AC-13/FR-010]
- [x] CHK012 Giới hạn dữ liệu cục bộ và kiểm từng ghế online của nhân viên có nhất quán khi quyền đã thay đổi lúc điện thoại offline không? [Nhất quán, Spec AC-10/AC-13/SC-004]
- [x] CHK013 Các quyết định còn cần duyệt về vòng đời bản lưu có phân biệt với quy tắc quyền sử dụng đã có không? [Giả định, Spec Assumptions]

## Phạm vi kênh và phụ thuộc

- [x] CHK014 Phạm vi Buaa của đợt này đã rõ, kèm ranh giới kiểm quyền, kết quả tối thiểu và dữ liệu bị BR-34 cấm cho đợt sau chưa? [Phạm vi, Spec Clarifications]
- [x] CHK015 Các phần dùng lại từ B-01, B-05/B-06, O-01/O-05 và R-04 có phân biệt rõ với hành vi do B-07 bổ sung không? [Phụ thuộc, Spec Dependencies]

## Tiêu chí bổ sung cho lượt rà lại Specify

- [x] CHK016 Yêu cầu có tách quyền xuất trình, quyền từng ghế và quyền combo, gồm ca chỉ còn combo sau khi tất cả ghế đã soát, cả hai quyền, chỉ còn ghế, hết ca và hết mọi quyền không? [Bao phủ, Spec FR-006/AC-14/SC-002]
- [x] CHK017 Hành vi bản vé lưu khi QR chỉ còn mục đích nhận combo có giữ ranh giới xuất trình offline và ghi nhận giao combo online không? [Nhất quán, Spec FR-009/AC-10/AC-13/AC-14/SC-004]
- [x] CHK018 Có phân biệt cụ thể hết phiên thông thường, mất mạng/thiếu căn cứ xác minh, đăng xuất, đổi tài khoản, thu hồi đã biết, hết hạn bản lưu và điều kiện mở kho đúng tài khoản không? [Đầy đủ, Spec FR-008–FR-010/AC-10–AC-13/AC-17]
- [x] CHK019 Sau đổi ghế, yêu cầu có tách thành công, thất bại và chưa rõ, giữ quyền ghế không đổi, tiền/ưu đãi/combo, và quy định kết quả khi đồng bộ lại bản lưu mà giữ OPEN-05 không? [Bao phủ, Spec FR-004/FR-007/FR-010/FR-012/AC-15]
- [x] CHK020 Yêu cầu có giữ trạng thái Core mới, chặn QR đã vô hiệu và giữ bản lưu mới khi phản hồi cũ của cùng đơn, tài khoản, phiên đến sau không? [Nhất quán, Spec FR-008/FR-010/AC-16/SC-003]
- [x] CHK021 Tiêu chí có tách benchmark API Core khỏi tác vụ hiển thị, quy định phân vị, cỡ mẫu, tỷ lệ lỗi và đánh giá từng đợt độc lập không? [Đo được, Spec SC-006]
- [x] CHK022 Tiêu chí có tách việc máy quét đọc QR theo S16 trên Web, Mobile online và bản lưu Mobile với việc Core chấp nhận quyền không? [Đo được, Spec FR-013/AC-18/SC-007]

## Notes

- Đây là checklist chất lượng yêu cầu. Xem [checklist chung](requirements.md) để đối chiếu kết quả self-review của Spec Kit.
