# Checklist yêu cầu giao dịch — B-01 Lập đơn đặt vé

- **Mục đích** Rà độ đầy đủ, rõ ràng, nhất quán và đo được của yêu cầu trước khi duyệt spec.
- **Ngày** 2026-12-02
- **Phạm vi** [Spec v0.1.0](../spec.md), [nguồn và phụ thuộc](../sources.md).
- **Quyền đánh dấu** Reviewer đánh dấu `[x]` khi chất lượng yêu cầu tương ứng đã đạt qua review. Bản tự rà của tác giả nằm ở [requirements.md](requirements.md).

## Phạm vi và nguyên tử

- [ ] CHK001 Luồng chỉ có vé và vị trí tùy chọn của EP-COMBO, EP-VOUCHER trước xác nhận tổng đã được mô tả rõ chưa? [Completeness, US1–US3, FR-03/07/08]
- [ ] CHK002 Điều kiện tạo hold và đơn có chỉ rõ chủ tài khoản, phiên hiện hành, xác minh email và điều kiện vào rạp không? [Completeness, FR-01–03, AC-06/14/15]
- [ ] CHK003 Giới hạn 1–6, hai ghế của Sweetbox, sơ đồ theo từng phòng và một hold hiệu lực mỗi tài khoản đã rõ chưa? [Clarity, FR-02/04, AC-03/07]
- [ ] CHK004 Ca cạnh tranh có định nghĩa cả quyền của bên thắng, 0 giữ một phần cho bên thua và đối chứng hai tập rời không? [Coverage, FR-03/04, AC-02, SC-02]
- [ ] CHK005 Các mốc T−5, TTL 300 giây, thời điểm bằng hạn và thời điểm dừng bắt đầu mua có được phân biệt không? [Clarity, FR-05, AC-04]

## Giá, combo và voucher

- [ ] CHK006 Yêu cầu có phân biệt thay đổi trước khi lập đơn với thay đổi sau khi đã chốt giá, kể cả thay đổi nội dung mà tổng bằng nhau không? [Consistency, FR-03/13, AC-13/17]
- [ ] CHK007 Giá chốt của phiên bản đang giữ và thời điểm cần báo giá mới khi khách chủ động sửa đã rõ chưa? [Clarity, FR-13, AC-17]
- [ ] CHK008 Yêu cầu combo có chỉ rõ nguồn giá chuỗi, cờ cung cấp theo rạp, ca nhận qua 0 giờ và phục hồi trên hold gốc khi tắt combo không? [Completeness, FR-07/14, AC-08/09/18]
- [ ] CHK009 Các loại mã không hợp lệ, trần/phạm vi, mã riêng tài khoản và cách khách sửa lựa chọn có được mô tả đủ không? [Coverage, FR-08, AC-11]
- [ ] CHK010 Yêu cầu có chỉ rõ một mã mỗi đơn, tối đa một ưu đãi tự động mỗi phần, thứ tự tính và tiêu chí chọn tổ hợp hợp lệ tốt nhất không? [Clarity, FR-08/09, AC-11/20]
- [ ] CHK011 Quy tắc chia giảm theo giá trị trước mỗi khoản, đến từng đồng đủ tổng, thứ tự hòa và giới hạn giảm đã có ví dụ định lượng chưa? [Measurability, FR-09, AC-10, SC-04]
- [ ] CHK012 Vòng đời lượt voucher có phân biệt báo giá, dành lượt, hết hạn/bỏ mã, bàn giao và ghi đã dùng khi mua thành công không? [Consistency, FR-15, AC-19/21/22]
- [ ] CHK013 Tranh chấp lượt cuối và gửi lại yêu cầu có kết quả mong đợi cho cả lượt mã, hold và đơn không? [Coverage, FR-06/15, AC-19]

## Khôi phục, bàn giao và nghiệm thu

- [ ] CHK014 Yêu cầu về thao tác lặp có tách nội dung trùng, cùng mã khác nội dung, sai người và mất phản hồi sau ghi nhận không? [Coverage, FR-06, AC-05/16, SC-03]
- [ ] CHK015 B-01 có dừng ở đơn chưa xác nhận mua cùng bản chốt và loại trừ tác dụng phụ thanh toán/phát hành không? [Completeness, FR-10/11, SC-01]
- [ ] CHK016 Bàn giao khoản dương và nhánh 0đ có nêu riêng xác nhận của khách, căn cứ Core, quyền ghế và lượt voucher không? [Clarity, FR-11/15, AC-12/22]
- [ ] CHK017 Có thể phân biệt lỗi thiếu quyền hiện hành, kết quả chưa rõ và hết hold, gồm cả hai thứ tự thu hồi không? [Coverage, FR-01/05/06, AC-04–06/14]
- [ ] CHK018 Yêu cầu có nhận diện dữ liệu chẩn đoán cần bảo vệ, khởi động lại, mốc tải, khả năng tiếp cận và kênh trực tiếp khi Agent lỗi không? [Completeness, FR-12, NFR-B01-01–03, SC-02/05/06]
- [ ] CHK019 A-02, M-02, M-03/M-04, M-08/M-09 và B-05/B-06 có đầu vào, tình trạng trên main và ranh giới nghiệm thu riêng không? [Traceability, Spec §Assumptions, Nguồn §Phụ thuộc và cách nghiệm thu]
- [ ] CHK020 Các điểm kỹ thuật chuyển sang plan và phụ thuộc ngoài phạm vi có chủ sở hữu, căn cứ và ảnh hưởng đủ để review không? [Dependency, Spec §Phần còn mở và chủ sở hữu, Nguồn §Chênh lệch cần hòa giải trong plan]

## Ghi chú

- Ghi nhận xét cạnh mục tương ứng và liên kết quyết định hoặc đoạn spec cần sửa.
- Checklist này dùng ở mốc duyệt spec. Kết quả triển khai và kiểm chứng vận hành dùng bằng chứng riêng.
