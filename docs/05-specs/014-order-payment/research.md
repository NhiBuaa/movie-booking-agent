# Phase 0 — Nghiên cứu B-05 Thanh toán đơn

**Bản thiết kế** · v0.1.0 · 2026-12-03 · [Plan](plan.md) · [Spec đã duyệt](spec.md)

## Kiểm tra Constitution trước thiết kế

Giữ Cinema Core làm nơi duy nhất ghi quyết định nghiệp vụ (I). Web/Mobile và app/BFF thực thi xác nhận đã kiểm dưới danh tính khách, Agent chỉ đọc và đề xuất (II). Dùng hợp đồng chung do Core sở hữu và giao dịch trong database Core (III). Giữ hệ thiết kế và yêu cầu trợ năng của từng kênh (IV). Gate này kiểm tài liệu. Kiểm chức năng, tích hợp và runtime có bộ chứng cứ riêng (V). Không cần ngoại lệ.

## D1 — Các baseline và quyền sở hữu

| Nguồn | Quyết định và giới hạn khi tích hợp |
| --- | --- |
| [B-05 Spec v0.1.1](spec.md) · `5b494e6a99842522d0ca3f6ebebd14e92c52882d` | Chủ sản phẩm duyệt tại đúng SHA trong hội thoại 2026-12-03. B05-Q1 chọn A. Giữ toàn bộ nội dung Spec và checklist. |
| [B-01 trên main](../010-booking-order/spec.md) · [Plan](../010-booking-order/plan.md) · [Hợp đồng](../010-booking-order/contracts/booking.md#bàn-giao-b-05b-06) | PR #31 merge `ab3dfb0a3af12ea736d3233a07d92a76f73b45b6`. Main đối chiếu `c45b6b588f6e1615383afa5d72cb3408b92df2ad`. Dùng một aggregate đơn/hold, revision, purchase generation, operation lookup và thứ tự khóa chung. |
| [B-04 PR #32](https://github.com/NhiBuaa/movie-booking-agent/pull/32) · [Hợp đồng tại SHA ghim](https://github.com/NhiBuaa/movie-booking-agent/blob/dc22a20976b5f8cc40662b53c51d515b958c8aa1/docs/05-specs/012-apply-order-voucher/contracts/voucher.md) | Báo cáo đầu PR ghi maintainer đã duyệt Spec v0.1.3, B04-Q4, Plan v0.1.2, Tasks v0.1.2 và Analyze tại `dc22a20976b5f8cc40662b53c51d515b958c8aa1`. Đây là baseline thiết kế dùng cho Plan. PR vẫn Draft, chưa merge. PR-32-R16 còn mở về chủ và bằng chứng runner migration Core dùng chung. Tình trạng này cập nhật mốc đọc lịch sử trong Spec B-05. |
| [B-02 Draft #33](https://github.com/NhiBuaa/movie-booking-agent/pull/33) · [B-08 Draft #34](https://github.com/NhiBuaa/movie-booking-agent/pull/34) · [B-03](../011-add-order-combos/plan.md) | B-02 `baa912a389503acf8ae9fd0073588a07fed002a8` và B-08 `7af7819dade4d08f624e8e4e92cfe2d6bf601258` là mốc đối chiếu tài liệu đang review. B-08 phải dùng cùng hàng rào đơn/hold. B-03 cung cấp guard nguồn combo. Xác nhận lại mốc ghép trước khi sửa file dùng chung. |
| [B-06](../../03-product/use-case-descriptions.md#b-06--xử-lý-kết-quả-thanh-toán-và-phát-hành-vé) · [TX-02](../005-data-design/transactions.md#tx-02-thanh-toán-phát-hành-vé-và-xử-lý-callback-lặp-payment--ticket-issuance) | Chưa thấy Spec Kit hoặc PR riêng của B-06 ở mốc đối chiếu. Hợp đồng trong feature này chốt đề xuất tương thích theo B-01 và nghiệp vụ B-06. Chủ B-06 cần xác nhận đúng phiên bản trước khi nối thật, bao gồm trạng thái kết quả, bằng chứng, IPN, đối soát và chuyển R-03. |
| [Kiến trúc đích](../004-service-decomposition/spec.md) · [Quyết định](../004-service-decomposition/decisions.md) · [CONTEXT](../../../CONTEXT.md) | Core sở hữu đặt vé và tiền. Web có adapter in-memory và tuyến thanh toán mẫu. Core có liên kết kiểm phiên A-05, thiếu đường mua thật trong HEAD đối chiếu. Customer Mobile hiện chưa có ứng dụng checkout chạy được. Kết quả kiểm tài liệu hoặc fixture không chứng minh ba đường đó đã nối runtime. |

**Đối chiếu thiết kế dữ liệu trước đây.** Tái dùng mô hình khoản thu/hoàn và quan hệ với đơn trong [Core DB](../005-data-design/databases/cinema-core.md). Dùng B-01 cho đường dẫn booking và thứ tự khóa. Mô hình B-05/ADR-0027 dành payment attempt cho khoản dương, dành operation nội bộ cho 0đ, giao ACK/IPN theo giao thức từng cổng cho B-06. Ví dụ `ZERO_AMOUNT`/ACK chung/khóa theo thứ tự cũ trong TX-02 không phải hợp đồng triển khai của B-05. Mọi chỉnh sửa tài liệu upstream thuộc chủ của tài liệu đó.

## D2 — Một thao tác mua theo generation, một lần thu theo thao tác

**Quyết định.** Tái dùng mã lệnh B-01, CAS theo chủ lệnh và một thao tác mua duy nhất cho `(orderId, generation)`. Nhánh dương có một định danh khoản thu, gắn cố định profile, ref cổng, số tiền và nội dung. Phân biệt outcome của lệnh start với kết quả mua B-06. Giữ liên kết lịch sử qua dọn bản ghi lệnh.

**Lý do.** Hai mã lệnh khác nhau vẫn có thể cùng một ý định mua. Chỉ chống lặp theo request ID sẽ bỏ sót tranh chấp giữa hai thiết bị/cổng. Chỉ dựa vào TTL/lease hoặc idempotency từ cổng không bảo vệ nguồn quyền Core và không áp dụng cho nhánh 0đ. Cơ chế phát một lần ở biên cổng giữ an toàn khi kết quả mơ hồ. Đánh đổi là một khoản dương có thể cần đợi đối soát hoặc xử lý vận hành khi không thể chứng minh lần trước dứt khoát.

## D3 — Mốc gửi/tra cứu và sự cố giữa commit và transport

**Quyết định.** Ghi thao tác chuẩn bị trước. Dùng một lần cấp quyền bàn giao sát biên egress, dưới cùng hàng rào suất mà writer chờ duyệt hủy sử dụng. Hai cổng khác về biên: MoMo là chủ động giao request create cho transport, VNPAY PAY là giao URL GET có thể thanh toán ra ngoài Core. Chỉ retry công việc chuẩn bị nếu bằng chứng bền cho biết vẫn chưa bàn giao. Từ lúc đã cấp quyền egress mà chưa chứng minh được kết quả, mặc định có thể đã gửi. Quá hạn, không thấy khi query, mất lease và tiến trình chết đều không cấp quyền gửi lại. Xem [ranh giới giao dịch](data-model.md#ranh-giới-giao-dịch).

**Đánh đổi.** Giữ transaction DB tới lúc cổng trả lời kéo dài khóa của luồng mua/sửa/bỏ và vẫn không làm DB và cổng commit nguyên tử. Chạy worker gửi lại theo lease có cửa sổ thu trùng. Phương án được đưa ra review dùng hàng rào ngắn đến lúc Core giao cục bộ và kiểm deadline ngay tại biên, sau đó thả khóa trước chờ mạng. Không hứa thời điểm cổng nhận được đồng bộ với giờ Core. Adapter phải chứng minh khả năng không phát lệnh mới sau mốc Core cấm, kể cả khi transport trì hoãn hoặc tự retry. Nếu không đạt, giữ profile khóa và trình impact tại gate phù hợp. Không mở rộng B05-Q1 thành việc cấm B-06 đối soát giao dịch đã bàn giao.

## D4 — Audit bắt buộc và quyền nguồn voucher

**Quyết định.** Cùng commit sau kiểm điều kiện ghi business outcome và audit bắt buộc tại nguồn Core. Dùng đường chuyển tiếp bền hiện có của Core theo thiết kế chung, giữ định danh/thời điểm/hạn gốc. Source audit lỗi chặn admission và phát lần đầu nếu không giữ được dấu vết quyết định đó. Kết quả bên ngoài đã xảy ra tiếp tục được B-06 xử lý theo bằng chứng. Phân biệt ghi từ chối quyền riêng với ghi nghiệp vụ mới. [NFR-SEC-02](../nfr/privacy-and-audit.md#9147-nfr-sec-02---nhật-ký-kiểm-toán-tối-thiểu)

**Quyết định.** Đồng bộ toàn bộ chuyển trạng thái mua có voucher với khóa nguồn B-04, giữ liên kết voucher chính xác sau dọn lượt. L-10 đọc lại mọi thao tác liên quan còn xử lý/chưa rõ dưới cùng khóa. B-06 quyết định dùng lượt khi mua. Quota khoản dương đang bàn giao, thời hạn tự nhiên của 0đ và việc hoãn Q107 có ngữ nghĩa riêng.

**Lý do và phương án đã loại.** Chờ collector đồng bộ sẽ dừng khi audit tại nguồn vẫn đủ. Log chỉ trong RAM không giữ bằng chứng. Kiểm Q107 theo hold hiện hành hoặc theo riêng một đơn bỏ sót khoản chưa rõ sau expiry hoặc sau khi dọn reservation. Đánh đổi là cần kiểm khóa chung và số lượng truy vấn cả khi lỗi.

## D5 — MoMo, VNPAY và điều kiện mở merchant

| Hạng mục | Công bố công khai và điều kiện xác minh |
| --- | --- |
| MoMo Wallet one-time | ADR-0027 chọn `captureWallet`, HMAC-SHA256 theo thao tác. Create cung cấp hướng dẫn `payUrl`. Công bố idempotency qua `requestId`, query là thao tác riêng. Không dùng công thức ký response create EN/VI còn bất nhất làm vector chuẩn. Đòi merchant cung cấp vector đúng version, giới hạn amount/nguồn, thời hạn link, status dứt khoát và quy tắc IPN/ACK. [One-Time Payments](https://developers.momo.vn/v3/docs/payment/api/wallet/onetime/) · [Idempotency](https://developers.momo.vn/v3/vi/docs/payment/api/result-handling/idempotency/) · [Query](https://developers.momo.vn/v3/docs/payment/api/payment-api/query/) · [IPN](https://developers.momo.vn/v3/docs/payment/api/result-handling/notification/) |
| VNPAY PAY 2.1.0 | ADR-0027 chọn URL PAY, HMAC-SHA512 và chuyển số nguyên VND sang amount ×100 đúng một lần. QueryDr là giao thức khác. Đòi merchant xác nhận cách giới hạn nguồn, vòng đời TxnRef/URL, hiệu lực mốc expiry và mã QueryDr. Một URL phải có kết quả kinh tế nhất quán khi mở lại ở tab/thiết bị khác. [PAY 2.1.0](https://sandbox.vnpayment.vn/apis/docs/thanh-toan-pay/pay.html) · [Chuyển thuật toán](https://sandbox.vnpayment.vn/apis/docs/chuyen-doi-thuat-toan/changeTypeHash.html) · [QueryDr](https://sandbox.vnpayment.vn/apis/docs/truy-van-hoan-tien/querydr%26refund.html) |

**Nguồn đối chiếu ngày 2026-12-03.** Dùng ADR và [nghiên cứu trước đó](../../99-notes/payment-gateway-integration-research.md). Context7 không có tài liệu merchant chính chủ phù hợp cho hai profile. Tra trực tiếp bốn URL không tải được qua công cụ, đối chiếu các đoạn từ chỉ mục chính thức. Mọi wire detail, signing response, ACK, expiry và chứng nhận capability sẽ được ghim bằng tài liệu hợp đồng và vector merchant đúng môi trường trước khi bật. Các hạn mức mẫu và cấu hình sandbox chưa xác minh cho merchant thực.

**Quyết định.** Dùng HTTP trực tiếp và Node crypto theo [ADR-0027](../../06-decisions/0027-direct-http-and-node-crypto-for-payment-gateways.md). B-05 không thêm SDK cộng đồng hoặc cổng trung gian. Đánh đổi là tự duy trì test vectors và phải dừng profile thiếu chứng cứ. Áp chính sách fail closed theo merchant, môi trường, nguồn, version và số tiền, không suy capability từ thương hiệu cổng. Cách thử và chứng cứ cụ thể ở [Quickstart](quickstart.md).

## Phụ thuộc để chuyển từ thiết kế sang bằng chứng

- Các nguồn thiết kế xác định hành vi hiện tại. Profile merchant, cửa sổ query/backoff/expiry, bản đồ status, môi trường và khả năng xác minh chữ ký còn là đầu ra kiểm chứng có chủ ở Quickstart. Thiếu chứng cứ giữ profile dương bị khóa và các ca B-06/R-03 ở mức hợp đồng.
- B-01/B-02/B-08 cần các điểm ghép chạy thật. Chủ lưu trữ Core/B-01 xử lý PR-32-R16 trước DDL tích hợp. Chủ B-06 duyệt hợp đồng downstream và nghiệm thu kết quả thật. B-04/L-10 xác nhận dùng cùng khóa voucher và trạng thái thao tác.
- OPEN-03 giữ riêng khoản hoàn nhỏ/nhiều lần, thu thêm, thu muộn và thời gian tiền về. B-05 kiểm seam và cách định danh khoản đã thu. R-03 sở hữu hoàn và bằng chứng hoàn. Phát hiện yêu cầu mới hoặc điều kiện triển khai làm thay đổi hành vi đã duyệt phải trình chủ sản phẩm ở gate tương ứng.
