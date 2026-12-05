# Specification Quality Checklist — Đơn đặt vé (B-01 và B-08)

- **Mục đích** Tự rà chất lượng đặc tả trước tái review độc lập và bước plan.
- **Ngày** 2026-12-02
- **Đặc tả** [Đặc tả chung 010](../spec.md) (baseline B-01 v0.1.0 và dự thảo B-08 bản sửa 2) và [nguồn đối chiếu](../sources.md)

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

## B-08 — Bỏ lượt giữ ghế chưa thanh toán

- [x] Phạm vi B-08 và bản sửa 2 chờ duyệt được ghi riêng với baseline B-01 v0.1.0 đã duyệt. US4 ghi P1 với căn cứ ở hành trình chỉ vé AC-07 và giới hạn một hold hiệu lực theo FR-04. [Phạm vi](../spec.md#feature-specification--đơn-đặt-vé-b-01-và-b-08) · [US4](../spec.md#us4--bỏ-lượt-giữ-ghế-chưa-thanh-toán-b-08-p1)
- [x] Core yêu cầu xác nhận khớp đối tượng. Cùng chủ dùng xác nhận của A cho B bị từ chối và giữ nguyên quyền ghế, lượt voucher, hạn gốc và hồ sơ thanh toán của B. Gửi lại đúng lệnh bỏ A trả kết quả gốc. [FR-06/17, AC-39/42](../spec.md#us4--bỏ-lượt-giữ-ghế-chưa-thanh-toán-b-08-p1)
- [x] Xác nhận đúng hold và phiên bản, quyền chủ đơn và ngoại lệ tài khoản chờ đóng có kết quả quan sát được. [US4, FR-01/17, AC-37/38](../spec.md#us4--bỏ-lượt-giữ-ghế-chưa-thanh-toán-b-08-p1)
- [x] Điều kiện khóa và mở lại cho khoản dương và 0đ, hai thứ tự với B-05 và hai thứ tự với lệnh sửa đều có ca kiểm. [FR-11/16, AC-28/29/33/36/40](../spec.md#các-ca-sửa-bỏ-và-bắt-đầu-mua-cạnh-tranh)
- [x] Các ca đã bỏ, hết hạn trước dọn nền, sai chủ, gửi lặp và mất phản hồi kiểm trạng thái, quyền ghế/lượt, hạn và lịch sử thanh toán. [AC-37–40](../spec.md#us4--bỏ-lượt-giữ-ghế-chưa-thanh-toán-b-08-p1)
- [x] SC-07 nêu ngưỡng và mẫu số cho Buaa, kế thừa mục tiêu đã duyệt. AC-41 nêu cách trở về kênh trực tiếp và tra kết quả đang dang dở. [AC-41, SC-07](../spec.md#measurable-outcomes)

## Ghi chú

Bản tự rà đánh giá chất lượng nội dung. [Checklist của reviewer](booking-requirements.md) dùng cho reviewer độc lập đánh giá ở vòng tiếp theo.
