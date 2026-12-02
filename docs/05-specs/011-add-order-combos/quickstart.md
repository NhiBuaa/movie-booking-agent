# Quickstart kiểm chứng — B-03

Hướng dẫn chạy sau khi B-03 đã được triển khai theo gate được cấp quyền. Các ca lấy từ [Spec](spec.md), [phương án B đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/pull/29) và [kiểm chung B-01](https://github.com/NhiBuaa/movie-booking-agent/blob/70694fe561c308d213c7f244568d9362a647ebbf/docs/05-specs/010-booking-order/quickstart.md). Báo bằng chứng theo commit chạy thực tế.

## Chuẩn bị

1. Checkout SHA triển khai cần đánh giá. Ghi SHA, commit hợp đồng B-01/B-04 và kết quả xác minh nguồn M-08/M-09/ca. Dùng Node, package manager và lockfile theo workspace đang kiểm. Tại main đối chiếu, các workspace Node yêu cầu Node 24.19 trở lên, dưới 25 cho Web và Core.
2. Dùng PostgreSQL Core thử được cô lập (Testcontainers theo bộ kiểm Core hiện có) và Identity thử theo hợp đồng B-01. Nạp rạp A/B, suất có cùng combo nhưng bật ở một rạp, hai ca trong ngày/qua 0 giờ, trạng thái chưa có cung cấp, hai nguồn giá và fixture ưu đãi xác định được. Hạn giữ và thời điểm hiệu lực được điều khiển bằng giờ kiểm của Core. Tắt nguồn bằng writer hoặc lỗi có kiểm soát trong fixture. Không dùng dữ liệu daily, catalog giả của Web hay cổng thật cho ca kiểm thường.
3. Với Browser, nối Web BFF thật với Core thử đã seed, Identity thử và điểm bàn giao B-05/B-06 có đối chứng. Bật đúng đường tích hợp B-01 và ghi rõ B-05/B-06 nào là harness. Chạy theo [quy trình một stack](../../07-guides/local-auth-and-docker.md#chỉ-chạy-một-stack-khi-kiểm-thử-thủ-công). Dùng URL Web của stack thử cho `PLAYWRIGHT_BASE_URL`. Mobile/Buaa cần runtime đã nối thật để nghiệm thu riêng.

## Lệnh kiểm ở SHA triển khai

Từ root của checkout đã khóa phiên bản phụ thuộc. `npm ci` chuẩn bị workspace thử khi cần. Các lệnh npm dưới đây có tại [main đối chiếu](https://github.com/NhiBuaa/movie-booking-agent/blob/171ee8c516bd31ec621fe2a70575630577d3ccce/package.json), trừ lệnh chọn theo tên ca B-03 chỉ có ý nghĩa khi suite đã được bổ sung. Đọc báo cáo và so số ca thực sự chạy.

```powershell
npm run test:contracts
npm run test:cinema-core
npm run test:all
npm run typecheck
npm run build
npm run test:e2e --workspace=apps/customer-web -- --grep 'B-03' --project=desktop-chromium --project=mobile-chromium
```

- `test:all` gồm contracts và toàn bộ test logic Web. Core DB/Vitest và Playwright là lệnh riêng. CI mặc định tại mốc main không chạy cả hai suite này.
- Khi có hợp đồng Agent, xuất JSON Schema Zod cho phần Agent được quyền dùng, sinh Pydantic theo ADR-0014 và chạy corpus kiểm cùng fixture hợp lệ/sai ở TypeScript/Python. Dùng runner Python của workspace Agent, chạy `python -m pytest` từ `services/agent-service` sau khi môi trường thử có dependencies và suite B-03. Báo sai khác theo từng vector, gồm miền số/timestamp. Suite A-05 đã có chỉ là mẫu cho quy trình.
- Kiểm Web trực tiếp trên Chromium desktop và mobile Web. Với iOS/Android, chạy kiểm và thu bằng chứng riêng theo [NFR-ACC-01](../nfr/accessibility.md) bằng app native đã nối. Thử Buaa với provider giả hoặc failure injection và đường trực tiếp. Luồng thật có kết quả tới thanh toán/giao nhận chỉ đạt khi hai use case sở hữu được nối và xác minh.

## Ma trận ca và bằng chứng quan sát

| Ca | Thao tác | Cần thấy và ghi lại |
| --- | --- | --- |
| Danh sách và chọn, AC-01–04, AC-07–08 | Xem suất A/B, thử chuỗi tắt khi rạp bật, thiếu ca, ca kết thúc ngày sau, số lượng sai/trùng/ngoài miền, bỏ một dòng hoặc bỏ hết. Gây lỗi nguồn riêng và lỗi toàn Core. | Đúng rạp/suất/ngày, không chọn dòng sai, không dùng giá client. Phân biệt rỗng đã kiểm và chưa rõ. Bỏ qua đi theo B-01 chỉ vé khi phần đó xác minh được. |
| Thay đổi trước lập đơn, AC-05–06, AC-11–13 | Sau báo giá, đổi từng yếu tố giá, thành phần hoặc ca, tắt tại rạp hoặc toàn chuỗi. Đối chứng giá hoặc phân bổ đổi nhưng tổng giữ nguyên. Cố xác nhận báo giá cũ. | Lý do theo dòng, khách thấy nội dung mới, 0 hold/đơn/lượt mới từ lệnh cũ. Lập được từ báo giá mới đủ điều kiện. Thử chậm phản hồi và xác nhận không còn khớp lựa chọn. |
| Phân bổ, AC-10/14 | Dùng hai mẫu tiền của spec, ca ngoài phạm vi, đồng lẻ và mẫu tổng 0đ. Quan sát báo giá, bản chờ và kết quả xác nhận mua từ harness hay B-06 thật. | AC-10 giảm 20.000đ/10.000đ, phải trả 80.000đ/40.000đ, tổng 120.000đ. AC-14 đủ giảm 10.000đ, dòng ngoài phạm vi giảm 0đ, tổng 310.000đ. Trước mua là số phải trả, sau mua có căn cứ thực trả từng dòng. |
| Phương án B và giữ giá, B-01 AC-17/18/21 | Tạo đơn chờ. Thử chỉ đổi giá/ưu đãi, in lại giá chốt. Thử lần lượt đổi thành phần, đổi ca với giá không đổi và tắt cung cấp, cả khi phí vé hoặc voucher cũng đã đổi. Thử nhánh khoản dương và 0đ. Sau đó chủ động chọn lại hoặc bỏ combo và xác nhận toàn đơn. | Chỉ đổi giá không làm mất bản chốt chưa sửa. Trường hợp cần xem lại tạo 0 lần thu hoặc xác nhận 0đ cũ. Bản mới tính cả đơn, kiểm voucher, giữ đơn/suất/ghế/hold/hạn, tăng revision một lần. Bỏ combo hợp lệ thành đơn chỉ vé. |
| Quyền, cạnh tranh, mất phản hồi | Hai kết nối DB kiểm thứ tự writer nguồn và lần bắt đầu mua ở cả hai chiều. Chạy sửa/B-08/mua tranh nhau theo B01-R6, với version cũ dù cùng tổng. Thử hết hold đúng mốc, thu hồi phiên, tranh lượt cuối, lỗi audit nguồn, mất phản hồi/restart, cùng mã cùng nội dung và cùng mã khác nội dung. | Chỉ tác dụng hợp lệ ghi trước có hiệu lực. Bản cũ không tự mua, 0 lần thu/0đ trùng. Lỗi sửa giữ giá và lượt cũ còn hiệu lực. Lặp trả outcome đã ghi, payload khác bị từ chối. Không gia hạn hoặc ghi sau mất quyền. |
| Handover, AC-09 và SC-04 | Thử đơn chờ, đơn đã mua dương, đơn 0đ và ca qua 0 giờ. Đổi lại thành phần/ca/giá/tình trạng sau khi mua. | Trước mua 0 quyền nhận. B-06 xác nhận một lần. Bản chốt mua gồm đúng rạp, ca, dòng và thực trả làm đầu vào cho O-04/O-07. Ca nhận kéo qua 0 giờ giữ đến hết ca. |
| Kênh và khả năng tiếp cận | Web thao tác bằng bàn phím và trình đọc màn hình, màn 320 CSS px, chữ 200%, lỗi/đổi ca, mất phản hồi, hết hạn. Khi có nền tương ứng, thử chuyển kênh đúng chủ, VoiceOver/TalkBack, Buaa đưa đề xuất cũ và Buaa gián đoạn. | UI mô tả trạng thái ngoài màu sắc, có focus/đường hồi phục, đúng revision và hạn. AI không ghi trước xác nhận, không báo mua khi chưa có xác minh, đường trực tiếp còn hoạt động nếu các phụ thuộc trực tiếp còn khỏe. |

Khi kiểm bằng harness B-05/B-06, ghi rõ nó chỉ quan sát điều kiện và số tác dụng phụ. Với đo tải, dùng kịch bản [NFR-COR-01](../nfr/recovery-and-correctness.md) của B-01 cho đọc và lập đơn, ba đợt độc lập theo điều kiện duyệt, báo p95 và lỗi theo loại thao tác, không gộp từ chối nghiệp vụ đúng vào lỗi hệ thống. Lưu SHA, môi trường, seed, lệnh, số ca đạt/lỗi, ảnh hoặc video từng kênh và đường dẫn CI. Báo riêng ca chưa chạy hoặc phần chưa có phụ thuộc. Bằng chứng này nằm trong PR.
