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
| V-07 · Restart Core | FR-04, FR-06, FR-08–09 · AC-14 · SC-01, SC-03–04 | [NFR-DUR-01](../nfr/recovery-and-correctness.md). Giữ ba mốc ngắt trước commit, sau commit trước phản hồi và sau phản hồi. Đo từ ngắt đến bước giữ trực tiếp và tra cứu phục hồi ≤5 phút từng bài. Giữ DB/phụ thuộc và dữ liệu. Lưu mốc ghi bền/phản hồi, so outcome, hold, đơn, ghế và hạn. Bắt buộc chạy [biến thể qua hạn khi Core dừng](#v-07--hold-hết-hạn-trong-lúc-core-dừng). |
| V-08 · Release, convert và dọn cũ | FR-05–06, FR-10 · AC-13, AC-15, AC-20 · SC-02–03 | [Hiệu lực và dọn](data-model.md#hiệu-lực-và-dọn). Tại hạn quyền cũ không dùng được. Giữ ca B-08 lặp, CREATE thay hold đã hết hạn và dọn trễ. Bắt buộc chạy riêng [release và convert trước hạn rồi giữ mới](#v-08--giữ-mới-sau-release-hoặc-convert). Dọn cũ bảo toàn TICKET, hold khác, outcome và hồ sơ đối soát. |
| V-09 · Thu hồi trong lúc ghi | FR-02, FR-04, FR-08–09 · AC-16–17 · SC-06 | [Kiểm lại dưới khóa](data-model.md#thứ-tự-ghi-và-điều-kiện-sau-chờ). Đặt điểm dừng sau live checks và trong lúc chờ khóa dùng chung consumer/backfill. Chạy hai thứ tự thu hồi/ghi bền và hết hạn bằng chứng theo ma trận bên dưới. Giữ đối chứng thu hồi ngoài phạm vi, mất phản hồi, heartbeat stale/backfill/replica chậm. SES-03 lúc khỏe đo từ Identity ghi bền tới điểm Core chậm nhất ≤5 giây. SES-05/06 dùng handler thật, mốc thứ tự Core và bằng chứng rollback. |
| V-10 · Tải hỗn hợp | FR-03–06, FR-08 · SC-01, SC-03, SC-05 | Dùng bài NFR-COR-01 tích hợp B-01. Quy mô, mẫu và điểm đo ở mục dưới. Tách đọc và CREATE, giữ bất biến trong mẫu và phân loại đúng từ chối nghiệp vụ. |
| V-11 · CHK023 và trình bày | FR-01–02, FR-08–09 · AC-02, AC-10, AC-12, AC-18 · SC-02, SC-06 | [Biên Buaa](contracts/booking-seat-hold.md#quyền-và-ranh-giới-kênh). Kiểm xác nhận đúng/sai phiên bản, ghi trực tiếp bị chặn, timeout/checkpoint/kết quả sai chủ thể không báo thành công, chỉ kết quả đã commit đúng ngữ cảnh được hiển thị. Dùng dữ liệu giả có dấu nhận diện và xem quyền công cụ, traffic tiến trình Agent, model input, prompt, checkpoint và model logs để chứng minh credential/token/bí mật không đi qua biên cấm. Chiếu trạng thái đúng khi LLM lỗi còn Web/Mobile hoạt động theo NFR-REL-01. Kiểm hạn/lỗi/chờ bằng tên đọc được, bàn phím, VoiceOver/TalkBack theo NFR-ACC-01 và B-01. |
| V-12 · Migration và audit | FR-02, FR-04, FR-08 · SC-01, SC-06 | [M1–M4](data-model.md#migration-và-quay-lui). Chạy [ma trận migration](#v-12--ma-trận-migration-core) qua entry point thống nhất ở SHA triển khai. So kết quả hold/đơn. Thử lỗi ghi bền audit tại nguồn và lỗi collector, giữ thứ tự từ chối quyền theo B-01. Khi tắt ghi mới vẫn đọc/đối soát được và dùng đúng dữ liệu Core. |

## V-07 — Hold hết hạn trong lúc Core dừng

Trong bộ recovery B-01 T050, chạy thêm một biến thể sau khi H1 và đơn chờ đã commit. Lưu `createdAt`, `expiresAt`, outcome, đơn và quyền từng ghế. Dùng H1 gần hạn tự nhiên 300 giây, dừng Core trước `expiresAt`, khởi động lại sau `expiresAt` và giữ PostgreSQL/phụ thuộc cùng dữ liệu. Chưa chạy cleanup H1 trước phép kiểm chính. Giữ đủ ba mốc restart chuẩn và đo bước giữ trực tiếp, lookup phục hồi trong ≤5 phút từ lúc ngắt.

Tra theo danh tính đủ quyền. Outcome lịch sử của H1 vẫn nguyên. Trạng thái hiện hành là hết hạn và quyền ghế H1 không còn hiệu lực kể cả khi trạng thái lưu chưa dọn. Gửi lại đúng lệnh gốc giữ nguyên outcome, hạn, 0 hold/đơn mới. Sau đó gửi xác nhận và mã mới đủ điều kiện để Core xét theo trạng thái hiện hành. Kiểm DB và phản hồi cho 0 quyền sai, 0 bản ghi mồ côi và 0 tác dụng lặp. Giữ bằng chứng thời gian DB, mốc dừng/khởi động, lookup và CREATE hợp lệ.

## V-08 — Giữ mới sau release hoặc convert

Chạy hai biến thể trên suite chung B-01 với tài khoản U, H1 đã commit và thời gian còn lại đủ để H2 tạo trước hạn gốc H1. Trong mỗi ca, trước chuyển trạng thái, thử CREATE khác của U với tập ghế khác và đủ các điều kiện độc lập. Core chỉ từ chối do giới hạn một hold hiệu lực, với 0 hold/đơn/quyền mới. Sau chuyển trạng thái, tra active hold dưới đúng quyền của U. U xác nhận lại tập ghế khác với mã thao tác mới. H2 phải thành công trước hạn gốc H1 khi các điều kiện khác đều đạt. Sau đó chạy delayed cleanup H1 và đối chiếu DB.

| Biến thể | Chuyển trạng thái trước hạn gốc H1 | Kết quả cần giữ sau H2 và cleanup |
| --- | --- | --- |
| V-08A · B-08 release | Gọi B-08 qua handler B-01 đã tích hợp. Kiểm H1 ra khỏi active hold ngay khi release ghi bền và lần lặp release không gỡ thêm quyền. | Một hold H2 hiệu lực cho U. Outcome và hạn gốc H1, outcome H2 và mọi quyền ghế hiện hành được bảo toàn. |
| V-08B · B-06 convert | Harness hợp đồng B-06 có thẩm quyền chuyển H1 thành TICKET. Kiểm H1 ra khỏi active hold ngay khi convert ghi bền. Dùng đối chứng đủ điều kiện để chứng minh ghế đã có TICKET không thể giữ lại, tách khỏi việc U đang có H2. | Một hold H2 hiệu lực cho U. Cleanup giữ nguyên TICKET, quyền H2 và các outcome, hạn gốc H1. |

B-01 T021 nhận vector và đối chứng ở tầng giao dịch. B-01 T045 chạy hai biến thể trên CREATE/B-08 đã ghép, dùng harness cho B-06 và giữ kết quả theo lớp. Cổng, callback và phát hành vé thật thuộc B-05/B-06.

## V-12 — Ma trận migration Core

Kiểm tại SHA tích hợp của B-01/Core trên PostgreSQL cô lập bằng `services/cinema-core/src/db/migrate.ts`, manifest version/checksum và artifact đóng gói thực. Lưu lịch sử/schema và số liệu discovery, revocation trước/sau. M02–M04 là các baseline cũ được hỗ trợ khi đủ bằng chứng. Mỗi ca thiếu bằng chứng hoặc đã áp dở dùng tiêu chí dừng của M05. Với nền thiếu một nhóm, xác nhận nhóm đó được tạo đúng từ migration có thẩm quyền. Kiểm 0 bản ghi migration trùng và 0 mất dữ liệu có trước.

| Ca | Nền hoặc thao tác | Kỳ vọng |
| --- | --- | --- |
| M01 | DB trống | Một lịch sử duy nhất theo 0001 → 0002 → 0003 → 0004 → Booking. |
| M02 | DB D-01 có 0001–0003 và `schema_migrations(id, applied_at)` | Đối chiếu nguồn và schema/dữ liệu, giữ ID/timestamp gốc và dữ liệu discovery. Nâng ledger tại chỗ, gắn version/checksum theo manifest đã xác minh rồi chỉ áp 0004 và các bước còn thiếu. |
| M03 | DB chỉ có 0004 từ runner cũ, chưa có ledger tương ứng | Chứng minh nguồn đã áp dụng, schema/cột/ràng buộc/chỉ mục và dữ liệu revocation/sequence/sync đúng A-05. Ghi nhận 0004 đúng một lần dưới khóa. Cả hai nhánh có và thiếu applied time gốc đều ghi `adopted_at`/`legacy_source`. Chỉ ghi `applied_at` khi có bằng chứng. Đối chiếu sequence, epoch/SID, watermark, prune và trusted reseed theo chứng cứ A-05. Chỉ áp các bước thiếu theo thứ tự. |
| M04 | DB có cả 0001–0003 và 0004 cũ | Xác minh độc lập từng nhóm theo M02/M03. Giữ lịch sử D-01, tiếp nhận 0004 một lần và chỉ áp phần thiếu. Nếu một trong hai nhóm chưa xác minh đủ thì dừng theo M05. |
| M05 | Thiếu bằng chứng, ledger/schema/checksum lệch, ID trùng, provenance/timestamp sai, `core_schema_migrations`, 0004 áp dở hoặc Booking DDL ngoài manifest | Dừng trước DDL Booking và khi chưa mở traffic. Ghi nguyên nhân truy vết được, giữ nguyên dữ liệu và lịch sử đã commit. |
| M06 | Hai tiến trình migration cạnh tranh trên cùng DB | Một khóa chung và một connection giữ khóa. Bên đến sau đọc lại ledger dưới khóa, 0 DDL hoặc bản ghi lặp. |
| M07 | Ngắt trước commit trong migration | DDL/DML có thể rollback và bản ghi ledger cùng hoàn nguyên cho bước lỗi, giữ nguyên bước đã commit. |
| M08 | Chạy lại sau rollback hoặc mất phản hồi commit | Xác minh ledger/schema dưới khóa, chạy đúng phần còn thiếu. Nếu chưa xác định được trạng thái, dừng để phục hồi theo quy trình có quyền. |
| M09 | Chạy lại sau thành công | No-op. Lịch sử, checksum và dữ liệu giữ nguyên. |
| M10 | Build image production | Kiểm đủ bytes/hash 0001–0004 và Booking ở một thư mục `dist/db/migrations/`, cùng manifest của `dist/db/migrate.js`. Kiểm bytes 0004 giữ cùng ID/checksum lịch sử. Kiểm image ghim để diễn tập rollback trên DB cô lập. |
| M11 | Compose migration dev, prod và Core startup | Job dev gọi `src/db/migrate.ts`, prod gọi `dist/db/migrate.js` với quyền DDL. Compose đợi job thành công. Startup xác minh schema và quyền qua runtime role trước HTTP, chặn khi thiếu SQL, schema/ledger/fingerprint lệch hoặc quyền không hợp lệ. Bao phủ trực tiếp/gián tiếp, `PUBLIC`, ACL cột, ownership, DDL, quyền trigger và thiếu DML cần thiết. Kiểm lại sau one-shot và dừng caller cũ trước cắt đổi. |
| M12 | So dữ liệu trước/sau trên từng trạng thái có dữ liệu | Giữ discovery và trạng thái/sequence/phiên bị thu hồi của Identity tại Core. Xác minh kết quả đọc liên quan sau nâng cấp. |
| M13 | Kiểm lịch sử và bất biến sau M01–M12 | Mỗi version ghi đúng một lần. Kiểm `applied_at` gốc 0001–0003, provenance của 0004 tiếp nhận, timestamp thật của bước mới, checksum, quyền hiệu lực và 0 mất dữ liệu. Giữ phân quyền DB từng service. |
| M14 | Tách dữ liệu thử | Seed D-01 chỉ dùng trong DB thử có quyền riêng và tắt ở production. Fixture Web/D-01 không đi vào dữ liệu Booking thật. |

## V-02 và V-09 — Ma trận quyền CREATE

| Đầu vào hoặc thứ tự | Kết quả phải quan sát |
| --- | --- |
| Cả hai allow, đúng action và cùng subject/SID/epoch | Phiên đủ quyền ở projection khỏe tạo đúng một kết quả khi đủ điều kiện. Trace xác nhận hai cuộc gọi có chung deadline ngoài business transaction và Core giữ hạn hiệu lực riêng từng quyết định theo [D04](research.md#d04--hiệu-lực-của-live-authorization). |
| HOLD allow + ORDER deny, rồi HOLD deny + ORDER allow | Cả hai chiều đều chặn ghi và trả 403 theo từ chối entitlement hợp lệ. Đảo thứ tự phản hồi để kiểm precedence. |
| Thiếu một quyết định, sai action/subject/SID/epoch, sai cặp HTTP/code hoặc Identity unavailable | Với assertion hợp lệ và chưa biết thu hồi, trả 503. Thử từng lỗi khi quyết định kia allow, kèm sai owner để kiểm 503 trước 403. 0 ghi nghiệp vụ. |
| Assertion sai hoặc thu hồi đã biết, kèm lỗi thấp hơn | Assertion sai trả 401 INVALID_AUTH_CLAIM. Thu hồi đã biết khi assertion hợp lệ trả 401 SESSION_REVOKED. Kiểm precedence khi fixture đồng thời gây lỗi live/owner. |
| Projection suy giảm trong khi live endpoint truy cập được | 503, 0 đọc riêng hoặc ghi mới. Thử suy giảm trước live checks và sau live allow trong lúc chờ khóa. Kiểm 0 fallback qua token/cache/live reply. |
| `validForMs` bị thiếu hoặc sai, một quyết định hết hạn khi phản hồi tới muộn, sau chờ khóa hoặc ngay trước COMMIT | Dùng hai hạn khác nhau và thử để từng action hết hạn trước. Hạn tính từ lúc gửi, kể cả độ trễ mạng. Thiếu hoặc hết hiệu lực là 503 theo precedence. Hoàn nguyên mọi ghi thử. Lần thử tiếp lấy lại cả hai quyết định ngoài transaction, cùng operation ID. |
| Assertion hết hạn | Trả 401 invalid theo precedence và hoàn nguyên mọi ghi thử. |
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
