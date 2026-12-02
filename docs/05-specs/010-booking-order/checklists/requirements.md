# Specification Quality Checklist — B-01 Lập đơn đặt vé

- **Mục đích** Tự rà chất lượng đặc tả trước tái review độc lập và bước plan.
- **Ngày** 2026-12-02
- **Đặc tả** [B-01 v0.1.0](../spec.md) và [nguồn đối chiếu](../sources.md)

## Content Quality

- [x] Hành vi được mô tả theo kết quả nghiệp vụ. Kiến trúc Core/BFF kế thừa có nêu ranh giới, còn hợp đồng và cơ chế ghi thuộc plan.
- [x] Giá trị khách nhận được và điểm dừng B-01 rõ trong US1–US3, FR-10 và FR-11.
- [x] Từ ngữ khách hàng tách giữ ghế, lập đơn và mua. Lần đầu dùng “hold” có giải thích.
- [x] Các phần bắt buộc có hành trình, ngoại lệ, yêu cầu, thực thể, tiêu chí và giả định.

## Requirement Completeness

- [x] B01-Q1–Q3 được xác nhận lại. Năm câu trả lời B01-R1–R5 ngày 2026-12-02 có ở Clarifications và nối tới yêu cầu/ca tương ứng. Phần còn mở ghi chủ sở hữu và ảnh hưởng.
- [x] FR-01–16 nối tới AC-01–36 với điều kiện và kết quả quan sát được. SC-01 đối chiếu đủ năm tác dụng phụ chưa phát sinh.
- [x] SC-01–06 có số ca, bất biến bằng 0 hoặc chỉ số có ngưỡng. SC-05 ghi đủ ba đợt, 100 mẫu/thao tác/đợt, p95 và tỷ lệ lỗi. SC-06 ghi ngưỡng Web, Mobile và trợ năng.
- [x] Tiêu chí đo kết quả và quyền nghiệp vụ theo NFR, độc lập với công cụ kiểm thử.
- [x] Có ca chỉ vé, hai tùy chọn riêng/kết hợp, phân bổ, vòng đời voucher, B-08 và bàn giao B-05/B-06. AC-22 và AC-29 tách khoản dương với xác nhận 0đ nội bộ.
- [x] Có cạnh tranh giữa yêu cầu/cùng tài khoản, Sweetbox, T−5/T/hết hold, quá trình dừng/mở suất, retry và quyền chéo; có ca báo giá lại, đổi combo/mã, bản nháp và khôi phục.
- [x] Ranh giới quyền/thu hồi, tài khoản chờ đóng, khóa/mở sau lần thu, audit lỗi tại nguồn hoặc đích và cô lập AI có ca nghiệm thu (AC-06/14/25/26/28).
- [x] A-02, M-02, M-03/M-04, M-08/M-09, L-02/M-10 và B-05/B-06/B-08 được truy tới nguồn. Bảng chênh lệch ghi hiện trạng main và phần thiếu của mô hình dữ liệu.

## Feature Readiness

- [x] FR-01–16 nối tới ca có thể đối chiếu kết quả; yêu cầu phi chức năng nối tới NFR sở hữu. AC-30–36 đối chiếu phiên bản, phân bổ, lượt, hold và hai thứ tự ghi nhận cho các thao tác cạnh tranh.
- [x] Hành trình vé cơ bản nghiệm thu riêng; combo và voucher có ca riêng và ca giao nhau.
- [x] SC-01–06 có căn cứ xác định kết quả cần nghiệm thu, kể cả trạng thái lưu trong ca cạnh tranh/lặp.
- [x] Các lựa chọn API, schema, giao dịch và cách triển khai giữ ở mốc plan.

## Ghi chú

Bản tự rà đánh giá chất lượng nội dung. [Checklist của reviewer](booking-requirements.md) dùng cho reviewer độc lập đánh giá ở vòng tiếp theo.
