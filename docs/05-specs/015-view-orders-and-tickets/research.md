# Nghiên cứu Plan B-07

**Căn cứ** [Spec B-07 v0.2](spec.md) tại `f3a0fc98d1bd562d9eb42f71984543ba38c9035e`. Các lựa chọn nghiệp vụ dưới đây được chủ sản phẩm xác nhận trong chat ngày 2026-12-03.

## Quyết định cho bản vé lưu

| Chủ đề | Quyết định | Lý do và phương án đã cân nhắc |
| --- | --- | --- |
| Hạn xem bản lưu | 2A. Mốc muộn hơn giữa giờ chiếu niêm yết +24 giờ và mốc hết ca combo áp dụng do Core cung cấp. Nếu kết quả Core xác nhận còn quyền nhận combo nhưng thiếu mốc hết ca, dùng giờ chiếu niêm yết +48 giờ. Chi tiết biên tại [mô hình dữ liệu](data-model.md#vòng-đời-bản-vé-lưu). | Giữ bản vé dùng được khi ca quầy kéo qua nửa đêm mà không giữ QR theo mốc cố định dài hơn cho mọi đơn. Mốc +48 giờ cho mọi đơn đơn giản hơn nhưng có thể kết thúc trước một ca dài hoặc giữ QR ghế lâu hơn cần thiết. |
| Điều kiện mở | 3A. Giữ lựa chọn A của Spec. Dùng ngữ cảnh cục bộ của đúng tài khoản đã xác minh và thiết bị đã mở khóa. Đợt này dùng bảo vệ ở mức thiết bị, không thêm yêu cầu sinh trắc học riêng trong app. | Bảo toàn luồng mất mạng và hết phiên online thông thường. Bắt Face ID/vân tay riêng sẽ đổi điều kiện AC-10/AC-17 và cần review lại Spec. |
| Đăng xuất và đổi tài khoản | 4A. Chặn mở ngay, xóa bản lưu và khóa của tài khoản trước trên thiết bị. Khi quay lại, xác thực online, kiểm quyền hiện hành rồi khách có thể chủ động lưu lại. | Chọn xóa thay vì giữ bản đã khóa để giảm dữ liệu riêng còn tồn tại trên thiết bị dùng chung. Thực hiện cả khi offline. Quyết định Core về quyền và phiên độc lập vẫn theo quy tắc gốc. |
| Lớp lưu thiết bị | MMKV bật mã hóa, khóa ngẫu nhiên theo kho tài khoản/cài đặt trong SecureStore. Giữ bản tối thiểu và loại khỏi sao lưu; khi cài lại/restore cần xác thực và lấy lại online. | Đây là công nghệ đã chốt tại [ADR-0023](../../06-decisions/0023-encrypted-mmkv-for-offline-mobile-tickets.md). Pin phiên bản tương thích Expo/RN/Nitro và xác minh cấu hình mã hóa/khóa trên hai native build trước khi dùng dữ liệu thật. Baseline chưa có native app chạy được và chưa chứng minh tương thích. |

## Hợp đồng đọc và hiện trạng

**Quyết định.** Giữ `OrderView` mặc định và đường phục hồi B-01. Dùng chế độ chi tiết opt-in trên cùng đường đọc Core, thêm danh sách theo chủ và lượt đọc xuất trình riêng. Chủ được xác định từ phiên đã kiểm. Detail và list chỉ cần trạng thái và tham chiếu, còn QR được lấy theo nhu cầu tại màn hình xuất trình. Dùng mã lỗi công khai giống nhau cho mã sai chủ và mã không tồn tại. Nguồn tái sử dụng là [hợp đồng B-01](../010-booking-order/contracts/booking.md).

**Lý do.** Bổ sung trường bắt buộc lên payload mặc định có thể gây lỗi cho consumer kiểm schema nghiêm ngặt. Thêm route chi tiết độc lập sẽ lặp điểm vào đang được B-01 đặc tả. Opt-in tái sử dụng resolver/guard/projection mà giữ schema mặc định. API xuất trình riêng tránh đưa QR vào payload lịch sử, prefetch và màn hình không cần mã. B-07 không thay cơ chế cấp/mã hóa/luân chuyển QR của B-06/B-09.

| Baseline được kiểm | Kết luận |
| --- | --- |
| [Core entrypoint](../../../services/cinema-core/src/main.ts) và [ADR-0036](../../06-decisions/0036-nestjs-fastify-for-cinema-core.md) | Phần đang đăng ký đường đọc discovery. Chưa có provider lịch sử/chi tiết B-07, quyền theo ghế hay trả QR B-06 trên đường này. Nguồn đọc kế hoạch phụ thuộc các module giao dịch có thẩm quyền. |
| [Web order adapter](../../../apps/customer-web/src/server/order-adapter.ts) và [Web auth context](../../../apps/customer-web/src/server/auth-context.ts) | Có kiểm phiên và owner trên adapter/đường vé mẫu. `ordersStore` và `ticketsStore` là Map trong tiến trình. Đường Web POST tạo đơn và GET vé cũ không chứng minh hợp đồng Core đã sẵn sàng. |
| S20 Web và S16 Web, đối chiếu đường dẫn trong [Spec](spec.md) | S20 đang truyền danh sách rỗng, S16 đang dùng fallback vé mẫu. Tách chính sách dữ liệu thật khỏi fixture dành cho kiểm thử. |
| [Customer Mobile](../../../apps/customer-mobile/README.md) và [PRODUCT](../../../apps/customer-mobile/PRODUCT.md) | Baseline chỉ có tài liệu. Kế hoạch cần native foundation, luồng phiên khách và Mobile API Gateway có đường tích hợp xác định. |
| [Thiết kế Core DB](../005-data-design/databases/cinema-core.md) và [kiến trúc service](../004-service-decomposition/spec.md) | Nguồn đối chiếu ownership và mô hình đích. Kiểm provider và schema thực tế trước tích hợp. Kho dùng chung về hạ tầng không cấp quyền SQL giữa các service. |

## Phân trang và phản hồi sai thứ tự

**Phân trang.** Chọn keyset theo thời điểm tạo và ID bất biến, với mốc thành viên theo chủ gắn cùng transaction công bố đơn. Cách này giữ tập đầu ngay cả khi đơn commit muộn có cùng giờ hoặc thời điểm tạo cũ hơn. Chỉ dùng offset hoặc chặn theo khóa sắp thứ tự lớn nhất có thể bỏ/lặp đơn khi insert đồng thời. Core kiểm lại quyền từng trang. Mốc thành viên không đóng băng trạng thái đơn. Thông số hành vi tại [hợp đồng](contracts/customer-booking-reads.md#phân-trang-lịch-sử).

**Độ mới.** Chọn revision đọc riêng ở Core cho dữ liệu đơn cộng revision điều kiện dùng chung của suất/ca. Tính mốc đánh giá theo đồng hồ Core trong cùng lát cắt đọc để xử lý các thay đổi chỉ do thời gian. Mốc này áp dụng cho list/detail/QR và bản lưu. Chọn revision checkout riêng vì thay đổi thu/hoàn/soát có thể xảy ra sau khi snapshot giá đã chốt. Thứ tự request/response và giờ client không thể so trạng thái nghiệp vụ. Một bản đọc cũ hoặc không so được chỉ dẫn tới đọc lại, không làm mới hay tái hiện QR.

**Dấu hết hạn cục bộ.** Dùng hàng rào vòng đời trong bản ghi bền để chặn tác vụ cũ, cùng mốc thời gian cục bộ để kiểm 2A. Giữ riêng dấu đọc Core đã xác minh. Một dấu dùng chung cho cả lượt đọc và sự kiện hết hạn sẽ làm lệch thứ tự phiên bản Core khi thiết bị mất mạng. Bản ghi kết hợp giữ được tính nhất quán qua restart. Vòng đời ở [mô hình dữ liệu](data-model.md#các-trạng-thái-của-bản-lưu), không thay điều kiện mở 3A hoặc xử lý tài khoản 4A.

**Quyền và nguồn phụ thuộc.** Giữ NFR-SEC-01 §9.14.1/8/14 và định danh chủ của Core. BR-38 cho chủ có phiên hợp lệ tiếp tục xem đơn cũ. Kiểm chữ ký/bằng chứng do B-06 phát hành. O-01/O-05, O-04, B-09 và R-04 cung cấp trạng thái đã ghi của các phần tương ứng. Các chi tiết QR/giữ ghế của OPEN-05 vẫn thuộc B-09 và provider phụ trách. Khi nguồn cần cho hành trình chưa sẵn sàng, đánh dấu bài tích hợp bị chặn. Hai đường đối chứng gồm payload contract mô phỏng và Core thật, với kết quả được ghi riêng.

## Đối chiếu lại các điểm tích hợp

| Finding | Bằng chứng tại Plan v0.1 và quyết định v0.2 | Phần còn phụ thuộc |
| --- | --- | --- |
| PR-36-R07 | Stamp chung của v0.1 không mô tả bản lưu khi projection mới thiếu QR. Chọn binding phiên bản nội dung xuất trình từ Core và trạng thái cần xác minh bền. Stamp cao hơn với binding giữ nguyên có thể giữ envelope cục bộ nguyên trạng. Nếu binding khác hoặc thiếu, luồng xuất trình đợi Ticket xác minh. Giữ watermark và dữ liệu trong cùng bản ghi để restart không hồi sinh vé. | Provider phải có dữ liệu đủ căn cứ để xác lập cùng phiên bản xuất trình. Quy tắc giữ/thay QR của B-09 vẫn thuộc OPEN-05. |
| PR-36-R08 | Đối chiếu [guard đang có](../../../services/cinema-core/src/auth/session-freshness.guard.ts) và [hợp đồng A-05](../008-password-recovery/contracts/endpoints.md). Guard nhận owner tài nguyên, kiểm epoch/SID và chỉ gọi Identity cho ba action ghi. Verifier thực tế ở baseline dùng HS256, trong khi ADR-0008 đặt hướng chữ ký bất đối xứng/JWKS. Tái dùng phần guard chung, chọn thêm read action rõ mục đích và không tái sử dụng điều kiện mua. History không cần owner resource lấy trước. | Owner Identity/Core xác nhận phần mở rộng, hòa giải assertion/verifier với ADR đã duyệt và chứng minh R5/R9 trên đường thật trước khi bật. |
| PR-36-R09 | [NFR-SEC-02/NFR-PRIV-01](../nfr/privacy-and-audit.md) và [B-01](../010-booking-order/data-model.md) yêu cầu audit denial riêng, 30 ngày audit và 7 ngày chẩn đoán. Chọn mã denial chung cho lookup 404, không làm thêm probe ngoài scope. Ghi lỗi audit bằng tín hiệu kỹ thuật và giữ phản hồi đã quyết. | Tích hợp source audit/relay thuộc owner của service và chứng minh đường ghi lỗi cùng chính sách dọn. Không thêm kho/service chuyên biệt cho B-07. |
| PR-36-R10 | v0.1 chưa định điều kiện dùng monotonic sau reboot và lưu dấu hết hạn bền. Chọn neo Core + monotonic khi xác minh được cùng boot, dấu thời gian cao nhất cùng trạng thái và wall-clock đối chiếu khi reboot bình thường. Mốc thiếu/hỏng hoặc rollback làm mất căn cứ về hạn được xử lý theo AC-11. Giữ 2A/3A/4A. | Kiểm cụ thể khả năng đọc thời gian và dấu boot trên hai nền tảng. Các dấu quan sát không chứng minh phát hiện mọi can thiệp đồng hồ offline. |
| PR-36-R11 | [Web adapter hiện tại](../../../apps/customer-web/src/server/order-adapter.ts) dùng Map và trả sai chủ 403/vắng 404. `tickets.get` ở [API client](../../../apps/customer-web/src/lib/api-client.ts) gọi API cũ. S16 có deep link từ checkout và fixture fallback. Chọn façade tương thích nối cùng Core resolver, bật cùng S16/API mới, tách path demo. | Cần alias bền, ánh xạ thành công B-06 và kiểm consumer B-01/B-05 trên đường thật. Khi thiếu nguồn hoặc rollback, trả gián đoạn nếu không còn đường đọc đủ căn cứ. |

## Kiểm chứng theo cấp bằng chứng

Giữ nội dung Spec và quyền đã duyệt tại SHA nguồn. Kết quả kiểm cục bộ và CI trên commit cha là chứng cứ tách biệt theo phương án 1B. Chứng cứ Plan không suy ra tương thích runtime. Ở giai đoạn được phép, dùng Core thật và dữ liệu thử cho phân quyền, toàn vẹn và tải. Kiểm giao diện và QR bằng máy quét với Web và iOS/Android. [Quickstart](quickstart.md) nêu đầy đủ điều kiện và kết quả cần thu.
