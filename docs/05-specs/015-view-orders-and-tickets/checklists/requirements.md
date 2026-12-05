# Specification Quality Checklist: B-07 — Xem đơn và vé

**Mục đích** Rà tính đầy đủ và khả năng nghiệm thu của yêu cầu trước Plan.

**Ngày tạo** 2026-12-02

**Phiên bản nguồn** B-07 v0.2 · [spec.md](../spec.md)

## Content Quality

- [x] Yêu cầu mô tả hành vi và nguồn có thẩm quyền, để hợp đồng và cách triển khai chi tiết sang Plan.
- [x] Nội dung tập trung vào việc khách hiểu tình trạng đơn và xuất trình quyền còn lại.
- [x] Có thể đọc các kịch bản bằng ngôn ngữ nghiệp vụ.
- [x] Các phần bắt buộc của mẫu Spec Kit có nội dung.

## Requirement Completeness

- [x] Đã chốt những câu hỏi làm thay đổi phạm vi kênh.
- [x] Các yêu cầu chức năng có điều kiện và kết quả có thể kiểm.
- [x] Tiêu chí thành công có phạm vi, chỉ số hoặc kết quả có thể đối chiếu.
- [x] Tiêu chí thành công mô tả kết quả quan sát được.
- [x] Kịch bản nghiệm thu bao phủ đầy đủ các kênh sau khi chốt phạm vi.
- [x] Có ca biên: sai chủ, chờ đóng, hold hết khi chưa rõ tiền, từng ghế, Core lỗi, hết phiên thông thường, đăng xuất và đổi tài khoản offline. Có thêm các ca combo độc lập, đổi ghế và phản hồi sai thứ tự.
- [x] Chính sách mở bản vé đã lưu sau khi phiên online hết hạn thông thường đã được chốt ở mức nghiệp vụ.
- [x] Ranh giới giữa luồng trực tiếp và Buaa đã được xác định cho đợt này.
- [x] Phụ thuộc và giả định có nguồn đối chiếu.

## Feature Readiness

- [x] Mỗi FR hiện có truy được tới kịch bản hoặc tiêu chí thành công.
- [x] Các hành trình trực tiếp có kiểm tra độc lập và đối chứng.
- [x] Các kết quả dự kiến có bộ ca hoặc cách đo để đánh giá ở bước kiểm chứng.
- [x] Chi tiết hợp đồng, cơ chế phân trang và lựa chọn kỹ thuật cụ thể được để ở Plan.

## Notes

- Self-review của tài liệu. Trạng thái checkbox cho biết chất lượng đặc tả, chưa thể hiện phê duyệt của chủ sản phẩm hoặc kết quả kiểm thử.
- Phạm vi Buaa đã chốt ở [Clarifications](../spec.md#clarifications). Điều kiện mở vé sau khi phiên online hết hạn đã ghi ở FR-009 và AC-17. Giá trị hạn lưu, lựa chọn sinh trắc học và chi tiết triển khai theo ADR-0023 còn cần cụ thể hóa trước khi áp dụng. Tương thích hợp đồng được cụ thể hóa ở Plan.
- Checklist chuyên đề [quyền, trạng thái và vé lưu](access-state-and-offline.md) dành cho người review Spec.
