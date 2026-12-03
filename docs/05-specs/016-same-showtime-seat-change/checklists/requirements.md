# Checklist chất lượng đặc tả — B-09

- **Mục đích** Rà chất lượng yêu cầu trước gate Plan.
- **Ngày tạo** 2026-12-03 · **Phiên bản** 0.3 · **Trạng thái** Bản thảo chờ duyệt
- **Phạm vi** Yêu cầu B-09 cho Web, Mobile và Buaa, bao gồm các điểm nối Core.
- **Nguồn** [Đặc tả B-09](../spec.md), [mô hình sản phẩm](../../../03-product/use-cases.md), [NFR tính đúng đắn và phục hồi](../../nfr/recovery-and-correctness.md).

## Chất lượng nội dung

- [x] Yêu cầu mô tả hành vi, chưa chọn công nghệ, đường dẫn API hoặc cấu trúc lưu trữ.
- [x] Nội dung tập trung vào giá trị khách hàng và quy tắc nghiệp vụ.
- [x] Chủ sản phẩm có thể đọc các hành trình, điều kiện và kết quả.
- [x] Đủ phần bắt buộc của đặc tả.

## Độ đầy đủ của yêu cầu

- [ ] Các câu hỏi làm rõ trong [Quyết định còn mở](../spec.md#quyết-định-còn-mở) đã được giải quyết hoặc được chủ sản phẩm đồng ý ghi nhận là quyết định ở gate sau.
- [ ] Toàn bộ yêu cầu về chọn ghế đích, bao gồm trường hợp trùng với ghế đã mua trong cùng đơn, đã rõ và kiểm tra được.
- [x] Tiêu chí thành công đo được trên bộ ca được định danh.
- [x] Tiêu chí thành công mô tả kết quả độc lập với công nghệ.
- [ ] Đã xác định mọi tình huống nghiệm thu, kể cả trường hợp ghế đích đang thuộc một quyền trong cùng đơn.
- [x] Đã ghi các trường hợp biên và các kịch bản cạnh tranh, gửi lặp, mất phản hồi.
- [x] Phạm vi trong và ngoài B-09 được nêu rõ.
- [x] Đã nhận diện phụ thuộc, thẩm quyền và phần cần duyệt.

## Mức sẵn sàng của tính năng

- [ ] Mỗi yêu cầu chức năng có đủ tiêu chí nghiệm thu, bao gồm quyết định về ghế đích trong cùng đơn.
- [x] Kịch bản người dùng bao phủ hành trình chính và phục hồi.
- [x] Tiêu chí kết quả bao phủ toàn tập đổi, quyền theo ghế và tác dụng phụ.
- [x] Các phương án kỹ thuật còn mở được dẫn chiếu tới gate Plan.

## Ghi chú

Các lựa chọn OPEN-05/HOLD và OPEN-05/QR đã được ghi trong mục Làm rõ yêu cầu và có ca nghiệm thu. OPEN-05/MAPPING còn chờ quyết định về chính ghế nguồn và ghế của vé khác trong cùng đơn. Bốn mục liên quan để mở chờ quyết định và ca nghiệm thu tương ứng. OPEN-05/API được trình ở Plan sau khi duyệt Spec. Các dấu chọn phản ánh chất lượng bản đặc tả.
