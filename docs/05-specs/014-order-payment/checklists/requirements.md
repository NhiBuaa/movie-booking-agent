# Specification Quality Checklist — B-05 Thanh toán đơn

**Mục đích** · Tự kiểm chất lượng đặc tả trước gate Plan

**Ngày** · 2026-12-02

**Feature** · [Đặc tả B-05 v0.1.1](../spec.md)

## Content Quality

- [x] Spec mô tả kết quả nghiệp vụ và ranh giới chủ sở hữu, để chi tiết triển khai cho Plan.
- [x] Mục tiêu của khách và các bước tiếp tục được viết rõ cho người duyệt nghiệp vụ.
- [x] Hai nhánh chính và hành trình khôi phục có thể nghiệm thu độc lập.
- [x] Các mục bắt buộc của mẫu đã được điền, gồm thực thể nghiệp vụ và giả định.

## Requirement Completeness

- [x] Không còn mơ hồ nghiệp vụ ảnh hưởng đến phạm vi gate. B05-Q1 đã có lựa chọn A của chủ sản phẩm và được áp dụng tại AC-10, FR-07, FR-09. Tài liệu không còn mục chờ làm rõ. Các giới hạn merchant vẫn là điều kiện xác minh của AC-02 và FR-04.
- [x] Mỗi FR có nguồn và ca nghiệm thu. Điều kiện đầu vào, thao tác và kết quả đều quan sát được, kể cả đúng/sau mốc chặn của AC-10, hai loại lỗi audit và thứ tự cạnh tranh Q107.
- [x] Kết quả đo được gồm số lần thu, số xác nhận 0đ, số lần gọi cổng, thay đổi hạn hold và trạng thái hiển thị.
- [x] Tiêu chí thành công dùng kết quả nghiệp vụ và bề mặt quan sát.
- [x] Có ca riêng cho khoản dương, 0đ, quyền, bản chốt, kênh không hỗ trợ, lỗi gửi, quay về, tranh chấp, suy giảm/phục hồi audit và Q107.
- [x] Các mốc đúng hạn, đúng giờ chiếu, suất dừng, kết quả đến muộn và lệnh thua được mô tả.
- [x] B-05 và B-06 có ranh giới đầu ra, quyền xác nhận và phạm vi xử lý rõ.
- [x] Nguồn B-01/B-04/B-06, ADR-0027 và OPEN-03 có trạng thái và cách áp dụng.

## Feature Readiness

- [x] FR-01–FR-12 và NFR-B05-04 truy được tới AC-01–AC-20. AC-01–AC-14 giữ nguyên mã ca. AC-10 ghi rõ các trạng thái trước/sau gửi và kết quả dứt khoát.
- [x] US1–US3 bao phủ mua khoản dương, xác nhận 0đ và phục hồi.
- [x] SC-01–SC-06 bao phủ hai nhánh, tác dụng phụ, quyền truy cập, audit và Q107. SC-02 tách đúng một yêu cầu hợp lệ khỏi 0 yêu cầu mới khi lặp, không hợp lệ hoặc bị chặn.
- [x] Khả năng thương mại của cổng và bằng chứng tích hợp vẫn là đầu việc kiểm chứng của Plan.

## Notes

Đây là checklist tự kiểm của `speckit-specify`, được đánh giá lại theo Spec v0.1.1. `speckit-clarify` đã tích hợp một câu hỏi và một câu trả lời tại B05-Q1. Chủ sản phẩm duyệt gate Spec trên SHA được gửi trong PR. [Checklist chuyên đề](payment-correctness.md) dành cho reviewer.
