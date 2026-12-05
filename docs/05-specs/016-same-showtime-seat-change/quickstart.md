# Hướng dẫn kiểm chứng — B-09

Đây là kế hoạch chạy sau khi các thành phần tương ứng được triển khai và cấp quyền. Baseline v0.4 chưa có B-09 runtime. Đối chiếu [ma trận yêu cầu](plan.md#truy-vết-yêu-cầu), [hợp đồng](contracts/seat-change.md) và [bất biến dữ liệu](data-model.md#ràng-buộc-và-trạng-thái).

## Điều kiện

- Ghi SHA, phiên bản Node, PostgreSQL 16, cấu hình, topology Core/replica, clock, cách giả lập downstream và danh sách migration thực tế. Dùng PostgreSQL Testcontainers theo [suite hiện có](../../../services/cinema-core/tests/integration/booking-migrations.test.ts). DB, volume và tài khoản thử cô lập, không dùng dữ liệu daily. Nếu cần Compose, áp dụng [quy trình một stack](../../07-guides/local-auth-and-docker.md), giữ resource của phiên khác.
- Hai khách, hai rạp trở lên theo NFR; cùng suất có Standard/VIP/Sweetbox, đơn gồm ghế đổi và ghế ngoài tập, 0đ, ưu đãi, combo, điểm/snapshot. Chuẩn bị ghế trống chưa có allocation, hold còn/hết hạn, vé khác, hủy chờ/đã xử lý, suất tạm dừng, vé đã soát, vé thay và lịch sử.
- Kịch bản kiểm quyền tại cửa cần cho phép soát thật trong khung O-01. Tranh ghi nhánh Core tại barrier với thời gian/state fixture hợp lệ hoặc thử kịch bản thứ tự ở lớp giao dịch với ranh giới thời gian được giải thích. Không mở cửa trước giờ hoặc giả định một ca hợp lệ của B-09 và O-01 luôn đồng thời về thời gian nghiệp vụ. Kiểm cả cửa sổ T−30 và cửa soát độc lập tại entry points.
- Chạy baseline hỗ trợ theo quyền được giao. `npm test` hoặc `npm run test:all` ở gốc khi có thay đổi Web. Lệnh đã khai báo: `npm run test:contracts`, `npm run test:identity:unit`, `npm run test:notification:unit`, `npm run test:edge-signer`, `npm run test:migrations --workspace=@platform/cinema-core`, `npm run test:integration --workspace=@platform/cinema-core`. Các lệnh hiện có không mặc nhiên bao phủ B-09. Khi có suite B-09, đưa vào scripts tích hợp hiện có hoặc báo lệnh suite mới ở SHA triển khai. Không gọi payment/email thật trong kiểm đấu tranh hoặc fault injection.

## Nhóm kịch bản

| Nhóm | Cách kiểm và kết quả cần quan sát |
| --- | --- |
| QV-01 — Ánh xạ và quyền lợi | Contract vector và DB thật cho partial/all, loại/cặp, duplicate nguồn/đích, số lượng, đích ghế mình/vé khác trong hoặc ngoài tập, chain/cycle, một thành phần Sweetbox bị chiếm, phí 0 và giữ snapshot thực trả/ưu đãi/combo/điểm. So sánh tập quyền cũ/mới, allowance và outbox. Xem trước để một khách khác lấy đích, kiểm Core từ chối cả tập rồi thử lựa chọn mới sau terminal. |
| QV-02 — Xác thực và thời gian | Hai owner và hai cinema scopes, phiên hết hạn/thu hồi trước và trong lần ghi, tài khoản khác lookup mã đúng, stale version và cross-order binding. Kiểm `T−30−ε`, `T−30`, `T−30+ε` bằng đồng hồ có thể điều khiển trong test, đồng thời có test PG thật cho lấy giờ sau lock wait. Không dùng client timestamp. Mở lại khi từ chối hủy, kiểm trường hợp hết cửa sổ và giữ trạng thái hủy khác. |
| QV-03 — Tranh chấp PostgreSQL | Dùng ≥ hai connection transaction với barrier trước khóa, sau khóa, trước commit. Chạy cả hai thứ tự khả thi của B-02/B-06/B-09, O-01/O-05, R-01/R-02, R-05–R-07. Hai mã khác cùng nguồn/cùng đích, cùng mã lặp, lookup song song, hold cleanup/expiry, stale fence, lỗi unique/deadlock. Dùng các session/role riêng và chạy kiểm một ghế ghi nhận nhiều khách theo NFR; bài nhiều tập giao nhau cũng phải kiểm. |
| QV-04 — Lookup và durability | Lookup cùng mã sau mất mạng, restart, quá T−30 và sau soát/hủy. Quan sát pre-claim, claim PROCESSING, lease takeover có quyền, commit response lost và đã nhận. Kiểm idempotency byte/canonical outcome, đối chiếu error classification, replay xung đột payload, thiếu quyền và khôi phục qua kênh khác. Thực hiện fault matrix bên dưới. |
| QV-05 — Bằng chứng, QR và UI | Zod/JSON Schema/Pydantic vector theo ADR-0014, cross-channel parity. Thiếu proof, sai chữ ký hoặc issuer/aud/key/customer/order/showtime/op/hash, payload bị sửa, hoặc outcome sai. Buaa giữ đang xác minh, không khẳng định thành công. Với QR lưu trước partial/full, scan online ghế hiện hành, từ chối nguồn/đã soát/hủy, phần ngoài tập còn quyền. Đánh giá keyboard, focus, screen reader, tiếng Việt, thông báo bằng văn bản, Motion giảm, Web/mobile render và native iOS/Android. Kiểm khi Buaa gián đoạn, màn hình trực tiếp tra cùng thao tác. |
| QV-06 — Event và audit | Duplicate/out-of-order Kafka, crash consumer sau inbox commit trước ACK, quầy không đọc thông tin quá quyền, email fail/timeout/retry và resend sau cancellation. Một căn cứ thành công/operation, mã dedupe theo kênh, không rollback quyền, không ghi QR/credential vào event/log. Collector audit fail khi còn buffer bền vs mất khả năng giữ audit, kiểm fail closed nhánh ghi mới. |
| QV-07 — Migration và DR | Chạy fixture hợp lệ và bất nhất với QR cũ, cặp thiếu gốc, quyền đã soát/hủy, đổi đã commit. Bật/tắt writer, giữ B-07/scan/lookup và event. DR riêng theo NFR-DR-01, đối chiếu backup manifest, ledger, quyền và event/inbox với điểm dữ liệu khôi phục. Báo thiếu rõ ràng. |

Mỗi ca PG ghi thứ tự barrier, thời điểm quyết định Core, kết quả từng request và snapshot trước/sau của allocation, vé đang quyền, lineage, lượt đổi, lịch sử thao tác, quyền ngoài tập, tài chính, audit và outbox. Ngăn test đạt do từ chối mọi lệnh bằng ca hợp lệ dương và mỗi thứ tự có thể xảy ra. Tách kết quả lỗi nghiệp vụ, lỗi hệ thống và timeout. Với deadline chờ lock, bắt đầu giữ hàng suất trước mốc, giải phóng sau mốc và dùng bằng chứng giờ DB để xác nhận nhánh từ chối. Benchmark theo workloads đã duyệt của NFR-COR-01, báo thêm thời gian chờ khóa/độ trễ B-09 nếu đo, giữ mẫu số và không gán ngưỡng đọc/hold/lập đơn thành SLA đổi ghế.

### Bổ sung theo các finding Plan

| Ca | Thiết lập và kết quả cần quan sát |
| --- | --- |
| QV-02 · R05 quyền và thu hồi | Dùng hai luồng cùng advisory lock. Nhánh Core áp dụng thu hồi trước claim hoặc trước pha ghi thì 401, không commit quyền, lượt, outbox success hay ghi đè kết quả lịch sử. Nhánh giao dịch commit trước thu hồi giữ quyền/lượt/kết quả, phiên cũ bị chặn lần sau. Làm heartbeat/watermark mất freshness trong khi request chờ lock và trước final write, kỳ vọng 503 và rollback kể cả khi Identity preflight đã ALLOWED. Chạy wrong owner, scope/action sai, stale SID/epoch và Identity trả ALLOWED lệch binding. Nêu riêng precedence và phản hồi lỗi công khai. Kiểm trước/sau cả bảng quyền, proposal/ledger và outbox. |
| QV-04 · R05 đăng nhập lại | Ngắt phản hồi sau commit, thu hồi phiên cũ rồi xác thực lại đúng owner với SID/epoch mới. Lookup cùng ID trả kết quả cũ đã xác minh, quyền hiện hành đọc riêng. Phiên cũ/khác owner không trả dữ liệu, không làm terminal đổi trạng thái. |
| QV-04 · R06 trước claim | Chặn confirm trước khi Core claim, xóa toàn bộ local state, luân phiên Web → Mobile → Buaa và chiều ngược. Đơn có ít nhất hai proposal, gồm ánh xạ giống nhau. Tìm đúng ID, so exact binding và không auto-select. Core GET PREPARED khi confirm cũ vẫn trên dây. Cho confirm cũ tới sau lookup hoặc sau lần khách xác nhận lại đúng ID ở kênh mới. Có tối đa một claim thành công và một lần đổi. Kiểm khác biệt giữa proposal chưa gửi, đang xử lý, terminal và unknown, cùng lần độc lập trên tập quyền khác vẫn hoạt động. |
| QV-03/04 · R07 fencing | Dùng giờ PG điều khiển được và barrier cho lease còn hạn, đúng hạn, hết hạn, hai contender CAS, worker cũ tiếp tục sau takeover, và worker hết lease khi chờ khóa. Chỉ instance fence đang hợp lệ ghi terminal, stale worker rollback mọi domain writes. Crash trước/sau commit, rollback biết chắc và mất ACK commit. Retry hữu hạn dùng cùng mã, lookup trước retry khi chưa rõ. |
| QV-04/07 · R07 cleanup/replay | Trong fixture có lifecycle được duyệt mô phỏng, đồng thời dọn và confirm/replay/lookup. Trước dọn kết quả terminal replay nguyên trạng. Sau dọn không có trạng thái proposal claimable mà thiếu terminal. Replay mã cũ và cached payload không tái tạo, không tạo quyền hoặc event. PROCESSING hoặc chưa đủ điều kiện không được dọn. Tách hồ sơ lịch sử còn lưu khỏi admission. |
| QV-06/07 · R08 DR | Backup trước một lần đổi rồi commit, giữ receipt khách, event đã thấy phía Notification, inbox/delivery và checkpoint còn sống. Restore Core về backup, kiểm từng hàng ở [ma trận DR](data-model.md#ma-trận-phục-hồi-sau-mất-core-db). Lookup không báo PREPARED/NOT_FOUND có thể retry; B-07 và scan không hồi sinh quyền nguồn; ký lại, CDC, consumer và email không phát lặp. Khôi phục theo bằng chứng một trường hợp hòa giải được và một trường hợp mất dữ liệu không đủ căn cứ. Chỉ mở capability đã đạt điều kiện, báo khoản dữ liệu còn thiếu cùng RTO/RPO thực đo. |

## Các mốc gây lỗi

| Mốc | Cách chặn và kỳ vọng |
| --- | --- |
| DUR-01 | Dừng đột ngột tiến trình Core trước durable commit, gồm trước claim và sau fenced claim nhưng trước commit. Giữ DB và phụ thuộc khỏe, kiểm rằng quyền và lượt chưa đổi, không phát hành/outbox success. Lookup cũ trả PREPARED/PROCESSING hoặc trạng thái đúng ở nguồn. Chỉ replay theo binding và quyền hiện hành sau lookup. |
| DUR-02 | Quan sát bằng connection độc lập thấy COMMITTED/outbox, giữ phản hồi chưa đến khách rồi ngắt tiến trình. Restart và tra mã cũ, trả outcome lịch sử, ký lại khi cần. Trạng thái quyền không quay lui; lặp không tạo vé, lượt hoặc sự kiện mới. |
| DUR-03 | Quan sát committed và khách nhận receipt đã xác minh rồi ngắt tiến trình. Khởi động lại, lookup và B-07 xác nhận kết quả còn nguyên, QR cũ và quyền tương ứng vẫn theo Core. Replay không thay quyền và tác dụng phụ. |
| DR mất DB | Cô lập bài tập theo NFR-DR-01. Gây mất DB thử, phục hồi từ backup đã xác minh, đối chiếu RTO/RPO đã duyệt và tác dụng phụ sau điểm restore. Không dùng seed thay restore. Kiểm Side-Effect Fence và điều kiện mở lại từng khả năng theo ma trận DR, kể cả worker Notification chứa sự kiện đã sống qua lần restore. |

DUR dùng barrier hoặc hook test tại commit/response, bằng chứng DB độc lập và bằng chứng delivery phía client, không đoán mốc theo sleep. Giữ ≤ 5 phút mỗi bài đủ điều kiện cho bộ phục hồi Core/đặt trực tiếp/xem đơn-vé và kiểm trạng thái theo NFR-DUR-01. Kiểm runtime B-09 theo ba mốc trong cùng thiết lập. Bài mất Core DB dùng RTO ≤ 60 phút và RPO ≤ 24 giờ trong phạm vi NFR-DR-01, không áp hai ngưỡng này cho restart. Mốc ≤ 5 phút của DUR là bài phục hồi hành trình và trạng thái đủ điều kiện, không bắt buộc chốt mọi thao tác còn unknown.

## Xác nhận tài liệu tại Gate 2

Có thể chạy ngay từ repo root. Kiểm thứ tự nguồn và review traceability, diff chỉ gồm tài liệu thiết kế, từng link Markdown, kiểm Spec Kit có đủ artifact, và CI tại HEAD.

```powershell
$env:SPECIFY_FEATURE_DIRECTORY = 'docs/05-specs/016-same-showtime-seat-change'
./.specify/scripts/powershell/check-prerequisites.ps1 -Json -RequireSpec
git diff --check
```

Dùng bộ kiểm tài liệu được [CI](../../../.github/workflows/ci.yml) ghim và bản vá tương thích của repo. CI nền không thay kết quả test B-09, PostgreSQL, native, email thật hoặc provider. Mỗi điểm mở tích hợp ở [kế hoạch](plan.md#phụ-thuộc-và-hiện-trạng) có bằng chứng đạt sau khi kiểm đúng phiên bản.
