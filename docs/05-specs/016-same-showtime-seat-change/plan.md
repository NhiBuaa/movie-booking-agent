# Kế hoạch triển khai — B-09 đổi ghế trong cùng suất

- **Nhánh** `docs/same-showtime-seat-change`
- **Ngày** 2026-12-05
- **Phiên bản** 0.2 · **Trạng thái** Đề xuất Gate 2
- **Đầu vào** [Spec v0.4](spec.md) tại SHA `7aaf43e19485f7486a6f4047c3e7380bde44fe66`
- **Tài liệu thiết kế** [Nghiên cứu](research.md), [mô hình dữ liệu](data-model.md), [hợp đồng OPEN-05/API](contracts/seat-change.md), [hướng dẫn kiểm chứng](quickstart.md).

## Tóm tắt

B-09 chuyển toàn bộ tập quyền ghế đã xác nhận trong một transaction PostgreSQL của Cinema Core. Core cấp mã thao tác lúc chuẩn bị, kiểm đúng nội dung lúc xác nhận, kiểm quyền/tồn kho dưới khóa và ghi kết quả bền. Web/Mobile và chat Buaa có cùng hợp đồng. Buaa đề xuất, còn ứng dụng/BFF xác minh bằng chứng Core trước khi trình bày thành công. QR chung tiếp tục xuất trình, với quyết định nhận khách dựa trên quyền từng ghế hiện hành.

Nguồn chính sách gồm [mô hình sản phẩm](../../03-product/use-cases.md), [mô tả B-09](../../03-product/use-case-descriptions.md#b-09--đổi-ghế-trong-cùng-suất) và [Spec](spec.md). Kiến trúc theo [quyết định service](../004-service-decomposition/decisions.md), thiết kế lưu trữ đối chiếu [005](../005-data-design/spec.md) và [TX-05](../005-data-design/transactions.md#tx-05-đổi-vị-trí-ghế-trong-cùng-suất-chiếu-seat-change). Hợp đồng, bảng và đường dẫn mới dưới đây là đề xuất review.

## Bối cảnh kỹ thuật

| Mục | Căn cứ và phạm vi |
| --- | --- |
| Ngôn ngữ và thư viện | TypeScript trên Node 24, Core NestJS/Fastify và Drizzle, Web Next.js 16/React 19. Hợp đồng Zod 4 và Pydantic v2 cho projection Agent. Mobile đích Expo Router trên iOS/Android. Thiết kế Python FastAPI/LangGraph và Gateway thuộc kiến trúc đích. [Project overview](../../../PROJECT-OVERVIEW.md), [ADR](../../06-decisions/README.md). |
| Lưu trữ và phân phối | PostgreSQL 16 cho Core, các service có DB/quyền riêng. Outbox → Debezium/Kafka → Notification. Redis và projection chỉ hỗ trợ đọc/phân phối, không quyết quyền ghế. |
| Kiểm thử | Vitest và PostgreSQL Testcontainers cho mutation, concurrency, migration. Kiểm hợp đồng Web/Mobile/Agent, thiết bị native, kiểm thời điểm commit và crash có barrier. [Quickstart](quickstart.md). |
| Hiệu năng | Áp dụng đúng ngưỡng đã duyệt của COR/DUR/DR và Web/Mobile theo hành trình áp dụng. Đo chờ khóa suất, thời gian head-of-line và trạng thái sau tải. Thiết kế không đặt SLA B-09 mới. |
| Ràng buộc và quy mô | Đơn đã phát hành, một suất, ánh xạ một-một, tối đa theo phạm vi quyền đã mua và giới hạn đặt hiện hành. Không giữ đích trước confirm. Chuẩn bị/tra cứu không ghi quyền. Không thêm service. |
| Câu hỏi nghiên cứu trước thiết kế | Transaction, tìm ghế chưa có allocation, khóa và giờ quyết định, lineage/cặp, ledger và binding, lookup/replay giữa kênh, xác thực/bằng chứng, outbox, migration, trạng thái tích hợp và vòng đời dữ liệu. Xem [RD-01–RD-12](research.md). |

## Kiểm tra Constitution

### Trước nghiên cứu

| Điều | Đánh giá ban đầu và điều kiện cần thiết kế |
| --- | --- |
| I | Đạt về hướng. Core nắm quyền/giờ/lượt/kết quả trong một DB. Cần khảo sát tất cả writer ảnh hưởng ghế. |
| II | Đạt về hướng. Buaa đề xuất, App/BFF gửi lệnh sau xác nhận dưới quyền khách, Core phát bằng chứng. Cần phân biệt Identity assertion với chữ ký kết quả. |
| III | Đạt về hướng. Zod/JSON Schema/Pydantic ở ranh giới theo ADR-0014, persistence ở Core. Cần kiểm tương thích giữa phiên bản. |
| IV | Đạt về hướng. Giữ bốn app theo ADR-0002 và chuẩn Ferrari Dark Cinema, có kiểm giao diện sau triển khai. |
| V | Đạt về hướng. Tách xác minh tài liệu với PostgreSQL/CI/runtime. |

## Cấu trúc dự án

Tài liệu của feature ở `docs/05-specs/016-same-showtime-seat-change/`. Gate 2 tạo `plan.md`, `research.md`, `data-model.md`, `contracts/seat-change.md` và `quickstart.md`.

| Thành phần | Đường dẫn đang có | Vị trí dự kiến |
| --- | --- | --- |
| Core | `services/cinema-core/src/main.ts`, `src/auth`, `src/infrastructure` bên trong service | Cùng module Booking Core sau hội nhập. Mở rộng ranh giới admission/cancellation thuộc owner tương ứng, tích hợp migration manifest hiện hữu. |
| Contract | `packages/contracts/src/{inventory,orders,tickets,auth}` | Hợp đồng seat-change do Core sở hữu và export tối thiểu được version hóa. |
| Customer Web | `apps/customer-web/src/app/api`, `src/server`, `src/features/agent` bên trong app | App Router/BFF theo owner, màn chi tiết đơn, chọn ghế/xác nhận và thẻ giao dịch chat. |
| Mobile/Organizer | `apps/customer-mobile`, `apps/organizer-mobile`, `apps/organizer-web` | Nối đúng app/gateway đã được duyệt khi có nền. Organizer giữ quyền soát/hủy theo rạp. |
| Agent/Notification | `services/agent-service/src/schemas`, `services/notification-service/src` | Projection nhận từ app sau xác minh, consumer N-01 xử lý sự kiện Core. |

**Lựa chọn cấu trúc** Dùng module và ranh giới đã có. Core DB giữ quyền giao dịch, App/BFF là điểm thực thi tin cậy, Notification sở hữu chuyển phát. Contract không import migration hoặc ORM nội bộ. Vị trí triển khai cụ thể phụ thuộc SHA nền Booking/Gateway sau hội nhập.

## Phụ thuộc và hiện trạng

Quan sát trên approved SHA. Hồ sơ PR cho biết trạng thái tích hợp, còn CI nền chứng minh các job hiện có. Không áp thành bằng chứng runtime B-09. CodeGraph 1.6.2 báo worktree chưa có index, khảo sát dùng `git ls-files`, `rg` và đọc source trực tiếp trong phạm vi chỉ đọc.

| Phụ thuộc | Bằng chứng hiện tại | Trạng thái | Ảnh hưởng và điều kiện giải quyết |
| --- | --- | --- | --- |
| B-01/B-02 và tồn kho | [createSeatHold](../../../apps/customer-web/src/server/hold-adapter.ts#L144) dùng Map. [Core controller](../../../services/cinema-core/src/main.ts#L94) có discovery. [#33](https://github.com/NhiBuaa/movie-booking-agent/pull/33) đặc tả, [#38](https://github.com/NhiBuaa/movie-booking-agent/pull/38) và [#41](https://github.com/NhiBuaa/movie-booking-agent/pull/41) đang mở. | PARTIALLY AVAILABLE | Map không cấp quyền giao dịch. Cần inventory Core và mọi writer dùng giao thức khóa, kể cả cleanup hold. |
| B-03/B-04 | [Order adapter](../../../apps/customer-web/src/server/order-adapter.ts#L83), [hợp đồng orders](../../../packages/contracts/src/orders/types.ts). [#37](https://github.com/NhiBuaa/movie-booking-agent/pull/37) và [#32](https://github.com/NhiBuaa/movie-booking-agent/pull/32) Draft khi khảo sát. | PARTIALLY AVAILABLE | Cần snapshot thực trả/phân bổ, combo, căn cứ điểm có thẩm quyền. B-09 không tái thực thi luồng mua. |
| B-05/B-06 | [Webhook mô phỏng](../../../apps/customer-web/src/server/order-adapter.ts#L447) và [route payment intent](../../../apps/customer-web/src/app/api/payment/intent/route.ts), [#35](https://github.com/NhiBuaa/movie-booking-agent/pull/35) Draft. | PARTIALLY AVAILABLE | Cần Core phát hành quyền và vé gốc đúng đơn/đích, đồng bộ cấp phát B-06 và xác nhận nhánh 0đ. |
| B-07 | [Ticket routes](../../../apps/customer-web/src/app/api/tickets), `[id]/route.ts` và [Ticket DTO](../../../packages/contracts/src/tickets/types.ts), [#36](https://github.com/NhiBuaa/movie-booking-agent/pull/36) Draft. | PARTIALLY AVAILABLE | Cần owner read Core, QR binding ổn định và metadata tìm lại operation. Adapter ký QR mô phỏng không đủ. |
| O-01/O-05 | [Organizer Mobile](../../../apps/organizer-mobile/PRODUCT.md) và mô hình use case. Nguồn theo dõi chỉ có tài liệu cho app native, không thấy Core scan writer. | DESIGNED ONLY | Cần runtime online soát/check quyền tại commit và chuyển tiếp đọc được QR cũ. |
| R-01/R-02 | [Mô tả hủy vé](../../03-product/use-case-descriptions.md#r-01--gửi-yêu-cầu-hủy-vé-đã-mua). Kiểm Core entry và migration manifest, chưa có writer hủy vé. | DESIGNED ONLY | Cần trạng thái chờ xét và ghi vô hiệu quyền cùng giao thức, giữ phần ngoài tập. |
| R-05–R-07 | [Mô tả hủy suất](../../03-product/use-case-descriptions.md#r-05--đề-nghị-hủy-suất-đã-bán-vé), [Organizer Web](../../../apps/organizer-web/PRODUCT.md). Chưa có Core writer hủy suất trên baseline. | DESIGNED ONLY | Cần gate suất hiệu lực ngay và worker xử lý từng đơn theo trạng thái hiện hành. |
| N-01 | [Kafka consumer](../../../services/notification-service/src/kafka-consumer.ts) và [kiểm pipeline](../../../services/notification-service/tests/notification-pipeline.integration.test.ts) cho email auth. | PARTIALLY AVAILABLE | Cần Core outbox/CDC sự kiện đổi ghế, inbox/hộp thông báo và delivery dedupe của N-01. |
| Identity | [Web auth](../../../apps/customer-web/src/server/auth-context.ts#L133), [Core guard](../../../services/cinema-core/src/auth/session-freshness.guard.ts#L155), [Identity assertion/authorize-action](../../../services/identity-service/src/presentation/http/auth-assertion-internal.controller.ts#L154), [A-05 R5/R9](../008-password-recovery/plan.md). Nhánh live của guard giới hạn CREATE_HOLD, CREATE_ORDER, CREATE_PAYMENT_INTENT. | PARTIALLY AVAILABLE | B-09 cần scope, action, evaluator, phiên hiện hành và hook tại giao dịch thật. Dùng [ma trận R05](contracts/seat-change.md#phân-quyền-thao-tác). Chữ ký kết quả Core là đường riêng. |
| Web và Buaa | [UI chat](../../../apps/customer-web/src/features/agent) và `apps/customer-web/src/app/(cinema)/chat/page.tsx`, [schema Agent hiện có](../../../services/agent-service/src/schemas/password_recovery.py), [Web signer](../../../apps/customer-web/src/server/crypto-utils.ts). | PARTIALLY AVAILABLE | Nền Web/auth có, thiếu chỉ dẫn tin cậy giữa App/BFF/Core/Buaa, issuer proof và đường read/write Core. |
| Mobile/Gateway | [Customer Mobile PRODUCT](../../../apps/customer-mobile/PRODUCT.md), thư mục chỉ có tài liệu trong baseline. | BLOCKED | Cần runtime iOS/Android, Gateway có phiên hiện hành, xử lý bằng chứng và chuẩn lưu QR. Không suy web mock là mobile readiness. |
| Migration và kiểm PG | [Migration foundation #39](https://github.com/NhiBuaa/movie-booking-agent/pull/39) đã merge. [Manifest](../../../services/cinema-core/src/infrastructure/migration-manifest.ts), [suite PG16](../../../services/cinema-core/tests/integration/booking-migrations.test.ts). [#40](https://github.com/NhiBuaa/movie-booking-agent/pull/40) và [#41](https://github.com/NhiBuaa/movie-booking-agent/pull/41) vẫn Draft khi khảo sát. | PARTIALLY AVAILABLE | Có runner và fixture phục vụ kiểm migration. Cần nền schema nghiệp vụ tích hợp, migration fixture và test B-09 thật. |

## Giao dịch và cạnh tranh

**Giai đoạn chuẩn bị và claim.** App/BFF/Gateway xác thực phiên, Core kiểm Identity live và owner hiện hành, chuẩn hóa ánh xạ, ghi proposal bất biến rồi trả mã. Khách xác nhận đúng mã/phiên bản. Core claim ledger trong transaction riêng dưới quyền khách và khóa thu hồi dùng chung. Claim/takeover kiểm lại quyền trước ghi. Pha này không thay đổi inventory. [Hợp đồng và phân quyền](contracts/seat-change.md#phân-quyền-thao-tác).

**Giai đoạn quyết định.** Dùng READ COMMITTED. Với writer customer, lấy hàng rào thu hồi phiên trước khóa operation. Trong transaction nghiệp vụ, khóa và kiểm fence hiện hành, rồi khóa hàng suất ổn định. Từ đó lấy order và tài nguyên con theo thứ tự [mô hình](data-model.md#ràng-buộc-và-trạng-thái). Tx đọc dữ liệu nghiệp vụ bằng statement mới sau chờ khóa. Revalidate scope/owner hiện hành, assertion, SID, epoch và freshness theo R5/R9. Kiểm lại lần cuối tại biên ghi; nếu mất quyền thì rollback, tuyệt đối không tạo terminal rejection nghiệp vụ vì lỗi quyền. Khóa các bản ghi có thể ảnh hưởng validation, kể cả hold cần thu hồi và hàng sequence hiện hành, trước khi lấy `clock_timestamp()`. Tiếp sau timestamp không chờ khóa nghiệp vụ mới. Mọi thời điểm retry dùng snapshot mới. Kiểm đủ điều kiện và T−30 bao gồm đúng mốc. Không dùng thời điểm mở transaction hoặc đồng hồ client. Ghế đích phải khả dụng trước mọi thay đổi nguồn, kể cả đích chưa có row hoặc ghế sắp giải phóng. Hold hết hạn chỉ thu hồi qua đường chung có hợp đồng B-02.

**Commit.** Nếu hợp lệ, ghi cả tập chuyển quyền cùng allowance gốc/cặp, lịch sử, outcome có thẩm quyền, căn cứ audit và outbox. Check invariant DB fail thì rollback toàn business writes. Chỉ ghi terminal khi quyết định chắc chắn, còn quyền ghi và final CAS khớp binding/worker/fence với lease chưa hết. Mất fence, quá lease hoặc mất quyền rollback cả phần nghiệp vụ. Cùng mã tiếp quản chỉ sau lookup có quyền và CAS khi lease hết hạn. Lỗi kỹ thuật chưa rõ commit phải tra primary, không ghi một từ chối đoán. Audit giữ bản tối thiểu bền vững cùng giao dịch nhạy cảm. Sau commit mới ký proof, publish CDC và phân phối Notification. Các dịch vụ ngoài, email và provider không chạy dưới khóa Core.

| Cặp tranh chấp | Kiểm soát và kết quả |
| --- | --- |
| B-02 và B-06 | Cùng khóa suất, cùng unique allocation ghế/suất. Hold còn hiệu lực hoặc phát hành hợp lệ trước khiến B-09 thua cả tập. B-09 thắng làm writer sau thấy allocation đích thuộc vé, B-06 vẫn áp chính sách đối soát độc lập với đổi. |
| B-09 cùng nguồn hoặc cùng đích | Xác thực quyền hiện hành và allowance sau khóa. Một writer thắng. Writer còn lại giữ nguyên phần việc chưa tác động. Trường hợp cùng mã đã commit trả đúng outcome thay vì tạo quyền mới. |
| O-01/O-05 | Soát và đổi đọc lại quyền ghế trong writer protocol. Nếu soát hợp lệ trước, B-09 từ chối. Nếu đổi hợp lệ trước, phiên soát nhắm quyền cũ bị từ chối. Phần ngoài tập và khung vào rạp độc lập. |
| R-01/R-02 | Yêu cầu hủy hợp lệ được ghi trước chặn đổi phần liên quan. Duyệt hủy làm mất quyền. Nếu đổi trước, từ chối yêu cầu stale nhắm quyền cũ, chỉ xem quyền mới nếu điều kiện hủy còn đạt. Từ chối hủy mở kiểm lại theo trạng thái/hạn thực tế. |
| R-05–R-07 | R-05 commit trước thì tạm dừng đổi ngay. R-06 từ chối không gia hạn; duyệt làm mất quyền theo trạng thái cấp suất ngay cả khi R-07 còn xử lý từng đơn. Nếu đổi trước, hủy tác động tập quyền hiện hành và lịch sử soát được giữ. |
| Lặp/lookup | POST có auth scope, binding, lease và fence. GET primary chỉ đọc theo quyền hiện hành. PREPARED không chứng minh confirm cũ chưa được gửi. B-07 hỗ trợ tìm theo mã/giờ/ánh xạ ở mọi kênh. Sau terminal giữ outcome cũ. [Phục hồi pre-claim](contracts/seat-change.md#phục-hồi-pre-claim-qua-kênh). |
| Deadlock, serialization, commit không rõ | Lock hierarchy chung và short transaction. Với PostgreSQL xác nhận rollback như 40P01/40001, retry hữu hạn trong request budget cùng key nếu còn quyền fence, xác minh lại điều kiện và giờ. Khi hết budget hoặc không biết commit, ra unknown và tra trước khi nhận replay. Không retry lỗi nghiệp vụ terminal. |

Không bật writer B-09 khi Booking, admission, cancellation hoặc cleanup chưa thể chứng minh tham gia giao thức chung. Bảo toàn lịch sử/scan/read/lookup khi rollback writer với DB còn nguyên, theo [migration](data-model.md#migration-và-tương-thích). Khi mất Core DB, áp dụng Side-Effect Fence ngoài snapshot và [ma trận DR](data-model.md#ma-trận-phục-hồi-sau-mất-core-db). Phạm vi chưa hòa giải không cấp quyền hiện hành, kết quả cho phép replay, proof hay tác dụng phụ. Mở từng capability theo bằng chứng, giữ riêng bài DUR với DB còn nguyên.

## Trải nghiệm và ranh giới kênh

Web đi từ S20/chi tiết đơn sang sơ đồ ghế lấy mẫu S08, trở lại vé S16 sau success đã xác minh. Chat S03 hiển thị thẻ proposal bám dữ liệu Core và nút xác nhận của ứng dụng, giữ nhãn ghế cũ → mới và phí 0đ. Mobile có tác vụ tương đương và điều hướng native. Tham chiếu [DESIGN](../../../DESIGN.md), [Customer Web PRODUCT](../../../apps/customer-web/PRODUCT.md), [Customer Mobile PRODUCT](../../../apps/customer-mobile/PRODUCT.md), [ADR-0002](../../06-decisions/0002-customer-organizer-app-boundaries.md), [luồng chat](../conversational-booking.md), [định tuyến kỹ năng UI](../../../.agents/rules/ui-skill-routing.md), [chuẩn UI](../../04-standards/ui-quality.md) và [motion](../../04-standards/motion-design.md). S08 hiện mô tả countdown đặt ghế, B-09 không dùng countdown hold. Bản thiết kế Figma cho chính luồng B-09 chưa được xác nhận trong hồ sơ kiểm, cần bổ sung tham chiếu thiết kế được phép khi triển khai UI.

Khách truy cập phần đủ điều kiện có dữ liệu owner. Hiển thị cảnh báo khả dụng có thể đổi khi xem, trạng thái đang thực hiện, đang xác minh, từ chối dứt điểm có lựa chọn tiếp theo, và thành công xác minh có làm mới quyền hiện hành. Lỗi Core không tự biến thành thất bại nghiệp vụ. Về từ chat hay thiết bị khác, xác minh phiên và dùng lịch sử owner để tìm đúng thao tác, kể cả proposal chưa thấy claim. Nếu mất local state thì lấy lại binding bất biến từ Core và chỉ xác nhận rõ ràng trên mã đã chọn. Khi không phân biệt được các proposal thì chỉ tra cứu, không tự chọn hoặc tạo lại cùng ý định. Lần đổi độc lập trên tập khác vẫn áp dụng Spec. Chữ, bàn phím, focus, screen reader, reduced motion và status native được kiểm theo NFR-ACC-01. Không đưa QR hoặc credential vào mô hình; Buaa gián đoạn vẫn dùng màn trực tiếp.

## Truy vết yêu cầu

QV là các nhóm kiểm ở [Quickstart](quickstart.md#nhóm-kịch-bản). Mỗi hàng gắn yêu cầu với invariant hoặc contract, tình huống thất bại và phụ thuộc.

| FR | AC | Thiết kế và kỳ vọng lỗi | Kiểm dự kiến và phụ thuộc |
| --- | --- | --- | --- |
| FR-001 | AC-01, AC-02, AC-20, AC-21, AC-22, AC-23, AC-24 | Binding một-một, cùng suất/loại/cặp, mọi đích độc lập khỏi tập nguồn. Ánh xạ sai từ chối toàn tập. | QV-01, QV-03, QV-05. Booking, B-06, sơ đồ và pair thật. |
| FR-002 | AC-03, AC-08, AC-17, AC-26 | Proposal không giữ ghế, phiên bản bất biến. Thay nội dung và lần mới sau rejection cần xác nhận lại. | QV-01, QV-02, QV-05. BFF và channel binding. |
| FR-003 | AC-02, AC-05, AC-06, AC-07, AC-08, AC-23, AC-24, AC-25, AC-26 | Core live auth và final revalidation, khóa suất và thời điểm quyết định, trạng thái vé/đích và hủy được đọc mới. Bất kỳ đích không đạt thì từ chối. | QV-01, QV-02, QV-03. Identity và các writer. |
| FR-004 | AC-02, AC-08, AC-09, AC-19, AC-20, AC-23, AC-24, AC-25, AC-26 | Counter gốc/Sweetbox shared trong commit. Cùng gốc tranh nhau không tạo lượt mới. | QV-01, QV-03, QV-04, QV-07. Dữ liệu lineage. |
| FR-005 | AC-01, AC-02, AC-08, AC-09, AC-10, AC-11, AC-12, AC-19, AC-20, AC-21, AC-22, AC-23, AC-24, AC-25, AC-26 | Toàn tập, allocation unique, kết quả/outbox atomic. Tách rollback khỏi mất phản hồi sau commit. | QV-01, QV-03, QV-04, QV-05, QV-06. Core DB/Booking/O/R. |
| FR-006 | AC-04 | Snapshot phần mua không tính lại, không bên ngoài thanh toán. | QV-01. B-03/B-04/B-05/B-06. |
| FR-007 | AC-07, AC-11, AC-12 | Khóa suất/order, pending ngăn đổi, quyết định từ chối không gia hạn. R-07 dùng tập quyền hiện hành. | QV-02, QV-03. R-01/R-02/R-05–R-07. |
| FR-008 | AC-10, AC-13, AC-15 | QR chung resolve live rights, lịch sử thao tác tách riêng. Từ chối ghế nguồn/đã soát/hủy khi scan. | QV-03, QV-05, QV-07. B-07 và O-01/O-05. |
| FR-009 | AC-14, AC-15, AC-16, AC-19 | Ledger primary, fence/lease và CAS, cùng mã/binding tiếp tục có quyền sau lookup. Discovery pre-claim và kiểm final write. Phân biệt lỗi quyền, unknown và terminal. DR chặn mã thiếu căn cứ. | QV-02, QV-03, QV-04, QV-07. DB, auth, hồi phục kênh. |
| FR-010 | AC-03, AC-17, AC-22 | App/BFF thực thi và xác minh JWS, Buaa projection tối thiểu; sai proof giữ đang xác minh. | QV-02, QV-04, QV-05. Key trust, Mobile/Gateway và Agent. |
| FR-011 | AC-02, AC-08, AC-18, AC-19, AC-20, AC-21 | Event cùng commit, inbox/delivery dedupe, tra hiện hành. Email lỗi tách khỏi hiệu lực vé. | QV-01, QV-04, QV-06, QV-07. CDC, Notification. |

| SC hoặc NFR | Bằng chứng cần ở phiên bản triển khai |
| --- | --- |
| SC-001, SC-002 và NFR-COR-01 | QV-01, QV-03. Tập mapping hợp lệ, 100% từ chối tập sai, 0 sai bất biến/side effect, có ca dương và âm. Tải giữ ngưỡng của hành trình đã duyệt, báo thêm contention đo được. |
| SC-003 | QV-02, QV-03. Trước/đúng/sau mốc và thời gian DB sau chờ khóa. Cả hai nhánh trạng thái hủy. |
| SC-004 và NFR-DUR-01 | QV-04. DUR-01 trước commit, DUR-02 sau commit trước phản hồi, DUR-03 sau khi khách nhận phản hồi. Lookup đúng outcome cũ, không quay lui, ≤ 5 phút từng bài đủ điều kiện. |
| NFR-DR-01 | QV-06, QV-07. Bài mất Core DB riêng. Kiểm lại từng khả năng dưới Side-Effect Fence bằng ca restore trước COMMITTED, khi Core receipt và Notification còn sống. Đối chiếu ledger, quyền, audit, event/intent và báo dữ liệu thiếu. |
| SC-005 | QV-03, QV-05, QV-07. QR cũ, quyền nguồn biến mất, phần ngoài tập giữ quyền/soát/hủy tương ứng; chạy parity ba kênh. |
| SC-006, NFR-AI-01 và NFR-REL-01 | QV-04, QV-05. Projection tiếng Việt rõ trạng thái; 0 success thiếu proof. Gián đoạn AI đi màn trực tiếp và lookup trước replay. |
| NFR-SEC-01/02 và NFR-PRIV-01 | QV-02, QV-05, QV-06, QV-07. Ma trận quyền của R05 kiểm precedence, scope, SID/epoch và freshness sau chờ khóa và ở final write. Kiểm proof tamper, tối thiểu hóa log/Agent, kiểm nguồn audit còn bền hoặc chặn ghi nhạy cảm mới. Vòng đời log/audit áp đúng tài liệu sở hữu. |
| NFR-ACC-01, NFR-PERF-01/02 | QV-05. Đánh giá đọc hiểu lỗi, keyboard/touch, trạng thái chủ động và render Web/native theo chuẩn. Đo theo phạm vi được duyệt, báo giới hạn thiết bị/topology. |

## Kiểm tra Constitution sau thiết kế

| Điều | Kết quả đánh giá thiết kế |
| --- | --- |
| I | Đạt ở thiết kế. [Mô hình dữ liệu](data-model.md) và giao thức trên giữ Core là authority, dùng constraint DB và authority giờ Core. Điều kiện trước bật là mọi writer tương thích và các khả năng được mở lại đúng ma trận khi DR. |
| II | Đạt ở thiết kế. [Binding và bằng chứng Core](contracts/seat-change.md#bằng-chứng-và-quyền-hiện-hành) bảo vệ exact owner/order/op. [Ma trận xác thực](contracts/seat-change.md#phân-quyền-thao-tác) giữ scope riêng, kiểm thu hồi dưới khóa và phân biệt lỗi quyền với kết quả nghiệp vụ. Không đưa quyền ghi, QR hoặc credential vào Agent. |
| III | Đạt ở thiết kế. [Contracts](contracts/seat-change.md) xác lập owner và format, [data model](data-model.md) giữ persistence trong Core, event cross-service bằng ID. Binding, trạng thái bền vững, proof và DR vẫn giữ trong owner tương ứng. Cần kiểm contract vectors đa ngôn ngữ. |
| IV | Đạt ở thiết kế. Các kênh giữ vai trò bốn app, áp DESIGN và chuẩn UI/motion. Thiết bị native và review render còn ở giai đoạn triển khai. |
| V | Đạt cho tài liệu. [Quickstart](quickstart.md) quy định kiểm thật theo SHA và điều kiện. Các ca thu hồi, mất local state, lease hết hạn, cleanup và phục hồi từng capability được chỉ rõ. Chưa có bằng chứng B-09 runtime. |

Không đề xuất ngoại lệ Constitution. R01 được bảo toàn bởi điều kiện kiểm mọi ghế đích trước chuyển quyền. R02 được bảo toàn bởi proof và projection riêng. R03 được bảo toàn bởi các mốc DUR và ledger. R04 dùng nguồn canonical và giữ OPEN-05/API là đề xuất Gate 2. R05–R08 được truy vết qua ma trận quyền, phục hồi pre-claim, vòng đời ledger, ma trận DR và các ca QV liên quan. Phê duyệt Plan là điều kiện cho Gate 3.
