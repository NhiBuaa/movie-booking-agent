## Tóm tắt

<!-- Giải thích ngắn gọn, dễ hiểu PR này giải quyết vấn đề gì
     và mang lại giá trị gì cho người dùng, hệ thống hoặc dự án. -->

## Phạm vi thay đổi

<!-- Mô tả các thay đổi chính, hành vi trước và sau thay đổi,
     cơ chế được thay đổi và các app, service hoặc tài liệu bị ảnh hưởng.
     Nêu rõ những gì nằm ngoài phạm vi nếu cần thiết. -->

## Lý do và quyết định

<!-- Vì sao lựa chọn giải pháp này?
     Với quyết định kỹ thuật hoặc nghiệp vụ đáng kể, nêu các phương án
     đã cân nhắc, trade-off và lý do lựa chọn.
     Với thay đổi đơn giản, một dòng là đủ. -->

## Liên kết công việc

<!-- Liên kết Issue, đặc tả, yêu cầu nghiệp vụ, thiết kế hoặc ADR liên quan.
     Dùng Refs #... khi liên quan đến Issue.
     Dùng Closes #... khi hoàn thành toàn bộ Issue.
     Nêu lý do nếu không có liên kết phù hợp. -->

## Bằng chứng trực quan

<!-- Bắt buộc đối với thay đổi giao diện hoặc tương tác có thể quan sát.
     Đính kèm ảnh hoặc video trước/sau khi phù hợp.
     Đối chiếu thiết kế đã duyệt nếu có.
     Ghi N/A kèm lý do nếu không áp dụng. -->

## Kiểm chứng

<!-- Ghi các lệnh thực tế đã chạy và kết quả.
     Mô tả các bước kiểm chứng thủ công để reviewer có thể tái hiện.
     Nêu app, service, nền tảng hoặc môi trường đã kiểm chứng.
     Nêu test được thêm/cập nhật hoặc lý do không cần thay đổi test.
     Với bug fix, cung cấp regression test nếu khả thi.
     Nêu rõ phần chưa kiểm chứng, lý do và các kiểm tra đang chờ CI. -->

## Hiệu năng

<!-- Đánh giá ảnh hưởng đến các khía cạnh liên quan:
     - API latency, database queries, cache và concurrency.
     - Rendering, network requests và tài nguyên thiết bị.
     - AI latency, token usage, tool calls và chi phí inference.
     - Khả năng mở rộng và tải hệ thống.

     Nêu bằng chứng đo lường hoặc cơ sở đánh giá khi cần.
     Nếu không có ảnh hưởng đáng kể, giải thích ngắn gọn. -->

## Rủi ro và triển khai

**Mức độ rủi ro:** <!-- Low / Medium / High -->

<!-- Điều gì có thể xảy ra sai, ảnh hưởng đến ai hoặc thành phần nào?

     Xem xét khi phù hợp:
     - Bảo mật, xác thực, phân quyền và quyền riêng tư.
     - Dữ liệu, migration và tính toàn vẹn giao dịch.
     - Booking, seat inventory, payment và tính nhất quán.
     - API contract và tương thích giữa Web, Mobile, Organizer, services.
     - Cấu hình, dependency và môi trường triển khai.
     - Hành vi AI Agent và các tác động ngoài dự kiến.

     Nêu điều kiện triển khai, phương án quay lui và những tác động
     mà việc revert code không thể tự khôi phục.
     Với thay đổi rủi ro thấp, mô tả ngắn gọn là đủ. -->

## Checklist

- [ ] PR có phạm vi rõ ràng và không chứa thay đổi không liên quan.
- [ ] Thay đổi phù hợp với yêu cầu và các quyết định đã được duyệt.
- [ ] Đã self-review về tính đúng đắn, bảo mật và hiệu năng.
- [ ] Đã thực hiện các kiểm chứng phù hợp và báo cáo trung thực kết quả.
- [ ] Đã cập nhật tài liệu, đặc tả và test liên quan khi cần thiết.
- [ ] Đã xem xét rủi ro, khả năng tương thích và phương án quay lui.
