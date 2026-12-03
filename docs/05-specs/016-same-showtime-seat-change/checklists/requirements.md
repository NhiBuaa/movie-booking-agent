# Checklist chất lượng đặc tả — B-09

- **Mục đích** Rà chất lượng yêu cầu trước gate Plan.
- **Ngày tạo** 2026-12-03 · **Phiên bản** 0.4 · **Trạng thái** Bản thảo chờ duyệt
- **Phạm vi** Yêu cầu B-09 cho Web, Mobile và Buaa, bao gồm các điểm nối Core.
- **Nguồn** [Đặc tả B-09](../spec.md), [mô hình sản phẩm](../../../03-product/use-cases.md), [NFR tính đúng đắn và phục hồi](../../nfr/recovery-and-correctness.md).

## Chất lượng nội dung

- [x] Yêu cầu mô tả hành vi, chưa chọn công nghệ, đường dẫn API hoặc cấu trúc lưu trữ.
- [x] Nội dung tập trung vào giá trị khách hàng và quy tắc nghiệp vụ.
- [x] Chủ sản phẩm có thể đọc các hành trình, điều kiện và kết quả.
- [x] Đủ phần bắt buộc của đặc tả.

## Độ đầy đủ của yêu cầu

- [x] Các câu hỏi sản phẩm đã được ghi ở [Làm rõ yêu cầu](../spec.md#làm-rõ-yêu-cầu). Thiết kế OPEN-05/API thuộc [gate Plan](../spec.md#quyết-định-còn-mở) theo yêu cầu của chủ sản phẩm.
- [x] Yêu cầu phân biệt cấu trúc ánh xạ, điều kiện nghiệp vụ ghế đích và hai thời điểm xem/xác nhận. Các trường hợp chọn lại ghế đã mua trong cùng đơn có kỳ vọng kiểm được (FR-001–FR-005).
- [x] Tiêu chí thành công đo được trên bộ ca được định danh.
- [x] Tiêu chí thành công mô tả kết quả độc lập với công nghệ.
- [x] Các tình huống nghiệm thu trong phạm vi, kể cả ghế đích đang thuộc một quyền trong cùng đơn, đã có kỳ vọng rõ (AC-23–AC-26).
- [x] Đã ghi các trường hợp biên và các kịch bản cạnh tranh, gửi lặp, mất phản hồi.
- [x] Phạm vi trong và ngoài B-09 được nêu rõ.
- [x] Đã nhận diện phụ thuộc, thẩm quyền và phần cần duyệt.

## Mức sẵn sàng của tính năng

- [x] Mỗi yêu cầu chức năng có tiêu chí nghiệm thu được dẫn chiếu, bao gồm quyết định về ghế đích trong cùng đơn.
- [x] Kịch bản người dùng bao phủ hành trình chính và phục hồi.
- [x] Tiêu chí kết quả bao phủ toàn tập đổi, quyền theo ghế và tác dụng phụ.
- [x] Các phương án kỹ thuật còn mở được dẫn chiếu tới gate Plan.

## Ghi chú

Các lựa chọn OPEN-05/HOLD, OPEN-05/QR và OPEN-05/MAPPING đã được ghi trong mục Làm rõ yêu cầu và được bao phủ trong tiêu chí nghiệm thu. OPEN-05/API được trình ở Plan sau khi duyệt Spec. Các dấu chọn phản ánh chất lượng bản đặc tả.
