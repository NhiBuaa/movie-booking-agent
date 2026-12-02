# Tự rà chất lượng đặc tả B-04

- **Mục đích** · Rà bản [đặc tả](../spec.md) trước Gate Plan.
- **Ngày** · 2026-12-02

## Chất lượng nội dung

- [x] Có mục tiêu người dùng, phạm vi, nguồn quyết định và phiên bản.
- [x] Tách quy tắc thực trả/chấp nhận khỏi thiết kế giao dịch, schema và cách khóa.
- [x] Mô tả các hành trình chính bằng điều kiện, thao tác và kết quả quan sát.
- [x] Có đủ yêu cầu, thực thể, tiêu chí đo và giả định/phụ thuộc.

## Độ đầy đủ

- [x] [Clarifications](../spec.md#clarifications) ghi hai quyết định ban đầu B04-Q1/Q2, quyết định bổ sung B04-Q3 và quyết định B04-Q4 được chủ sản phẩm xác nhận ở vòng Analyze.
- [x] Có ca bỏ qua, sửa, thay, lỗi, xung đột, điều kiện đổi, cạnh tranh và mất phản hồi.
- [x] Khoản dương, đơn 0đ và mã giảm 0đ có kết quả riêng. Thu hồi Q107 phân biệt trước mua, đang xử lý/chưa rõ và sau kết quả dứt khoát.
- [x] Các phép tính minh họa có đầu vào, đầu ra và số thực trả đối chiếu được.
- [x] Có căn cứ xác nhận phiên bản và chặn bản cũ kể cả khi tổng bằng nhau.
- [x] Các yêu cầu được truy vết tới ca nghiệm thu và nguồn nghiệp vụ.
- [x] Giữ OPEN-02/OPEN-03. Ghi mốc điểm mở B-03 ban đầu và phương án B đã được chốt ở Plan sau đó.
- [x] Các NFR áp dụng có ca quan sát và nguồn ngưỡng.

## Sẵn sàng để review

- [x] Ranh giới B-01/B-03, M-02/M-10, L-02/L-09/L-10, B-05/B-06 và R-02/R-07 được chỉ rõ.
- [x] Phân bổ được truy vết tới phần hưởng và tiền hoàn gốc. Nhánh còn hạn, hết hạn, sự cố và điều chỉnh cấp bù được đối chiếu Q79–Q87.
- [x] Hai PR phụ thuộc được ghim SHA. Chênh lệch thiết kế/hiện trạng được ghi cho Plan.
- [x] Diff chỉ gồm tài liệu feature B-04.
- [x] Delta B04-Q4 nêu phạm vi quyền hiện hành, kết quả khôi phục, lịch sử, thao tác chưa rõ và quyền ghi ledger. AC-34…AC-39 có đối chứng và nguồn quyết định.
