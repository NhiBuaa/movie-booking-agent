# Specification Quality Checklist — B-05 Thanh toán đơn

**Mục đích** · Tự kiểm chất lượng đặc tả trước gate Plan

**Ngày** · 2026-12-02

**Feature** · [Đặc tả B-05 v0.1.0](../spec.md)

## Content Quality

- [x] Spec mô tả kết quả nghiệp vụ và ranh giới chủ sở hữu, để chi tiết triển khai cho Plan.
- [x] Mục tiêu của khách và các bước tiếp tục được viết rõ cho người duyệt nghiệp vụ.
- [x] Hai nhánh chính và hành trình khôi phục có thể nghiệm thu độc lập.
- [x] Các mục bắt buộc của mẫu đã được điền, gồm thực thể nghiệp vụ và giả định.

## Requirement Completeness

- [x] Các quyết định nghiệp vụ cần cho gate này có nguồn. Các giới hạn merchant còn cần xác minh có điều kiện chặn rõ trong AC-02 và FR-04.
- [x] Từng FR có ca quan sát và nguồn truy vết.
- [x] Kết quả đo được gồm số lần thu, số xác nhận 0đ, số lần gọi cổng, thay đổi hạn hold và trạng thái hiển thị.
- [x] Tiêu chí thành công dùng kết quả nghiệp vụ và bề mặt quan sát.
- [x] Có ca riêng cho khoản dương, 0đ, quyền, bản chốt, voucher, kênh không hỗ trợ, lỗi gửi, quay về và tranh chấp.
- [x] Các mốc đúng hạn, đúng giờ chiếu, suất dừng, kết quả đến muộn và lệnh thua được mô tả.
- [x] B-05 và B-06 có ranh giới đầu ra, quyền xác nhận và phạm vi xử lý rõ.
- [x] Nguồn B-01/B-04/B-06, ADR-0027 và OPEN-03 có trạng thái và cách áp dụng.

## Feature Readiness

- [x] FR-01–FR-11 có ca nghiệm thu truy vết tới AC-01–AC-14.
- [x] US1–US3 bao phủ mua khoản dương, xác nhận 0đ và phục hồi.
- [x] SC-01–SC-04 bao phủ hai nhánh, tác dụng phụ và quyền truy cập.
- [x] Khả năng thương mại của cổng và bằng chứng tích hợp vẫn là đầu việc kiểm chứng của Plan.

## Notes

Đây là checklist tự kiểm của `speckit-specify` cho chất lượng yêu cầu. Chủ sản phẩm duyệt gate Spec trên SHA được gửi trong PR. [Checklist chuyên đề](payment-correctness.md) dành cho reviewer.
