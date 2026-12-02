# Checklist chuyên đề — Quyền, trạng thái và vé lưu B-07

**Mục đích** Rà yêu cầu bảo vệ dữ liệu, hiển thị đúng trạng thái, và xuất trình offline ở gate Spec.

**Ngày tạo** 2026-12-02

**Feature** [B-07 v0.1](../spec.md)

**Người đánh dấu** Reviewer của Spec. Mục `[x]` thể hiện yêu cầu đã được rà và đạt mục tương ứng.

## Đầy đủ và nhất quán về quyền

- [ ] CHK001 Có quy tắc cùng chủ áp dụng cho lịch sử, các đợt tiếp theo, truy cập trực tiếp chi tiết và vé không? [Đầy đủ, Spec FR-001/AC-01–AC-04]
- [ ] CHK002 Kết quả công khai khi đơn sai chủ và khi không tồn tại có yêu cầu tương đương về lộ thông tin không? [Rõ, Spec FR-002/AC-02]
- [ ] CHK003 Quyền xuất trình bằng QR nhóm và quyền xem đơn có ranh giới rõ ràng không? [Nhất quán, Spec FR-001/FR-006/AC-02/AC-07]
- [ ] CHK004 Quyền của tài khoản chờ đóng và việc từ chối khi quyền hiện hành chưa kiểm được có điều kiện phân biệt được không? [Biên, Spec AC-03/AC-04/FR-008]

## Độ rõ của trạng thái và bằng chứng

- [ ] CHK005 Các yêu cầu có phân biệt trạng thái hold, kết quả mua có tiền/0đ, phát hành và điều kiện xuất trình QR không? [Rõ, Spec AC-05/AC-06]
- [ ] CHK006 Có xác định cách diễn đạt cho đơn có ghế đã soát, đã hủy và còn quyền cùng lúc, kể cả khi lịch sử soát cần giữ sau hủy suất không? [Bao phủ, Spec AC-07/FR-007]
- [ ] CHK007 Có phân biệt số tiền phải trả, thực trả, đã hoàn/đang hoàn và khoản chưa có kết quả, với nguồn R-04 rõ không? [Nhất quán, Spec AC-08/FR-004/FR-007]
- [ ] CHK008 Yêu cầu có phân biệt dữ liệu lần cuối, kết quả chưa rõ, trống sau khi đọc thành công và sự cố dịch vụ không? [Rõ, Spec AC-04/AC-09/FR-008]
- [ ] CHK009 Có tiêu chí đo riêng quyền, độ đúng trạng thái, khả năng tiếp cận và độ trễ không? [Đo được, Spec SC-001–SC-006]

## Ranh giới bản vé lưu

- [ ] CHK010 Điều kiện lưu, điều kiện mở lại, dấu hiệu bản cũ và phần dữ liệu tối thiểu có được mô tả và truy tới ADR-0023 không? [Đầy đủ, Spec AC-10/FR-009]
- [ ] CHK011 Cách ly tài khoản, đăng xuất khi offline, Back, dữ liệu đến muộn, bản hỏng/hết hạn và phục hồi quyền có được quy định không? [Biên, Spec AC-11–AC-13/FR-010]
- [ ] CHK012 Giới hạn dữ liệu cục bộ và kiểm từng ghế online của nhân viên có nhất quán khi quyền đã thay đổi lúc điện thoại offline không? [Nhất quán, Spec AC-10/AC-13/SC-004]
- [ ] CHK013 Các quyết định còn cần duyệt về vòng đời bản lưu có phân biệt với quy tắc quyền sử dụng đã có không? [Giả định, Spec Assumptions]

## Phạm vi kênh và phụ thuộc

- [ ] CHK014 Phạm vi Buaa của đợt này đã rõ, kèm ranh giới kiểm quyền, kết quả tối thiểu và dữ liệu bị BR-34 cấm cho đợt sau chưa? [Phạm vi, Spec Clarifications]
- [ ] CHK015 Các phần dùng lại từ B-01, B-05/B-06, O-01/O-05 và R-04 có phân biệt rõ với hành vi do B-07 bổ sung không? [Phụ thuộc, Spec Dependencies]

## Notes

- Đây là checklist chất lượng yêu cầu. Xem [checklist chung](requirements.md) để đối chiếu kết quả self-review của Spec Kit.
