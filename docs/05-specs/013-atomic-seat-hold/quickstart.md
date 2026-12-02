# Phase 1 — Quickstart kiểm chứng B-02

Hướng dẫn cho đợt thực thi đã được cấp quyền. Tái dùng [Quickstart B-01 đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/quickstart.md) và một bộ kiểm tích hợp. Chạy bộ kiểm trên handler CREATE thật khi code có, với commit, môi trường và phạm vi được ghi. Ca mô phỏng chỉ xác nhận đường tích hợp đúng biên.

## Chuẩn bị và điểm vào kiểm thử

1. Đối chiếu HEAD thực thi với Spec/Plan được duyệt, baseline B-01, và nguồn M-03/M-04. Ghi Node/DB, phiên bản migration, cấu hình và số replica, trạng thái Redis, CDC, Identity, dữ liệu và phiên bản fixture. Dùng Docker/Testcontainers và PostgreSQL 16 riêng, credential thử, phiên và ghế ngẫu nhiên theo bộ kiểm. Không dùng DB/volume daily. Nếu cần chạy stack thủ công, dùng [quy trình một stack](../../07-guides/local-auth-and-docker.md).
2. Giữ ít nhất hai rạp, khác sơ đồ và chủ thể, phòng trên 64 ghế, cặp Sweetbox, ghế bảo trì, quyền vé hiện hành và 20 tài khoản đủ quyền cho bài tranh chấp. Trong DB thật, mở kết nối/giao dịch độc lập có điểm đồng bộ để kiểm hai thứ tự, kể cả ghế chưa có dòng quyền. Thử presence/absence của Redis. Dùng giờ DB thật ở ca chờ khóa đi qua mốc. Ca đúng biên dùng fixture điều khiển thời điểm quyết định chỉ trong test, đối chiếu thêm ca DB thật vượt mốc.
3. Sau khi owner tích hợp hiện thực hóa các ca dưới đây, dùng lệnh có sẵn từ gốc repo. Lệnh Web E2E dùng `PLAYWRIGHT_BASE_URL` trỏ tới stack test đã sẵn sàng. Nền Testcontainers ở [schema integration](../../../services/cinema-core/tests/schema.integration.test.ts). [Harness A-05](../../../services/cinema-core/tests/integration/booking-vs-revocation-races.test.ts) là điểm tái dùng, chưa là bằng chứng handler B-01.

```powershell
npm run test:contracts
npm run test:identity
npm run test:cinema-core
npm test
npm run typecheck
npm run build
npm run test:e2e --workspace=apps/customer-web
```

4. Sau khi đầu mối tải B-01 thêm script, chạy `k6 run scripts/perf/booking-correctness.k6.js` trên fixture cô lập. Vị trí theo [T049/T050 B-01](https://github.com/NhiBuaa/movie-booking-agent/blob/13ba701d19ee852c373fd23030a9892f55b3094a/docs/05-specs/010-booking-order/tasks.md). Định danh riêng một vòng cho quyền phiên và restart theo topology tiêu thụ revocation thực tế. Bằng chứng kênh iOS/Android, Web và Buaa ghi riêng theo phụ thuộc thực của từng kênh.

## Ma trận yêu cầu, thiết kế và kiểm chứng

| Ca | FR / AC / SC của B-02 | Thiết kế và kết quả cần chứng minh |
| --- | --- | --- |
| V-01 · Xác nhận và tập ghế | FR-01, FR-03, FR-04, FR-06, FR-10 · AC-01–03 · SC-01–02 | [Biên CREATE](contracts/booking-seat-hold.md#biên-gọi-và-trả-kết-quả). Quote/chọn chưa giữ. Kiểm xác nhận sai phiên bản, danh sách rỗng/quá sáu/lặp/sai sơ đồ, bảo trì, Sweetbox đủ/thiếu cặp. Ca hợp lệ ghi đúng một bundle. Gây lỗi ở đơn hoặc lượt voucher lồng trong CREATE và thấy 0 quyền/hold/đơn mới. |
| V-02 · Phiên và A-02 | FR-02, FR-08, FR-09 · AC-04, AC-11–12, AC-16 · SC-02, SC-06 | [Biên quyền](contracts/booking-seat-hold.md#quyền-và-ranh-giới-kênh). A-02 quay lại xác nhận theo điều kiện hiện hành. Kiểm hai live decisions và ưu tiên lỗi theo ma trận bên dưới, gồm lookup/replay chỉ đọc và resume có ghi. So loại lỗi, 0 ghi nghiệp vụ và 0 lộ dữ liệu khi bị chặn. |
| V-03 · Thời gian | FR-03, FR-05–10 · AC-05, AC-13 · SC-02–03 | [Điểm quyết định DB](data-model.md#thứ-tự-ghi-và-điều-kiện-sau-chờ). So ngay trước/tại/sau T−5, hạn hold và T ở biên B-05. Ca bắt đầu trước nhưng chờ khóa qua mốc phải kiểm lại. So `createdAt`, `expiresAt`, giờ Core, trạng thái cấp phát và outcome khi worker chưa dọn. |
| V-04 · Suất và bàn giao | FR-03, FR-06–07, FR-10 · AC-06, AC-15, AC-21 · SC-02 | [Neo suất và vòng đời](data-model.md). Hai thứ tự CREATE và writer phim/giờ/phòng/sơ đồ, phiên bản cũ và suất đã có vé. Chờ hủy chặn theo BR-12; bác hủy trước/sau T−5, còn lý do dừng khác, hold còn/hết hạn. Q47 xử lý giao dịch đã bắt đầu hợp lệ; giữ đối soát khi hold hết hạn. Harness B-05/B-06 kiểm biên, không gọi cổng/phát vé thật. |
| V-05 · Cạnh tranh quyền ghế | FR-04–06, FR-08 · AC-07–09, AC-10–11 · SC-01, SC-03 | [Ràng buộc](data-model.md#thực-thể-và-ràng-buộc). Một ghế trống, 20 tài khoản × 10 vòng. Hai tập [X,Y]/[Y,Z], 10 vòng. Hai lệnh khác ID cùng tài khoản qua hai suất, chủ đang có hold và hai tài khoản/tập rời đủ điều kiện B-01. Giữ các bất biến trong ma trận Redis bên dưới. Đối chiếu đủ quyền người thắng, 0 quyền kể cả ghế riêng của người thua, 0 hold/đơn mồ côi, outcome bền vững và hạn gốc. |
| V-06 · Replay và chuyển kênh | FR-02, FR-04–06, FR-08–09 · AC-10–12, AC-19 · SC-01, SC-03 | [Vòng đời thao tác](data-model.md#vòng-đời-thao-tác). 10 vòng gửi lại cùng lệnh, 10 vòng mất phản hồi sau commit; tách hai nhóm. Thử đang xử lý, hai worker/lease hoặc fence cũ, khác nội dung/chủ/loại lệnh, dọn terminal cạnh tranh claim, sau T−5/hết quote, và từ chối X rồi ghế trống. Ý định mới chỉ nhận với xác nhận/mã mới đủ điều kiện. Kiểm riêng Web↔Mobile, Web↔Buaa, Mobile↔Buaa, cùng chủ và khác chủ, kênh đích không có mã. |
| V-07 · Restart Core | FR-04, FR-06, FR-08–09 · AC-14 · SC-01, SC-03–04 | [NFR-DUR-01](../nfr/recovery-and-correctness.md). Ngắt tiến trình có kiểm soát trước commit, sau commit trước phản hồi, sau phản hồi. Giữ DB/phụ thuộc và dữ liệu nguyên vẹn. Đo từ ngắt đến bước giữ trực tiếp và tra cứu phục hồi ≤5 phút từng bài. Lưu mốc ghi bền/đã phản hồi, kiểm outcome/hold/đơn/ghế/hạn trước-sau. Không còn bản ghi dở hoặc thành công giả. |
| V-08 · Release, convert và dọn cũ | FR-05–06, FR-10 · AC-13, AC-15, AC-20 · SC-02–03 | [Hiệu lực và dọn](data-model.md#hiệu-lực-và-dọn). Tại hạn quyền cũ không dùng được. B-08 giải phóng và lặp, B-06 chuyển sang TICKET ở harness. Cho CREATE thay hold hết hạn và chạy dọn trễ. Chứng minh dọn cũ không gỡ TICKET/kỳ giữ sau hoặc xóa outcome/hồ sơ đang đối soát. |
| V-09 · Thu hồi trong lúc ghi | FR-02, FR-04, FR-08–09 · AC-16–17 · SC-06 | [Kiểm lại dưới khóa](data-model.md#thứ-tự-ghi-và-điều-kiện-sau-chờ). Đặt điểm dừng sau live checks và trong lúc chờ khóa dùng chung consumer/backfill. Chạy hai thứ tự thu hồi/ghi bền và hết hạn bằng chứng theo ma trận bên dưới. Giữ đối chứng thu hồi ngoài phạm vi, mất phản hồi, heartbeat stale/backfill/replica chậm. SES-03 lúc khỏe đo từ Identity ghi bền tới điểm Core chậm nhất ≤5 giây. SES-05/06 dùng handler thật, mốc thứ tự Core và bằng chứng rollback. |
| V-10 · Tải hỗn hợp | FR-03–06, FR-08 · SC-01, SC-03, SC-05 | Dùng bài NFR-COR-01 tích hợp B-01. Quy mô, mẫu và điểm đo ở mục dưới. Tách đọc và CREATE, giữ bất biến trong mẫu và phân loại đúng từ chối nghiệp vụ. |
| V-11 · CHK023 và trình bày | FR-01–02, FR-08–09 · AC-02, AC-10, AC-12, AC-18 · SC-02, SC-06 | [Biên Buaa](contracts/booking-seat-hold.md#quyền-và-ranh-giới-kênh). Kiểm xác nhận đúng/sai phiên bản, ghi trực tiếp bị chặn, timeout/checkpoint/kết quả sai chủ thể không báo thành công, chỉ kết quả đã commit đúng ngữ cảnh được hiển thị. Dùng dữ liệu giả có dấu nhận diện và xem quyền công cụ, traffic tiến trình Agent, model input, prompt, checkpoint và model logs để chứng minh credential/token/bí mật không đi qua biên cấm. Chiếu trạng thái đúng khi LLM lỗi còn Web/Mobile hoạt động theo NFR-REL-01. Kiểm hạn/lỗi/chờ bằng tên đọc được, bàn phím, VoiceOver/TalkBack theo NFR-ACC-01 và B-01. |
| V-12 · Migration và audit | FR-02, FR-04, FR-08 · SC-01, SC-06 | [M1–M4](data-model.md#migration-và-quay-lui). Kiểm DB trống/0004, thứ tự runner, lỗi DDL giữa chừng, chạy lặp và đọc lại sau tắt ghi. So dữ liệu thu hồi và kết quả hold/đơn. Thử lỗi nguồn audit cần ghi bền và lỗi collector, bảo toàn thứ tự từ chối quyền theo B-01. Kiểm dừng ghi không mất khả năng đọc/đối soát, không đọc từ fixture thay dữ liệu Core. |

## V-02 và V-09 — Ma trận quyền CREATE

| Đầu vào hoặc thứ tự | Kết quả phải quan sát |
| --- | --- |
| Cả hai allow, đúng action và cùng subject/SID/epoch | Phiên đủ quyền ở projection khỏe tạo đúng một kết quả khi đủ điều kiện. Trace xác nhận hai quyết định cùng deadline ngoài business transaction. |
| HOLD allow + ORDER deny, rồi HOLD deny + ORDER allow | Cả hai chiều đều chặn ghi và trả 403 theo từ chối entitlement hợp lệ. Đảo thứ tự phản hồi để kiểm precedence. |
| Thiếu một quyết định, sai action/subject/SID/epoch, sai cặp HTTP/code hoặc Identity unavailable | Với assertion hợp lệ và chưa biết thu hồi, trả 503. Thử từng lỗi khi quyết định kia allow, kèm sai owner để kiểm 503 trước 403. 0 ghi nghiệp vụ. |
| Assertion sai hoặc thu hồi đã biết, kèm lỗi thấp hơn | Assertion sai trả 401 INVALID_AUTH_CLAIM. Thu hồi đã biết khi assertion hợp lệ trả 401 SESSION_REVOKED. Kiểm precedence khi fixture đồng thời gây lỗi live/owner. |
| Projection suy giảm trong khi live endpoint truy cập được | 503, 0 đọc riêng hoặc ghi mới. Thử suy giảm trước live checks và sau live allow trong lúc chờ khóa. Kiểm 0 fallback qua token/cache/live reply. |
| Bằng chứng live hết hạn lúc chờ khóa hoặc assertion hết hạn | Nếu chỉ bằng chứng live hết thì thiếu căn cứ (503), assertion hết hạn theo 401 invalid. Không tạo hold, đơn, quyền ghế hay outcome thành công. Lần thử tiếp lấy quyền mới ngoài transaction, cùng operation ID. |
| Thu hồi hiệu lực Core trước ghi, rồi ghi bền trước thu hồi | Trường hợp đầu 401 và 0 ghi nghiệp vụ. Trường hợp sau bảo toàn kết quả và hạn gốc. Đối chứng thu hồi ngoài phạm vi, mất phản hồi và tra lại bằng phiên mới đúng quyền. So dữ liệu Core và audit theo hợp đồng. |
| Lookup/replay chỉ đọc, đối chứng sai chủ và resume có ghi | Phiên hiện hành đúng chủ nhận trạng thái/kết quả mà không gọi cặp CREATE live. Sai chủ hoặc thiếu quyền bị chặn. Resume có ghi phải gọi lại cả hai và giữ scope/fence. |

## V-05 — Ma trận điều phối Redis

Tích hợp vào suite B-01 trên Redis và PostgreSQL thật. Đặt điểm đồng bộ hoặc chèn lỗi truyền tải trên fixture để chứng minh key được nhận trước hay sau mất phản hồi. Lưu mode, attempt token đã lọc, kỳ ghi PostgreSQL, bản ghi quyền và outcome, kết quả release, giờ Core và hạn gốc.

| Ca | Kết quả phải quan sát |
| --- | --- |
| NX gặp chủ hợp lệ, gồm [X,Y] chỉ nhận X | 0 fallback do busy. Dọn X đúng token, giữ Y của chủ khác, đợi/trả trạng thái tạm thời. Không tạo từ chối terminal từ Redis. Đối chứng nhận lại hợp lệ sau tranh chấp. |
| Timeout sau Redis có thể đã cấp khóa | Kiểm outcome đã có, khóa đúng token, khóa chủ khác và Redis không xác minh được. Tra kết quả Core trước khi cho ghi tiếp. Đủ tập còn hạn mới chạy Redis. Chỉ fallback khi lỗi Redis làm phối hợp không khả dụng. Partial/unknown keys dọn theo token hoặc tự hết hạn. |
| Technical lease hết và worker cũ tiếp tục | Thử worker chưa vào transaction, đang ghi và đã mất PostgreSQL fence. Worker cũ mất fence không commit. Đối thủ có thể bắt đầu, PostgreSQL giữ đúng một quyền/ghế và giữ hạn hold gốc. |
| Release cũ tới sau attempt mới lấy key | Compare-and-delete bỏ qua token mới, kể cả khi key đổi giữa đọc và xóa. |
| Redis và fallback đồng thời, kể cả khi Redis phục hồi | Cùng authorization, DB/fence và constraints. Probe đạt cho phép chuyển dần lần mới. Fallback đang làm giữ đường cũ. Kiểm tập giao nhau/tập rời/cùng chủ, cả hold, đơn, outcome và TTL. Kiểm giới hạn queue/pool khi bão hòa. |
| PostgreSQL unavailable hoặc mất phản hồi COMMIT | Không xác nhận thành công từ khóa Redis hay suy thất bại từ timeout. Tra theo cùng operation ID khi Core có căn cứ, đối chiếu bundle và terminal/replay cùng hạn gốc. |

## Mốc đo và bằng chứng bàn giao

- **NFR-COR-01.** Ba đợt độc lập. Tăng 0→20 phiên trong 60 giây, 10 phút ổn định với 16 phiên duyệt và 4 phiên đặt, nghỉ 2 giây giữa thao tác người dùng. Timeout mỗi HTTP attempt 10 giây. Mỗi đợt cần ≥100 kết quả đúng thành công cho từng loại thao tác đo trong pha ổn định. Tính nearest-rank p95 đọc ≤1 giây, CREATE ≤2 giây và lỗi hệ thống <1% theo loại và toàn bài, kể cả request bắt đầu trong pha ổn định và xong sau pha. Tách timeout/lỗi hạ tầng/kết quả sai khỏi từ chối nghiệp vụ đúng. Preflight đủ tài khoản, suất/ghế và vòng đặt hợp lệ, gồm B-08 hoặc dữ liệu thử riêng theo thiết kế tải B-01. Không đếm probe/poll/retry để bù mẫu. Thiếu mẫu thì chưa kết luận p95.
- **Kết quả cùng lần ghi.** Lưu cho từng ca: mốc thứ tự có thẩm quyền, outcome và tham chiếu, hold và hạn, đơn/revision, quyền từng ghế, số ghi audit/outbox theo biên. Xác nhận kết quả chính, trạng thái hiện hành và tác dụng phụ, kể cả khi trả mã lỗi. Điều hướng, focus, trạng thái đến hạn và đường trực tiếp khi AI gián đoạn theo tiêu chí kênh B-01. Chỉ kết luận số đo latency/UI/native trên build và thiết bị đã đo.
- **An toàn bằng chứng.** Kiểm [NFR-SEC-01](../nfr/security.md), [NFR-SEC-02 và NFR-PRIV-01](../nfr/privacy-and-audit.md) theo biên B-01. Audit theo allowlist, hạn gốc tối đa 30 ngày và quyền đọc/xuất riêng. Dữ liệu chẩn đoán chi tiết tối đa 7 ngày. Đính kèm bằng chứng lọc dữ liệu. Lỗi collector khác lỗi ghi bền tại nguồn. V-11 dùng dữ liệu giả thay bí mật thật.
- **Giới hạn.** Bài B-02 đo tạo/tra giữ, kết quả giao dịch và ranh giới mua. Kiểm thực nhận thu/vé, bộ benchmark checkout trọn vẹn, callback thật, hồ sơ khôi phục mất DB NFR-DR-01 và hiệu năng UI theo NFR-PERF-01/02 do chủ sở hữu kiểm riêng. [NFR-COR/DUR](../nfr/recovery-and-correctness.md), [trợ năng](../nfr/accessibility.md), [hiệu năng](../nfr/performance.md), [NFR AI](../nfr/ai-agent.md). Tại Plan Gate các mục trên là phương án kiểm chứng.
