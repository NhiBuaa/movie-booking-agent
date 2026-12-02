# Specification Quality Checklist — B-03 Thêm combo vào đơn

- **Mục đích** Kiểm chất lượng đặc tả trước khi lập kế hoạch.
- **Ngày tạo** 2026-12-02
- **Đặc tả** [B-03 v0.1.1](../spec.md)

## Content Quality

- [x] Giữ đặc tả ở mức hành vi và ranh giới nghiệp vụ.
- [x] Nêu giá trị cho khách và điều kiện tiếp tục với đơn chỉ vé.
- [x] Diễn đạt để chủ sản phẩm và người rà soát có thể đọc.
- [x] Có tình huống, yêu cầu, tiêu chí kết quả và phụ thuộc.

## Requirement Completeness

- [x] Các quyết định cần để đặc tả EP-COMBO trước xác nhận có căn cứ.
- [x] Yêu cầu xác định đối tượng, điều kiện, kết quả và ngoại lệ.
- [x] Tiêu chí kết quả dùng mẫu đối chiếu và số vi phạm kỳ vọng.
- [x] Tiêu chí kết quả độc lập với cách triển khai.
- [x] Có ca chọn, bỏ qua, lỗi tra cứu và xác nhận cũ sau khi đổi giá, thành phần, ca hoặc trạng thái chuỗi/rạp.
- [x] Có ca sai rạp, số lượng sai, nhiều dòng và ca qua 0 giờ.
- [x] Ranh giới với lập đơn, thanh toán, quản trị và giao nhận được nêu.
- [x] Phụ thuộc B-01 có mốc SHA, nguồn quyết định và ranh giới trước/sau lập đơn. Điểm còn mở của đơn chờ có chủ sở hữu.

## Feature Readiness

- [x] Mỗi yêu cầu chức năng dẫn đến ca hoặc tiêu chí có thể nghiệm thu.
- [x] Tình huống có thể đối chiếu riêng trong B-01.
- [x] Tiêu chí đo bao phủ phân bổ đến từng đồng/từng dòng, từ chối nội dung cũ và căn cứ thực trả sau mua.
- [x] Hợp đồng kỹ thuật và thứ tự giao từng kênh được để ở Plan.

## Notes

Đây là bảng tự kiểm của người soạn. Kết quả rà độc lập của gate Spec thuộc [checklist combo](combo-requirements.md) và PR.
