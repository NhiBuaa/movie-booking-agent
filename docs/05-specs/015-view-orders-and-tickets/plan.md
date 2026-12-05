# Kế hoạch triển khai B-07 — Xem đơn và vé

**Nhánh** `docs/view-orders-and-tickets` · **Plan** v0.4 · **Ngày** 2026-12-03

**Đặc tả đã duyệt** [Spec B-07 v0.2](spec.md) tại `f3a0fc98d1bd562d9eb42f71984543ba38c9035e`.

## Summary

Cinema Core cung cấp lịch sử theo chủ đơn, chi tiết dùng lại hợp đồng B-01 và bề mặt xuất trình QR riêng. Customer Web đi qua Web BFF. Customer Mobile đi qua Gateway và có bản vé tối thiểu, mã hóa, để xuất trình khi điện thoại mất mạng. Nhân viên soát và giao combo theo quyền riêng qua Core online. Phạm vi trực tiếp trên Web và Mobile theo Spec. Tra cứu qua Buaa thuộc đợt riêng.

## Technical Context

| Mục | Thiết kế |
| --- | --- |
| Nền tảng | TypeScript/Node 24 ở Core và hợp đồng, Core theo [ADR-0036](../../06-decisions/0036-nestjs-fastify-for-cinema-core.md), Web Next.js App Router/React, Mobile iOS/Android theo [ADR-0016](../../06-decisions/0016-expo-router-and-mobile-native-foundation.md). |
| Hợp đồng | Zod 4, kiểu TypeScript suy ra, kiểm schema tại biên theo [ADR-0014](../../06-decisions/0014-zod-json-schema-and-pydantic-contracts.md). B-07 có hợp đồng dùng chung do Core sở hữu. Phần Python của ADR áp dụng nếu đợt Buaa mở hợp đồng cho Agent. |
| Lưu trữ | PostgreSQL của Core giữ dữ liệu giao dịch và phục vụ lượt đọc nhất quán. Customer Mobile dùng MMKV bật mã hóa và SecureStore giữ khóa theo [ADR-0023](../../06-decisions/0023-encrypted-mmkv-for-offline-mobile-tickets.md). Cổng Web/Mobile và UI trực tuyến không lưu dữ liệu riêng vào cache bền. |
| Năng lực đang có | [Research](research.md) phân biệt bề mặt đọc B-01 đã đặc tả, Web adapter hiện tại, dữ liệu Core, Gateway và nền ứng dụng Mobile. |
| Kiểm chứng | Kiểm hợp đồng, Core + PostgreSQL và Identity, Web browser, thiết bị iOS/Android và máy quét rạp online. [Quickstart](quickstart.md) nêu điều kiện mở từng bài và tiêu chí đọc kết quả. |
| Hiệu năng | SC-006 đo riêng lịch sử và chi tiết ở API Core trong ba đợt tải hỗn hợp. SC-005/SC-007 kiểm riêng khả năng tương tác và đọc QR. |
| Giới hạn | B-07 chỉ đọc nghiệp vụ. Chủ sở hữu được kiểm lại ở mọi lượt đọc, gồm trang tiếp theo. Luồng offline áp điều kiện mở, hạn lưu và xử lý xóa đã duyệt. Dấu đọc Core và dấu hết hạn cục bộ thuộc hai nguồn khác nhau. |

## Constitution Check

| Quy tắc | Kiểm trước thiết kế | Kiểm lại sau thiết kế |
| --- | --- | --- |
| I — Thẩm quyền Core | Mọi kết quả tiền, ghế, combo, vé và xuất trình online dựa trên Core. Mobile giữ bản vé dẫn xuất và kiểm hạn mở trên thiết bị. Bản v0.2 cần làm rõ thao tác hết hạn cục bộ không làm tiến dấu Core. | [Hợp đồng](contracts/customer-booking-reads.md) tách stamp khỏi phiên bản dữ liệu xuất trình và giữ hai quyền ghế/combo. [Mô hình](data-model.md) rào bản lưu khi có thay đổi, không ghép QR cũ với quyền mới. Dấu Core chỉ tiến từ kết quả có thẩm quyền. Hết hạn cục bộ ghi tombstone và hàng rào riêng, vẫn cho phép xuất trình online khi Core xác nhận đủ điều kiện. Quyết định soát/giao vẫn ở Core online. Đạt ở cấp thiết kế. |
| II — Ranh giới Agent | Đợt này chỉ có hai kênh trực tiếp. | Hợp đồng chỉ phục vụ hai cổng khách. Buaa/LLM ở đợt riêng theo BR-34. Phần xác minh vé được thực hiện ở đường tin cậy của ứng dụng trước khi hiển thị. Đạt ở cấp thiết kế. |
| III — Hợp đồng dùng chung | Dựa trên B-01, xác định quyền sở hữu Core, giữ cùng kiểu tiền/thời gian và xác nhận dữ liệu ngày nhận tiền từ R-04. | Chế độ B-01 mặc định giữ nguyên. Hợp đồng read action và phát hành do owner Identity/Core cùng xác nhận. Web façade cũ và mới dùng cùng quyền, DB và bằng chứng. Schema opt-in tách ngày dự kiến, ngày thực nhận và mốc cập nhật với `null` khi thiếu căn cứ. Nguồn audit chỉ ghi trong service ra quyết định. Đạt ở cấp thiết kế, chờ xác minh tích hợp. |
| IV — Thiết kế ứng dụng | Kế thừa S20/S16 và app boundaries. Chi tiết đơn dùng S20 hiện có. Mobile dùng tương tác native. | S20 mở theo `orderId`, S16 kiểm quyền/evidence khi trình QR. Có yêu cầu màu/tương phản, QR không bị biến dạng và kiểm cả Web/iOS/Android, với trạng thái chữ và thao tác trợ năng theo Spec. Đạt ở cấp thiết kế. |
| V — Kiểm chứng | Mốc hiện tại là tài liệu. Kiểm runtime cần năng lực thực tế và môi trường thử riêng. C2 chỉ chứng minh lát cắt kỹ thuật, còn C6 nghiệm thu hành trình thật trên cả hai kênh. | [Quickstart](quickstart.md) có đối chứng quyền, checkpoint thu hồi, denial audit, đổi stamp giữa hai endpoint, restart/clock và chuyển API, cùng ma trận AC-01–AC-18 và SC-001–SC-008. Các ca mới đối chiếu hồi phục sau lỗi ghi và hết hạn, trạng thái logout từ xa và dữ liệu hiển thị trên cả hai kênh. C6 có bài mở S20 → chi tiết đúng chủ khi chưa có Ticket. Quickstart đối chiếu ngữ nghĩa ngày nhận tiền riêng với mốc cập nhật. Bằng chứng Plan là kết quả kiểm tài liệu. Đạt ở cấp thiết kế. |
| Kiến trúc bảy service và phạm vi | Core, Identity, Web BFF và Mobile Gateway giữ vai trò hiện hành theo [kiến trúc](../004-service-decomposition/spec.md) và [quyết định](../004-service-decomposition/decisions.md). | Các projection dùng Core DB. Không phát sinh service, kho giao dịch, phụ thuộc AI hay hợp đồng thanh toán/quét mới. Cổng Mobile dùng khi nền và biên xác thực được nghiệm thu. Thứ tự guard, audit và sự khác biệt verifier đã có điều kiện chặn bật, giữ ADR-0008. Đạt ở cấp thiết kế. |

## Project Structure

### Documentation

```text
docs/05-specs/015-view-orders-and-tickets/
├── spec.md
├── plan.md
├── research.md
├── data-model.md
├── contracts/customer-booking-reads.md
└── quickstart.md
```

### Source code (điểm tích hợp dự kiến)

| Địa chỉ | Trách nhiệm và phụ thuộc |
| --- | --- |
| `services/cinema-core/` | Dùng chung lớp đọc đơn của B-01, kiểm quyền hiện hành và chủ đơn, lấy projection lịch sử/chi tiết từ dữ liệu đã commit. Tích hợp nguồn thanh toán/phát hành B-05/B-06, đổi B-09, soát O-01/O-05, combo O-04 và hoàn R-04. |
| `packages/contracts/src/orders/`, `packages/contracts/src/tickets/` | Cinema Core sở hữu schema đọc khách. Đối chiếu các file export/schema dùng chung với chủ B-01/B-06 trước khi sửa. Ranh giới owner cuối cùng cho file dùng chung được lập ở Tasks có duyệt. |
| `apps/customer-web/` | Web BFF dùng ngữ cảnh đăng nhập hiện hành, mở chi tiết trong S20 theo `orderId` qua đường đọc owner-bound của T017. T022 nối S16 với đường Ticket riêng để trình QR đã xác minh. Gỡ fallback fixture trên đường thật sau khi đọc chính thức sẵn sàng. Bảo toàn đường checkout B-01/B-05 trong lần chuyển đổi. |
| `apps/customer-mobile/` | Kết nối Gateway theo luồng phiên khách, dựng bề mặt native tương đương S20/S16, nối kho vé offline. Chỉ bàn giao sau khi nền native/Gateway và kiểm trên thiết bị phù hợp. |

## Trình tự tích hợp và điều kiện nghiệm thu

1. **Chuẩn bị nguồn đọc.** Kiểm hợp đồng thật của B-01/B-06, định danh chủ ổn định, guard quyền của Core, các nguồn trạng thái phụ thuộc và khả năng trả dữ liệu từ một mốc đọc nhất quán. Hợp đồng đọc và cách phân trang ở [contracts](contracts/customer-booking-reads.md), quyền sở hữu dữ liệu ở [data-model](data-model.md).
2. **Nối Identity/Core và kiểm quyền đọc.** Chốt với owner Identity/Core phần mở rộng read action và reconciliation assertion issuer/verifier theo ADR-0008. Xác minh cơ chế R5/R9, thu hồi epoch/SID và tình huống quyền suy giảm trước khi bật. History dùng subject đã kiểm, Detail/Ticket/alias dùng thêm truy vấn có điều kiện chủ. Tích hợp denial audit ở nguồn theo NFR-SEC-02 và NFR-PRIV-01. Kiểm với hai chủ và tài khoản chờ đóng trên Core thật qua cả hai cổng. Xem [hợp đồng và ma trận lỗi](contracts/customer-booking-reads.md#ma-trận-quyết-định-quyền-đọc).
3. **Nối xuất trình và bản lưu.** B-06 phải cung cấp bằng chứng ký và QR hiện hành. Ba đường đọc dùng chung dấu Core và đối chiếu phiên bản dữ liệu xuất trình. Mobile giữ riêng dấu thời gian cục bộ và hàng rào vòng đời bền để chặn phản hồi cũ khi cần xác minh, vô hiệu hoặc hết hạn theo [mô hình](data-model.md). Soát/giao vẫn do Organizer online. Kiểm nguồn B-09, O-01/O-05, O-04, R-04 trước khi kết luận đạt các hành trình sau mua. Nếu còn thiếu nguồn, đánh dấu ca bị chặn. Mock hợp đồng chỉ hỗ trợ kiểm điều kiện ứng dụng.
4. **Kiểm chứng.** Chạy ma trận [Quickstart](quickstart.md) tại một SHA có định danh. Công bố kết quả riêng theo Core, Web và iOS/Android. Liên kết thiết kế S20/S16 theo [DESIGN.md](../../../DESIGN.md), [chuẩn UI](../../04-standards/ui-quality.md) và [chuẩn chuyển động](../../04-standards/motion-design.md). Công bố bằng chứng QR máy quét đọc được cùng kết quả Core chấp nhận/từ chối riêng.
5. **Chuyển đường đọc và quay lui.** Bật đồng bộ API vé cũ, đường Core mới và S16 sau khi consumer, alias, lỗi và quyền được kiểm; dựa vào [hợp đồng chuyển đường Web](contracts/customer-booking-reads.md#chuyển-đường-đọc-vé-web). Giữ phản hồi mặc định B-01 và đường checkout B-01/B-05/B-06. Khi cần quay lui, façade tiếp tục đọc Core nếu còn đủ căn cứ, hoặc tắt bề mặt xuất trình trả gián đoạn. Web chỉ giữ dữ liệu cũ trong ngữ cảnh còn quyền. Mobile giữ hàng rào đã biết và chỉ mở bản lưu đủ điều kiện. Cách ly Map và fixture khỏi mọi nhánh đọc dữ liệu thật.

## Complexity Tracking

Các ràng buộc được đáp ứng trong Core, cổng ứng dụng hiện có và kho dẫn xuất Mobile đã được ADR-0023 chấp nhận. Chỉ mục phân trang và đánh dấu thứ tự đọc nằm trong cùng Core DB. [Research](research.md) ghi lý do cần từng phần và dữ liệu kiểm chứng cần có.
