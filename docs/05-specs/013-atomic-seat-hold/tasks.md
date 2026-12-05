# Tasks — B-02 Giữ ghế nguyên tử

**Đầu vào** [Spec v0.1.1](spec.md) tại `65a0cd7500754040bb18b373ccca6a0232042a55`, [Plan](plan.md) tại `d3ab707595729dd2cce1e996565769d5a2b7bddc`, [Research](research.md), [Data Model](data-model.md), [biên hợp đồng](contracts/booking-seat-hold.md) và [Quickstart](quickstart.md).

**Phạm vi** Phân rã thiết kế. Thực thi, migration, nghiệm thu và cắt đổi thuộc đợt được cấp quyền riêng. [Tasks B-01 đã merge](https://github.com/NhiBuaa/movie-booking-agent/blob/ab3dfb0a3af12ea736d3233a07d92a76f73b45b6/docs/05-specs/010-booking-order/tasks.md) tại `ab3dfb0a3af12ea736d3233a07d92a76f73b45b6` khớp bản review `13ba701d19ee852c373fd23030a9892f55b3094a`.

**Cách đọc** ID `Tnnn` thuộc B-02. Mã ghi rõ `B-01 Tnnn` dẫn công việc đã có. Các mục B-02 liên quan file dùng chung là đầu vào, tiêu chí, bàn giao hoặc mở rộng bằng chứng cho **cùng** đầu việc B-01. Owner B-01 giữ quyền ghi, liên kết mã B-01, diff/SHA và bằng chứng tương ứng trong PR thực thi chung. Cộng tác viên B-02 giao vector/tiêu chí và nhận bằng chứng qua owner. [P] chỉ áp dụng cho nhóm đã đủ phụ thuộc và có file, dữ liệu và tài nguyên test riêng.

## Phase 1 — Chuẩn bị và xác định quyền sở hữu

- [ ] T001 **Owner điều phối B-01/Core · Sau quyền thực thi và baseline B-01 T001.** So main tại lúc thực thi với `docs/05-specs/013-atomic-seat-hold/plan.md`, [Tasks B-01 tại baseline bàn giao](https://github.com/NhiBuaa/movie-booking-agent/blob/d1a11d5fd5da344bdde7b697ef5fd605ce226e03/docs/05-specs/010-booking-order/tasks.md), Web fixture và nguồn Core. Bàn giao quyết định D06 đã xác nhận cho B-01/Core, D-01 và Identity/A-05. Ghim SHA main và [baseline bàn giao #41](https://github.com/NhiBuaa/movie-booking-agent/commit/d1a11d5fd5da344bdde7b697ef5fd605ce226e03) hoặc revision thay thế đã được duyệt. Đối chiếu provenance #40/#38 trong [D06](research.md#d06--hợp-nhất-migration-core), xác nhận review/CI theo SHA thực thi và chốt owner/worktree trước khi ghi vào các file dùng chung. Liệt kê runner hiện có, ledger 0001–0003, dấu hiệu xác minh 0004, `services/cinema-core/src/main.ts`, `docker-compose.dev.yml`, `docker-compose.prod.yml`, `services/cinema-core/Dockerfile` và owner sửa mỗi nơi. Hoàn thành bàn giao khi PR thực thi dẫn nguồn quyết định `EXT.MIGRATION_BASELINE`, SHA nguồn và phần cần kiểm lại ở baseline triển khai. Tách kế hoạch kiểm V-12 và bằng chứng từng DB khỏi xác nhận thiết kế.
- [ ] T002 [P] **Owner dữ liệu Core và đầu mối phụ thuộc · Sau T001.** Đối chiếu B-01 T003, `docs/05-specs/010-booking-order/sources.md` và `docs/05-specs/013-atomic-seat-hold/contracts/booking-seat-hold.md`. Lấy bằng chứng M-03/M-04 về version, trạng thái và khóa writer. Ghi điều kiện A-02/A-05, ADR-0008, Mobile/Gateway, Buaa, combo/voucher và B-08/B-05/B-06. Hoàn thành khi mỗi phụ thuộc có owner, ref bằng chứng hoặc điều kiện chặn mở tuyến thật.
- [ ] T003 [P] **Owner fixture B-01 · Sau T001.** Bổ sung đầu vào cho B-01 T002 tại `services/cinema-core/tests/fixtures/booking.ts`. PostgreSQL 16 và Redis cô lập, hai rạp/sơ đồ, phòng >64 ghế, Sweetbox, ghế bảo trì, vé hiện hành, 20 tài khoản, kết nối độc lập và barrier. Hoàn thành khi fixture tái lập, có correlation đã lọc và smoke qua đúng điểm vào, tách DB/volume/process daily.

## Phase 2 — Nền tảng chung và test-first

Các ca viết trước phải chạy được trên harness hoặc biên hợp đồng hiện có. Ghi bằng chứng chưa đạt vì hành vi cần bổ sung, khác lỗi import hoặc bootstrap.

- [ ] T004 [P] **Owner kiểm migration B-01 · Sau T002/T003 và bàn giao B-01 T002/T003.** Mở rộng B-01 T005 V-12 tại `services/cinema-core/tests/integration/booking-migrations.test.ts`. Giao vector M01–M14, DB trống, D-01 0001–0003, DB chỉ có 0004 cũ và DB có cả hai nhóm; ba nền cũ phải có đối chứng đủ/thiếu bằng chứng theo V-12, sai ledger/schema/checksum, cạnh tranh, ngắt, retry và no-op. Chuẩn bị oracle timestamp/provenance, SQL trong image, job DDL và startup read-only qua cùng manifest. Giữ các ca #39 về revocation, quyền hiệu lực và image rollback. Hoàn thành phần test-first khi bộ fixture và kỳ vọng so dữ liệu discovery/thu hồi, ledger và đường đóng gói được owner nhận. T010 chạy qua đường ghép thật.
- [ ] T005 [P] **Owner hợp đồng Booking B-01 · Sau T002/T003 và bàn giao B-01 T002/T003.** Bổ sung vectors B-02 vào B-01 T004 tại `packages/contracts/tests/booking-contracts.test.ts`. Kiểm hold ID, `holdExpiresAt`, `serverTime` UTC RFC 3339, phạm vi operation ID, `PROCESSING/SUCCEEDED/REJECTED`, kết quả lịch sử khác trạng thái hiện tại, trạng thái sai chủ bị lọc và hai vị trí Sweetbox. Hoàn thành khi vectors nhắm một schema B-01 và sẵn cho T011.
- [ ] T006 [P] **Owner kiểm quyền B-01/Identity · Sau T002/T003 và bàn giao B-01 T002/T003.** Thêm R07 V-02 vào B-01 T006 tại `services/cinema-core/tests/integration/booking-authorization.test.ts`, `services/identity-service/tests/integration/booking-authorization.test.ts` và `packages/contracts/tests/password-recovery.contract.test.ts`. Thử cả hai chiều allow/deny, đảo thứ tự phản hồi, thiếu một quyết định, sai schema/HTTP-code/action/subject/SID/epoch, Identity unavailable, projection suy giảm khi live endpoint còn truy cập được và hai allow. Kiểm 401 assertion → 401 thu hồi → 503 suy giảm/thiếu căn cứ → 403 entitlement, kể cả nhiều lỗi đồng thời. Có lookup/replay chỉ đọc và resume có ghi. Hoàn thành khi ca ghi rõ 0 tác dụng nghiệp vụ/0 lộ dữ liệu khi bị chặn và cách đo hai cuộc gọi ngoài transaction dưới một deadline.
- [ ] T007 [P] **Owner fixture thu hồi B-01 · Sau T002/T003 và bàn giao B-01 T002/T003.** Bổ sung V-09 cho B-01 T013 trong `services/cinema-core/tests/fixtures/booking-revocation-topology.ts`, dựa trên `packages/test-harness/src/testcontainers-stack.ts`. Cô lập Identity/PostgreSQL/CDC và replica. Tạo barrier sau live checks, khi đợi khóa và trước/sau ghi. Hoàn thành khi smoke nền A-05 đạt, điểm đo từng Core và đồng hồ đối chiếu được. Handler thật nối ở T026.
- [ ] T008 [P] **Owner kiểm outcome/audit B-01 · Sau T002/T003 và bàn giao B-01 T002/T003.** Đưa V-06/V-12 vào B-01 T007 tại `services/cinema-core/tests/integration/booking-idempotency.test.ts` và `services/cinema-core/tests/integration/booking-audit.test.ts`. Viết trước ca admission/retention, cleanup cạnh tranh, lease/fence cũ, cùng mã khác nội dung hoặc sai chủ/loại, xác nhận chỉ gắn một lệnh, lỗi nguồn audit và lỗi đích. Hoàn thành khi phân biệt terminal bất biến, thứ tự lỗi quyền, kiểm allowlist và 0 tác dụng nghiệp vụ từ lệnh bị chặn.
- [ ] T009 **Owner thiết kế kiểm giao dịch B-01 · Sau T002/T003 và contract B-01 T008.** Chuẩn bị gói vector/harness test-first cho V-01/V-03/V-04/V-05/V-06/V-08. Giao cho owner B-01 T021 ở `services/cinema-core/tests/integration/booking-ticket-transaction.test.ts` và chuyển V-08A/B cho owner T045 ở `services/cinema-core/tests/integration/booking-purchase-boundary.test.ts`. Gói có fixture, điểm đồng bộ, đầu vào và kỳ vọng hàng DB cho tập giao/rời, cùng chủ khác suất, Sweetbox, rollback khi bước ghi đơn/dành lượt giả lập thất bại, các biên giờ, tranh chấp thay đổi suất, replay từ chối và dọn trễ. R08 gồm busy/partial, timeout sau grant tiềm năng, owner-safe release, lease/fence, Redis/fallback đồng thời và hồi phục, PostgreSQL lỗi/COMMIT chưa rõ. Hai vector V-08A/B chuẩn bị H1/U, đối chứng chặn CREATE trước chuyển, lookup sau chuyển, H2 cùng U trên tập khác trước hạn gốc và cleanup H1. Nhánh B thêm oracle quyền TICKET độc lập. Hoàn thành khi vectors chạy được trên contract/harness và owner nhận. B-01 T021 hoàn tất phần viết/chạy ca nền sau B-01 T017–T019. Ca có thể đỏ do thiếu hành vi. Kiểm thật thuộc T018/T019/T020 và V-08A/B tích hợp thuộc T021.
- [ ] T010 **Owner runner/DDL B-01 · Sau T002/T004 và đầu ra B-01 T010/T011.** Nhận đúng một kết quả tích hợp của B-01 T010/T011 sau `EXT.MIGRATION_BASELINE`. Owner giữ `services/cinema-core/src/infrastructure/booking.schema.ts`, thực thi phương án A qua `services/cinema-core/src/db/migrate.ts` và đưa nguyên nội dung 0004 vào cùng thư mục SQL được đóng gói. Chuyển caller infrastructure và kiểm lại theo D06. Cùng owner ghép `services/cinema-core/src/main.ts`, `docker-compose.dev.yml`, `docker-compose.prod.yml` và `services/cinema-core/Dockerfile` nếu cần để job dev/prod chạy CLI canonical và startup chỉ xác minh cùng manifest/ledger bằng role runtime qua `assertCinemaCoreSchema()`. Giữ một connection giữ khóa, rollback, tiếp nhận 0001–0004 và version/checksum theo M1/M2. Chốt version Booking tại SHA tích hợp. Kiểm fingerprint, định nghĩa hàm trigger và quyền hiệu lực. Dừng nếu có ledger cạnh tranh hoặc Booking DDL ngoài manifest. Giữ “Mỗi ghế thuộc tập 1–6 vị trí phân biệt, cả hai vị trí của mỗi Sweetbox.”, “Unique có điều kiện theo chủ khi trạng thái lưu là ACTIVE.”, “Một dòng hiện tại cho mỗi `(showtimeId, seatId)`, loại HOLD hoặc TICKET, trỏ đúng một hold hoặc vé.” và `ACTIVE/RELEASED/CONVERTED/EXPIRED`. Hoàn thành khi có kết quả M01–M14 tại SHA/manifest tích hợp, gồm bảo toàn dữ liệu discovery/thu hồi và xác minh artifact production, dùng fixture cô lập.
- [ ] T011 **Owner contracts/Identity/Core B-01 · Sau T005/T006 và đầu ra B-01 T008/T009/T012.** Nhận đầu ra đã tích hợp từ B-01 T008/T009/T012 tại `packages/contracts/src/booking/index.ts`, `packages/contracts/src/auth/password-recovery.ts`, `services/identity-service/src/presentation/http/auth-assertion-internal.controller.ts` và `services/cinema-core/src/auth/session-freshness.guard.ts`. Giữ evaluator xác minh đúng action và ngữ cảnh, 0 fallback. Hoàn thành khi vectors T005 và phần evaluator/guard/harness của T006 đạt, hồi quy A-05 đạt và ADR-0008 có bằng chứng hoặc được ghi là chặn tuyến thật. Các ca đòi hai authorization qua handler thật chỉ chốt ở T026. Nối hai quyết định vào CREATE ở T017.
- [ ] T012 **Owner suite quyền B-01 · Sau T007/T011 và fixture B-01 T013.** Giao vectors V-09 để owner hoàn tất phần test-first B-01 T014 tại `services/cinema-core/tests/integration/booking-vs-revocation-races.test.ts`. Dùng T007 và vectors T006. Ca projection suy giảm giữa allow và chốt, assertion/live evidence hết hạn khi chờ, logout đúng SID/epoch, hai thứ tự commit–thu hồi, phiên khác phạm vi. Hoàn thành khi có kỳ vọng 401/503 và rollback hoặc bảo toàn kết quả theo thứ tự tại Core. Chuyển ca sang handler thật ở T026.
- [ ] T014 **Owner transaction B-01 · Sau T009/T010/T011/T012 và đầu ra B-01 T014/T015/T016.** Nhận ranh giới do B-01 T016 tích hợp tại `services/cinema-core/src/booking/transaction.ts`. Read Committed, khóa chủ thể chung thu hồi → neo suất/nguồn → đơn/hold → quote → ghế theo thứ tự → voucher → kỳ ghi. Giữ 500 ms tổng, 100 ms cuối, ≤100 ms mỗi khóa, ≤250 ms mỗi statement theo thời gian còn lại. Recheck epoch/SID, health/độ mới projection, hạn assertion/cả hai live evidence, giờ DB, version và fence sau chờ. Identity, Redis và backoff ngoài transaction. Hoàn thành khi boundary được bàn giao, harness T012 kiểm đúng chặn/rollback và có đường tra cùng mã khi COMMIT chưa rõ. Chốt nghiệm thu trên handler thật ở T026.
- [ ] T013 **Owner outcome/audit B-01 · Sau T008/T014 và đầu ra B-01 T017/T018.** Nhận và kiểm phần B-02 do B-01 T017/T018 bàn giao ở `services/cinema-core/src/booking/operation-store.ts` và `services/cinema-core/src/booking/audit.ts`. Giữ `(subject, operationType, operationId)`, canonical nội dung, liên kết xác nhận, `issuedAt ≤ dbNow + 60s`, `dbNow < admissionUntil = issuedAt + 24h`, `cleanupAfter = max(admissionUntil, terminalAt + 24h)`. Lease PostgreSQL 30 giây, đúng fence khi chốt, terminal bất biến và giữ PROCESSING chưa rõ. Audit bền cùng ghi nhạy cảm, lỗi đích gửi bù cùng ID. Hoàn thành khi T008 đạt và 0 ghi mới từ mã sai nội dung hoặc fence cũ.

## Phase 3 — US1 Giữ đúng danh sách đã xác nhận (P1)

**Mục tiêu và kiểm độc lập** Từ yêu cầu đã xác nhận hợp lệ, Core trả đúng hold 1–6 ghế cùng đơn chờ, hạn và giờ Core. Dùng dữ liệu suất và phiên thử đã biết. Ca xác nhận sai, thiếu nửa cặp hoặc lỗi ghi đơn phải có 0 tác dụng nghiệp vụ.

- [ ] T016 [US1] **Owner kiểm HTTP/Web B-01 · Sau T013 và phần test-first B-01 T020/T022.** Nhận phần test-first V-01/V-02/V-03 trong B-01 T020/T022 ở `services/cinema-core/tests/integration/booking-ticket-http.test.ts`, `apps/customer-web/tests/booking-core-bff.test.ts` và `apps/customer-web/e2e/booking-ticket.spec.ts`. Viết trước ca chọn/xác nhận, giữ đúng qua A-02, đúng ID suất, lỗi Origin/chủ, không mua từ fixture, cutoff và giờ/hạn Core. Kiểm lookup theo đúng quyền, mã gốc khi timeout và không tự tạo lệnh. Hoàn thành khi đã giao bộ kiểm ở biên hợp đồng và xác định hành vi thiếu. Kết quả thực thi trên handler thuộc T018.
- [ ] T015 [US1] **Owner nguồn/quote B-01 · Sau T013/T016 và đầu ra B-01 T019/T023/T024/T025.** Nhận nguồn, snapshot, giá và quote đã tích hợp theo B-01 T019/T023/T024/T025 ở `services/cinema-core/src/booking/source-repository.ts`, `services/cinema-core/src/booking/snapshot.ts`, `services/cinema-core/src/booking/quote-service.ts` và `services/cinema-core/src/booking/seat-events.ts`. Ràng buộc version suất/sơ đồ/cặp ghế với quote đúng chủ; đọc hiệu lực theo giờ Core, invalidation chỉ báo lấy lại snapshot. Hoàn thành khi chọn hoặc quote chưa có hold, version đổi đòi xác nhận lại và SSE mất vẫn lấy đúng trạng thái/hạn.
- [ ] T017 [US1] **Owner duy nhất CREATE/DB B-01 · Sau T015/T016 và ca test-first B-08/mua B-01 T015.** Nhận và rà bằng chứng logic B-02 trong đúng B-01 T026 tại `services/cinema-core/src/booking/order-service.ts`, `services/cinema-core/src/booking/seat-allocation.ts` và `services/cinema-core/src/booking/hold-expiry.ts`. Một CREATE, dùng hai live checks của T011, transaction T014 và fence T013. Xác minh `decisionAt < T − 300 giây`, `createdAt = decisionAt`, `expiresAt = decisionAt + 300 giây` dưới đồng hồ DB sau chờ, xử lý cấp phát chưa có dòng và rollback tập ghi thử khi số dòng thiếu. Ghi đủ quyền/hold/đơn/outcome/audit/outbox cùng tác dụng B-01. Dọn hết hạn đúng loại HOLD và đúng ID, không gỡ TICKET/hold kế tiếp hay hồ sơ đối soát. Nhận điều phối D03 vào cùng owner: NX theo ghế, thứ tự ổn định, attempt token riêng trên operation ID ổn định, technical lease hữu hạn không tự gia hạn, partial cleanup, tra outcome và xác minh ownership sau timeout, compare-and-delete nguyên tử, bounded retry/load, fallback chỉ khi Redis không khả dụng và probe chuyển dần. Busy giữ nguyên chế độ. Worker chưa vào transaction phải tra lại nếu lease Redis đã hết. Worker đang ghi chỉ chốt nếu lease/fence PostgreSQL và quyền còn hiệu lực. Cả hai đường chốt cùng DB/authorization/constraints/fence. Hoàn thành khi owner bàn giao một CREATE dùng chung và ca giữ ghế ở cấp giao dịch chạy đúng trên fixture. Handler/V-02/V-09 nhiều replica, Redis fault/fallback và REVISE/voucher/B-08 tích hợp đầy đủ còn ở T018/T019/T021/T026. Thông số Redis cần qua T027.
- [ ] T018 [US1] **Owner Core HTTP/Web B-01 · Sau T017 và B-01 T029 (gồm T027/T028).** Nhận biên Core HTTP/Web của B-01 T027/T028/T029 tại `services/cinema-core/src/booking/booking.controller.ts`, `apps/customer-web/src/app/api/booking/v1/[...path]/route.ts`, `apps/customer-web/src/server/booking-core-client.ts` và `apps/customer-web/src/features/booking/model/booking-session.ts`. Dùng đúng CREATE/lookup B-01, đọc hiện hành theo quyền, không yêu cầu cặp live chỉ để đọc. Giữ cặp mã khi phục hồi, private/no-store và đường Core tách fixture. Hoàn thành khi T016 đạt bằng Core/Web thật cho đặt chỉ vé, đúng một đơn chờ và trạng thái/hạn Core. Đây là mốc MVP chỉ vé. Lỗi voucher có thể thử tại seam, còn CREATE đủ tổ hợp và REVISE/B-08 chạy trên T034/T043/T044 theo T021 và T028.CW.

## Phase 4 — US2 Nhận kết quả rõ ràng khi có tranh chấp (P1)

**Mục tiêu và kiểm độc lập** Hai kết nối Core với cùng suất/tập giao nhau hoặc cùng chủ khác suất. Chỉ bên đủ điều kiện thắng ghi đủ bundle. Tập rời của hai chủ đủ điều kiện cùng thành công. Redis chỉ điều phối.

- [ ] T019 [US2] **Owner suite giao dịch B-01 · Sau T018.** Chạy V-05 dùng gói T009 đã nhập B-01 T021 và đường CREATE thật từ T018 tại `services/cinema-core/tests/integration/booking-ticket-transaction.test.ts`. Một ghế 20 tài khoản × 10 vòng, hai tập giao nhau × 10, hai suất cùng chủ và tập rời không tranh voucher. Chạy Redis thật: NX busy 0 fallback/terminal, partial dọn đúng chủ, timeout tra outcome và xác minh token trước khi đi tiếp, hết lease/worker cũ, release đến muộn, đồng thời Redis/fallback và hồi phục trong khi fallback đang chạy, quá tải, DB down hoặc COMMIT chưa rõ. Hoàn thành khi đối chiếu từng bundle/outcome, 0 quyền thừa, 0 bản ghi mồ côi và không đổi TTL. Bàn giao bằng chứng tranh chấp vào B-01 T050. T027 nhận kết quả đo thông số dưới tải.

## Phase 5 — US3 Tiếp tục đúng lượt giữ sau gián đoạn hoặc hết hạn (P1)

**Mục tiêu và kiểm độc lập** Ngắt phản hồi quanh commit, gửi lại mã cũ hoặc đổi kênh. Kiểm kết quả lịch sử, quyền hiện hành, hạn gốc và khi hết hiệu lực.

- [ ] T020 [US3] **Owner suite giao dịch B-01 · Sau T019.** Chạy V-06/V-08 trong suite B-01 T021 cho CREATE-only, cung cấp kết quả cho T050 tại `services/cinema-core/tests/integration/booking-ticket-transaction.test.ts` và ca T008 theo `services/cinema-core/tests/integration/booking-idempotency.test.ts`. Hai nhóm riêng ×10 cho gửi lặp và mất phản hồi sau commit. Kiểm đang xử lý, terminal success/reject, sau T−5/hết quote, từ chối X dù ghế đã trống, ý định mới xác nhận lại, đúng hạn trước cleanup, old lease/fence và dọn cạnh tranh claim. Với hai vector V-08A/B, chạy đối chứng chặn H2 khi H1 còn active, rồi dùng trạng thái release/convert hợp lệ qua seam để kiểm lookup, H2 cùng U trước hạn cũ và dọn trễ bảo toàn outcome/TICKET/quyền H2. Đối chứng TICKET dùng yêu cầu đủ các điều kiện độc lập. Giữ ca reclaim hold hết hạn. Hoàn thành khi cùng lệnh chỉ một hiệu lực, đúng snapshot gốc và trạng thái hiện hành. T021 chốt V-08A/B và REVISE/voucher/B-08 trên handler đã ghép.
- [ ] T021 [P] [US3] **Owner kiểm biên mua B-01 và đầu mối B-08/B-05/B-06 · Sau T017 và đầu ra B-01 T045 (gồm T015/T043, T034 qua T043).** Dùng cùng suite B-01 T045 tại `services/cinema-core/tests/integration/booking-purchase-boundary.test.ts`. Nhận vector V-08A/B của T009 trong suite chung. Sau tích hợp REVISE/voucher, chạy cả hai biến thể với CREATE thật. Nhánh A dùng B-08 thật và kiểm release lặp. Nhánh B chuyển H1 thành TICKET bằng harness hợp đồng B-06 có thẩm quyền. Cả hai có đối chứng chặn khi H1 active, lookup của U sau chuyển, xác nhận/mã mới và H2 thành công trước hạn cũ trên tập khác, rồi dọn H1 và kiểm outcome/hạn gốc, quyền H2 và TICKET. Đối chứng ghế có TICKET dùng yêu cầu đủ điều kiện độc lập. Giữ các ca V-04/V-08 trước T, chờ/bác hủy, 0đ không khởi tạo thu và giữ hồ sơ chưa rõ qua hết hạn. Ghi riêng bằng chứng harness, giao cổng, callback và phát hành thật cho B-05/B-06.
- [ ] T022 [P] [US3] **Owner kiểm phục hồi B-01 · Sau T018.** Thực hiện V-07 cho Core/Web trong `services/cinema-core/tests/integration/booking-recovery.test.ts` và giao B-01 T050. Giữ ba điểm ngắt trước commit, sau commit trước phản hồi và sau phản hồi. Bắt buộc thêm H1 và đơn đã commit, ghi `createdAt`/`expiresAt`/outcome/quyền ghế, dừng Core trước hạn gốc và phục hồi sau hạn trong khi giữ PostgreSQL/phụ thuộc. Dùng hold gần hạn tự nhiên, giữ TTL 300 giây và chặn cleanup đến sau phép kiểm chính. Lookup đúng quyền thấy outcome cũ và hold hiện hành hết hạn. Replay giữ nguyên outcome/hạn, 0 hold/đơn mới và 0 quyền cũ còn dùng được. Yêu cầu mới đủ điều kiện được xét theo trạng thái hiện hành. T050 nhận bằng chứng mốc, 0 quyền sai, 0 bản ghi mồ côi, 0 tác dụng lặp và giữ trực tiếp/lookup phục hồi ≤5 phút từng bài. Kết luận T050 vẫn cần B-01 T044/T049.
- [ ] T023 [P] [US3] **Owner Buaa/app BFF B-01 · Sau T017, handoff B-01 T047 (gồm T028/T043), và nền Agent/executor có quyền.** Nhận bằng chứng V-11/CHK023 từ B-01 T047 ở `apps/customer-web/src/server/agent-booking-executor.ts`, `apps/customer-web/tests/agent-booking.test.ts`, `services/agent-service/src/schemas/booking.py` và `services/agent-service/tests/test_booking_schemas.py` theo ADR-0014. Kiểm sai xác nhận/giả kết quả, cấm Agent gửi CREATE, lọc credential/token/bí mật khỏi tiến trình Agent, model, prompt, checkpoint và model logs. Dùng sentinel giả và bằng chứng lọc. App/BFF thực thi đúng danh tính, Core kiểm lại, trực tiếp còn dùng khi AI lỗi. Hoàn thành khi chỉ hold/đơn chờ đã commit đúng ngữ cảnh hiện lên và cả vector Python/TypeScript đạt. B-01 T048 giữ xác minh mật mã/chữ ký cho phần mua/phát hành.
- [ ] T024 [P] [US3] **Owner Mobile/Gateway B-01 · Sau T017, handoff B-01 T046 (gồm T027/T043), nền iOS/Android và A-02 Mobile/Gateway R11.** Nhận kết quả tích hợp phần giữ từ B-01 T046 ở `apps/customer-mobile/src/features/booking/booking-client.ts`, `apps/customer-mobile/src/features/booking/BookingFlow.tsx` và `apps/customer-mobile/tests/booking-flow.test.tsx`. Hoàn thành khi iOS/Android gửi đúng xác nhận và mã, đọc theo đúng chủ, đọc lại snapshot khi đổi kênh/hết hạn, và đo riêng emulator/thiết bị thật. Dùng chung contract Core.
- [ ] T025 [US3] **Owner kiểm từng cặp/nền tảng B-01 · Theo từng mốc T025.WM/WB/MB/WA/MA.** Dùng đúng B-01 T053–T056 tại `apps/customer-web/e2e/booking-web-mobile.spec.ts`, `apps/customer-web/e2e/booking-web-buaa.spec.ts`, `apps/customer-mobile/tests/booking-mobile-buaa.test.tsx`, `apps/customer-web/e2e/booking-accessibility.spec.ts` và `apps/customer-mobile/tests/booking-accessibility.test.tsx`. Giữ V-06/V-11: đúng/khác chủ, kênh đích thiếu mã, trạng thái Core và hạn gốc, khả năng tiếp cận và phép đo riêng theo thiết bị. Hoàn thành và bàn giao theo từng dòng trong bảng checkpoint. T025 chỉ là tổng hợp sau đủ năm mốc. Các cặp và phép đo độc lập không chờ T025 tổng hợp.

## Phase 6 — Kiểm tích hợp, tải và mức sẵn sàng cắt đổi

- [ ] T026 [P] **Owner Core/Identity và kiểm chứng B-01 · Sau T012/T018 và đầu ra B-01 T051/T052.** Nhận wiring T051 và kiểm bằng chứng V-02/V-09 đã chạy qua B-01 T052 tại `services/cinema-core/tests/fixtures/booking-revocation-topology.ts` và `services/cinema-core/tests/integration/booking-vs-revocation-races.test.ts`. Lặp ma trận T006/T012 qua handler thật, gồm hai live decisions, lookup/resume, expiry khi chờ, projection lỗi, hai thứ tự thu hồi/commit và 0 ghi khi bị chặn. Hoàn thành khi báo từng replica/điểm Core, mốc durable Identity, mốc Core áp dụng, skew và đường rollback. SES-03 ≤5s đến điểm Core chậm nhất khi khỏe, SES-05/06 chứng minh thứ tự/fail-closed. ACK và harness cô lập chỉ là đối chứng.
- [ ] T027 [P] **Owner kiểm tải Core B-01 · Sau T019/T020/T022 và đầu ra B-01 T049/T050 (gồm T044).** Nhận và rà thông số công việc Redis từ phần V-05/V-10 của B-01 T049/T050 tại `scripts/perf/booking-correctness.k6.js`, theo `docs/05-specs/013-atomic-seat-hold/quickstart.md`. Preflight đủ mẫu và dữ liệu theo T049 bằng B-08 hợp lệ hoặc danh tính/ghế thử riêng. Chỉ ghi nhận yêu cầu trong pha đo, tách từ chối nghiệp vụ khỏi lỗi hệ thống và thiếu mẫu. Sau đó đo 3 đợt, 20 VU (16 duyệt/4 đặt), ramp 60s, ổn định 10 phút, nhịp 2s và timeout 10s. ≥100 thành công đúng/thao tác/đợt, p95 nearest-rank đọc ≤1s/CREATE ≤2s, lỗi hệ thống <1% từng loại và toàn bài, 0 vi phạm bất biến. Đo lease/timeout/bận/lỗi/queue/pool/probe và tải fallback khi hai đường cùng chạy, đủ dự trữ đọc/thu hồi. Hoàn thành khi có bảng thông số và điều kiện bật theo dữ liệu đo, kiểm hồi quy theo ngân sách B-01. Thiếu mẫu hoặc thông số chưa xác minh giữ điều kiện chặn mặc định production.
- [ ] T028 **Owner tích hợp/cắt đổi B-01 · Theo hai mốc T028.CW và T028.ALL.** Nhận bằng chứng M3/M4 theo hai phần của B-01 T057 tại `services/cinema-core/src/config/env.ts`, `apps/customer-web/src/config/env.ts` và `docs/05-specs/010-booking-order/quickstart.md`. Đối chiếu T010 có đủ hồ sơ M01–M14 đúng SHA/manifest, một ledger, SQL được đóng gói, Compose dev/prod chờ job DDL và startup xác minh bằng runtime role. Nhận log triển khai image, rollback image và quyền hiệu lực từ cùng suite. Với DB cũ phải có bằng chứng tiếp nhận đúng nhóm. Giữ chặn khi nền chưa xác minh hoặc có drift. Đối chiếu đường ký ADR-0008, nguồn có version, phân ranh demo/Core, NFR-SEC-02 và NFR-PRIV-01, chuẩn Design và các hạn quyền. Diễn tập tắt ghi mới mà giữ đọc/đối soát và quyền đã ghi, dùng bản tương thích hoặc sửa tiến về trước. Chạy suite chung, `npm run test:contracts`, `npm run test:identity`, `npm run test:cinema-core`, `npm test`, typecheck/build và Web E2E ở môi trường đủ quyền. Hoàn thành từng mốc khi có hồ sơ đúng SHA và phạm vi. T028.CW bàn giao Core/Web độc lập, T028.ALL yêu cầu đầy đủ kênh. Giữ chặn cutover nếu thiếu điều kiện. Cấp quyền phát hành thuộc đợt riêng.

## Quyền sở hữu chung B-01/B-02

| Phần | Đầu việc và quyền ghi B-01 | Đóng góp/bằng chứng B-02 |
| --- | --- | --- |
| Booking contract và đọc HTTP | T004/T008/T020/T027, schema/route do B-01/Core sở hữu. T028/T029/T044 do owner Web giữ. | T005/T011/T016/T018 bổ sung vectors, ngữ nghĩa hold và lookup. Dùng chung schema và HTTP. |
| R07 và vòng đời quyền | T006/T012/T016 thuộc Identity/Core. T013/T014/T051/T052 thuộc các owner fixture/kiểm Core. | T006/T007/T011/T012/T014/T017/T026 đưa ma trận hai action, kiểm lại dưới khóa, đo replica. Cùng owner phụ trách vector A-05 và runtime. |
| Migration, schema và dữ liệu | B-01/Core T005 viết ca chung, T010 sở hữu runner/ledger và ghép startup/Compose/image với D-01, T011 giữ quyền ghi DDL. D-01 xác nhận 0001–0003 và đường deploy. Identity/A-05 xác nhận 0004 và dữ liệu thu hồi. T003/T019 tiếp nhận dữ liệu nguồn. | T001 bàn giao D06. `EXT.MIGRATION_BASELINE` ghi nhận xác nhận thiết kế cho B-01 T010. T004/T010 bàn giao một gói M1/M2 và T028 nhận qua T057. T002/T015 phối hợp khóa/version nguồn. |
| Outcome và audit | T007/T017/T018 giữ hợp đồng và lưu kết quả. T020/T027 giữ đường đọc. | T008/T013/T018/T020 bổ sung vòng đời create/replay/terminal/cleanup và dữ liệu chứng minh. |
| CREATE, Redis và cấp phát | T026 là một đầu việc ghi `order-service.ts`, `seat-allocation.ts` và `hold-expiry.ts`. T021 giữ suite giao dịch. | T009/T017/T019/T020 chuyển ca và D03 tới cùng owner. T017 là tiêu chí hoàn thành của B-01 T026, với đúng một lần tích hợp code. T027 chỉ chốt thông số bằng chứng để owner đó nhận lại. |
| Tải, restart, đa kênh và cắt đổi | T049/T050 cùng owner workload/recovery. T046–T048, T053–T057 giữ tích hợp kênh và cutover. | T022/T023/T024/T025/T027/T028 bổ sung case và thu một gói bằng chứng, không tạo suite khác. |
| Biên mua/giải phóng | B-01 T015/T045 giữ harness và nghiệm thu biên. B-08, B-05/B-06 và các owner nguồn có thẩm quyền riêng. | T002/T017/T021 yêu cầu hợp đồng đầu vào, trạng thái và thứ tự đúng. Hành vi gateway, callback, phát hành, vận hành nguồn thật nằm ngoài B-02. |

## Đồ thị thực thi chung B-01/B-02

Giữ 28 ID B-02. Thứ tự chạy theo cạnh phụ thuộc. T014 đi trước T013 và T016 đi trước T015. Mốc hậu tố của T025/T028 là phần bàn giao theo phạm vi của task cha, dùng chung owner. `B01.Tnnn` là đầu ra do owner B-01 chốt. Mọi điều kiện trực tiếp trong [đồ thị B-01 đã merge](https://github.com/NhiBuaa/movie-booking-agent/blob/ab3dfb0a3af12ea736d3233a07d92a76f73b45b6/docs/05-specs/010-booking-order/tasks.md#L104-L148) vẫn áp dụng. Hàng dưới là các cạnh nối giữa hai feature. Đọc mỗi hàng từ điều kiện bên phải tới mốc bên trái.

### Nghĩa hoàn thành và bàn giao

| Loại mốc | Cách ghi nhận |
| --- | --- |
| Vector và kỳ vọng ca kiểm | T004/T005/T006/T008/T009/T012 giao dữ liệu, đầu vào, kỳ vọng và bằng chứng trên contract/harness cho owner suite. T009 độc lập với phần viết suite B-01 T021, chạy được dù handler chưa tồn tại. |
| Fixture và biên | T003/T007 giao fixture và điểm đồng bộ. T016 nhận test-first B-01 T020/T022. Owner chốt phần fixture/kiểm đã được giao. Ghi đỏ đúng lý do khi chưa có hành vi. |
| Tích hợp code | T010/T011/T014/T013/T015/T017 là điểm nhận output B-01 từ owner đã ghi. B-01 T016 hoàn tất trước T017/T018/T019, B-01 T021 sau đủ nền này và trước đường CREATE. T017 B-02 nhận phần code CREATE T026 B-01, kiểm giao dịch với fixture ở seam. |
| Kiểm trên handler | T018 chỉ vé. T019/T020 kiểm CREATE-only, T022 kiểm restart Core/Web. Voucher hoặc mua mô phỏng chỉ chứng minh seam. T021 đợi T045 sau T043 và T034 để kiểm REVISE/voucher/B-08 trên handler tích hợp. T026/T027 nhận kết quả topology và tải từ owner B-01. |
| Hoàn thành task B-01 | Owner B-01 nghiệm thu theo điều kiện của task gốc và các đầu vào bổ sung. Bàn giao đóng góp B-02 chỉ thỏa cạnh được ghi, không đánh dấu toàn task B-01 xong. B-01 T050 nhận các kết quả T019/T020/T022 và vẫn phải chạy trên đủ fixture/T044/T049. |
| Phụ thuộc ngoài | T002 ghi owner nguồn và điều kiện tích hợp. EXT là đầu vào cần bằng chứng thực, không phải hành động mà B-02 có thể tự đóng. Cùng owner ghi thay đổi vào PR thực thi và chuyển sai khác thiết kế B-01 cho owner đó. |

### Phụ thuộc trực tiếp của B-02

| Mốc | Phụ thuộc trực tiếp |
| --- | --- |
| T001 | `B01.T001` |
| T002 | `T001` |
| T003 | `T001` |
| T004 | `T002`, `T003`, `B01.T002`, `B01.T003` |
| T005 | `T002`, `T003`, `B01.T002`, `B01.T003` |
| T006 | `T002`, `T003`, `B01.T002`, `B01.T003` |
| T007 | `T002`, `T003`, `B01.T002`, `B01.T003` |
| T008 | `T002`, `T003`, `B01.T002`, `B01.T003` |
| T009 | `T002`, `T003`, `B01.T008` |
| T010 | `T002`, `T004`, `B01.T010`, `B01.T011` |
| T011 | `T005`, `T006`, `B01.T008`, `B01.T009`, `B01.T012` |
| T012 | `T007`, `T011`, `B01.T013` |
| T013 | `T008`, `T014`, `B01.T017`, `B01.T018` |
| T014 | `T009`, `T010`, `T011`, `T012`, `B01.T014`, `B01.T015`, `B01.T016` |
| T015 | `T013`, `T016`, `B01.T019`, `B01.T023`, `B01.T024`, `B01.T025` |
| T016 | `T013`, `B01.T020`, `B01.T022` |
| T017 | `T015`, `T016`, `B01.T026` |
| T018 | `T017`, `B01.T029` |
| T019 | `T018` |
| T020 | `T019` |
| T021 | `T017`, `B01.T045` |
| T022 | `T018` |
| T023 | `T017`, `B01.T047`, `EXT.BUAA` |
| T024 | `T017`, `B01.T046`, `EXT.MOBILE` |
| T025 | `T025.WM`, `T025.WB`, `T025.MB`, `T025.WA`, `T025.MA` |
| T025.MA | `T024`, `B01.T056.MOBILE` |
| T025.MB | `T021`, `T023`, `T024`, `B01.T055` |
| T025.WA | `B01.T056.WEB` |
| T025.WB | `T021`, `T023`, `B01.T054` |
| T025.WM | `T021`, `T024`, `B01.T053` |
| T026 | `T012`, `T018`, `B01.T051`, `B01.T052` |
| T027 | `T019`, `T020`, `T022`, `B01.T049`, `B01.T050` |
| T028 | `T028.ALL` |
| T028.ALL | `T023`, `T024`, `T025`, `T028.CW`, `B01.T057.ALL` |
| T028.CW | `T002`, `T010`, `T018`, `T021`, `T026`, `T027`, `T025.WA`, `B01.T057.CW` |

### Cạnh bổ sung vào đầu ra của B-01

Các cạnh này ghi điều kiện để owner B-01 nhận đầu vào B-02. Chúng cộng với điều kiện của B-01 đã merge.

| Mốc B-01 | Đầu vào B-02 bổ sung |
| --- | --- |
| B01.T002 | `T003` |
| B01.T003 | `T002` |
| B01.T004 | `T005` |
| B01.T005 | `T004` |
| B01.T006 | `T006` |
| B01.T007 | `T008` |
| B01.T013 | `T007` |
| B01.T014 | `T012` |
| B01.T016 | `T009` |
| B01.T021 | `T009` |
| B01.T026 | `T015`, `T016` |
| B01.T050 | `T019`, `T020`, `T022` |

### Mốc ngoài và tách phần của B-01

Bảng khai triển T056/T057 theo [checkpoint B-01](https://github.com/NhiBuaa/movie-booking-agent/blob/ab3dfb0a3af12ea736d3233a07d92a76f73b45b6/docs/05-specs/010-booking-order/tasks.md#L150-L159). EXT.EXEC là checkout/quyền thực thi. EXT.MIGRATION_BASELINE là xác nhận phương án A, phân quyền startup/job và quy tắc tiếp nhận 0001–0004 ở mức thiết kế, được ghi tại [D06](research.md#d06--hợp-nhất-migration-core). B-01 T010 dùng mốc này cùng các điều kiện của B-01 đã merge. T001 đối chiếu lại nguồn khi tích hợp. T010/T028 vẫn cần hồ sơ V-12 và bằng chứng trên từng DB áp dụng. EXT.MOBILE là nền native, A-02 và Gateway R11. EXT.BUAA là executor và cơ chế xác nhận có quyền. EXT.PURCHASE_TRUST là nguồn tin cậy B-05/B-06 cho hiển thị mua/vé. EXT.CW_INPUTS và EXT.FULL_INPUTS là chứng cứ dữ liệu, quyền, rollout/rollback và điều kiện từng phạm vi. Chốt mức sẵn sàng giữ quyền phát hành ở quy trình riêng.

| Mốc B-01 | Phụ thuộc trực tiếp theo phạm vi |
| --- | --- |
| B01.T001 | `EXT.EXEC` |
| B01.T010 | `EXT.MIGRATION_BASELINE` |
| B01.T046 | `B01.T027`, `B01.T043`, `EXT.MOBILE` |
| B01.T047 | `B01.T028`, `B01.T043`, `EXT.BUAA` |
| B01.T048 | `B01.T047`, `EXT.PURCHASE_TRUST` |
| B01.T056.WEB | `B01.T044` |
| B01.T056.MOBILE | `B01.T044`, `B01.T046` |
| B01.T057.CW | `B01.T044`, `B01.T045`, `B01.T050`, `B01.T052`, `B01.T056.WEB`, `T002`, `T010`, `T018`, `T021`, `T026`, `T027`, `T025.WA`, `EXT.CW_INPUTS` |
| B01.T057.ALL | `B01.T057.CW`, `B01.T046`, `B01.T047`, `B01.T053`, `B01.T054`, `B01.T055`, `B01.T056.WEB`, `B01.T056.MOBILE`, `T023`, `T024`, `T025`, `T028.CW`, `EXT.FULL_INPUTS` |

**Đường chặn Core/Web MVP** `EXT.MIGRATION_BASELINE` → B-01 T010/T011. B-01 T014/T015 và T011/T012 → B-01 T016 → B-01 T017/T018/T019 → B-01 T020/T021/T022 → B-01 T023/T024/T025 → B-01 T026/T027/T028/T029 → T018. T009 bàn giao đầu vào trước B-01 T016/T021. T015/T016 B-02 chốt các đầu vào trước B-01 T026.

**Đường chặn nghiệm thu Core/Web** T018 và B-01 T034/T043/T044 → B-01 T045, T051/T052 và T049/T050 theo thứ tự riêng → T021/T026/T027 và T025.WA → B-01 T057.CW → T028.CW. B-01 T050 nhận thêm kiểm đúng đắn/phục hồi từ T019/T020/T022. Toàn tính năng chỉ hội tụ tại T028.ALL sau chứng cứ cặp kênh và nền tảng. Đây là thứ tự chặn theo điều kiện. Chưa có ước lượng thời gian để tính đường dài nhất.

### Checkpoint theo kênh

| Mốc | Điều kiện và bằng chứng được bàn giao |
| --- | --- |
| T018 · Core/Web MVP | B-01 T029, qua Core HTTP/BFF đã tích hợp. Bàn giao đúng một đơn chờ chỉ vé và hold và giờ Core. Chạy độc lập với combo/voucher và các kênh khác. |
| T028.CW · Core/Web technical acceptance | T018, T021, T026, T027 và T025.WA, nguồn/Identity và M1–M4 đúng phạm vi. B-01 T044/T045/T050/T052 với phần Web T056. T057.CW chốt Core/Web khi đủ bằng chứng, không chờ Mobile/Buaa. Phạm vi mua thật vẫn thuộc B-05/B-06. |
| T025.WM · Web/Mobile | B-01 T053 sau T045/T044/T046. Bàn giao ca hai chiều riêng khi Web và Mobile đủ, dù Buaa còn chờ. |
| T025.WB · Web/Buaa | B-01 T054 sau T045/T044/T047. Bàn giao ca hai chiều riêng, không chờ Mobile. |
| T025.MB · Mobile/Buaa | B-01 T055 sau T045/T046/T047. Dùng Core/BFF thuộc các đầu việc này, không đợi T044/T028.CW hoặc nghiệm thu Web trực tiếp. |
| T025.WA · Web accessibility/performance | Phần Web B-01 T056 sau T044, ghi Web fixture/bản chạy thật, bàn phím/ngoài màu và số đo Web theo chuẩn B-01. |
| T025.MA · Mobile accessibility/performance | Phần Mobile B-01 T056 theo T044/T046, không đợi kết quả phần Web T056. Ghi VoiceOver/TalkBack, phép đo per-device và giới hạn emulator. |
| T028.ALL · Full feature acceptance | Sau T028.CW, nền Mobile/Buaa và cả năm mốc T025. T057.ALL chốt toàn phạm vi có chứng cứ. Hiển thị mua/vé trong Buaa chỉ chốt khi B-01 T048 có nguồn tin cậy và đạt kiểm. |

Mỗi cặp giữ một kết quả riêng gắn đúng SHA, có ca đổi chiều/cùng chủ/sai chủ và thiếu mã ở kênh đích. Bằng chứng seam và kênh thật ghi riêng. Ghi quyền và chốt chặn tại từng mốc. Không lấy việc một cặp chạy được làm bằng chứng toàn feature.

### Các nhóm song song

| Nhóm | Điều kiện tách file và tài nguyên |
| --- | --- |
| T002/T003 | Sau T001. Đối chiếu nguồn/hợp đồng chỉ đọc, fixture ghi tệp riêng. Coordinator tổng hợp bằng chứng. |
| T004–T008 | Sau T002/T003 và bàn giao fixture/nguồn B-01. Các gói vector riêng và fixture topology tách file/fixture. Nếu cần sửa file suite đã có, owner gom vào đầu việc B-01 tương ứng theo bảng cạnh. T009 đợi contract B-01 T008. |
| T021–T024 | Mỗi mốc có đầu vào riêng trong đồ thị. Biên mua, restart, Buaa và Mobile tách file, DB/process và bộ bằng chứng. |
| T025.WM/WB/MB/WA/MA | Chạy và bàn giao từng phần khi đủ đầu vào, không chờ nhóm. Các test file và fixture tách theo kênh. |
| T026/T027 | Fixture thu hồi và tải tách DB/Redis, process, file và kết quả. Nếu chung hạ tầng thử, chạy tuần tự. |

## Truy vết yêu cầu, task và kiểm chứng

| Quickstart | FR | AC | SC | Task và loại bằng chứng |
| --- | --- | --- | --- | --- |
| V-01 | FR-01, FR-03–04, FR-06, FR-10 | AC-01–03 | SC-01–02 | T005/T009/T016 test-first, giao vectors T009 vào B-01 T021. T017/T018 giao dịch và HTTP/Web thật. |
| V-02 | FR-02, FR-08–09 | AC-04, AC-11–12, AC-16 | SC-02, SC-06 | T006/T011 vectors và guard. T016/T018 đọc đúng quyền. T026 handler thật. |
| V-03 | FR-03, FR-05–10 | AC-05, AC-13 | SC-02–03 | T009 viết biên. T014/T017 kiểm giờ DB sau chờ. T016/T018 kiểm Web/Core. |
| V-04 | FR-03, FR-06–07, FR-10 | AC-06, AC-15, AC-21 | SC-02 | T002 nguồn và khóa. T009/T015/T017 tích hợp. T021 kiểm seam downstream. |
| V-05 | FR-04–06, FR-08 | AC-07–09, AC-10–11 | SC-01, SC-03 | T009 test-first R08. T017 ghi chung. T019 DB/Redis thật. T027 chốt tuning. |
| V-06 | FR-02, FR-04–06, FR-08–09 | AC-10–12, AC-19 | SC-01, SC-03 | T008/T009 test-first, T013 outcome, T018/T020 lookup/replay, T025.WM/WB/MB đa kênh. |
| V-07 | FR-04, FR-06, FR-08–09 | AC-14 | SC-01, SC-03–04 | T022 giữ ba mốc restart và bắt buộc thêm H1 hết hạn trong outage, gửi B-01 T050; T027 nhận bằng chứng theo phạm vi. |
| V-08 | FR-05–06, FR-10 | AC-13, AC-15, AC-20 | SC-02–03 | T009 vector V-08A/B, T017 cleanup, T020 kiểm ở seam, T021/B-01 T045 chốt cả hai trên CREATE/B-08 đã ghép và B-06 harness. |
| V-09 | FR-02, FR-04, FR-08–09 | AC-16–17 | SC-06 | T006/T007/T012 test-first. T011/T014/T017 thực thi. T026 hội tụ SES-03/05/06. |
| V-10 | FR-03–06, FR-08 | — | SC-01, SC-03, SC-05 | T019/T020 đối chứng đúng đắn. T027 workload COR-01, bằng chứng tuning. |
| V-11 | FR-01–02, FR-08–09 | AC-02, AC-10, AC-12, AC-18 | SC-02, SC-06 | T023 CHK023/REL-01, T024 và T025.WA/MA kiểm kênh và khả năng tiếp cận. |
| V-12 | FR-02, FR-04, FR-08 | — | SC-01, SC-06 | T001/D06 bàn giao owner, T004/B-01 T005 viết trước M01–M14, T010/B-01 T010/T011 chạy migration và đúng image/entry point, T008/T013 audit, T028/B-01 T057 kiểm chứng/rollback. |

[V-01 đến V-12 và NFR áp dụng](quickstart.md). NFR-COR-01 có T019/T020/T027, NFR-DUR-01 có T022, NFR-SEC-01 có T006/T012/T014/T017/T026, CHK023 có T023/T025. NFR-SEC-02/PRIV-01 qua T008/T013/T028.

## Constitution và chốt theo pha

| Nguyên tắc | Bằng chứng cần có |
| --- | --- |
| I | T014/T017/T019/T020 khóa, giờ, quyền và outcome do Core quyết định ngay cả fallback. |
| II | T023/T025 giữ Agent chỉ đọc/đề xuất, đúng xác nhận trước khi app/BFF ghi. T048 B-01 sở hữu xác minh chữ ký/mật mã trước hiển thị mua/vé. |
| III | T011 một schema, T010 Core sở hữu DB và migration, T023 kiểm vector qua biên TS/Python. |
| IV | T018/T024/T025 giữ bản sắc, trợ năng và tương tác phù hợp từng nền. |
| V | T004/T006/T009/T012 có test-first, T019–T028 tách tính đúng đắn, restart, tải, topology và chứng cứ runtime/kênh. |

MVP nội bộ là US1 Core/Web giữ và lập đơn chờ bằng suite chung, ở fixture cô lập nếu nguồn thật chưa sẵn sàng. Tiếp theo US2 chứng minh cạnh tranh và US3 chứng minh phục hồi, biên downstream và đa kênh. T028.CW và T028.ALL chốt phạm vi tương ứng bằng dữ liệu có thẩm quyền, Identity hợp ADR, kết quả tuning Redis, các dependency kênh và diễn tập rollback. Kết quả fixture, mock hoặc harness chỉ làm bằng chứng cho đúng biên đã kiểm.
