# Quickstart kiểm chứng D-01

**Trạng thái** — Hướng dẫn chuẩn bị nghiệm thu theo [Plan](plan.md), [hợp đồng](contracts/discovery.md) và [đặc tả v0.3.4](spec.md). Bảng bên dưới ghi kết quả mong đợi. Chỉ điền kết quả thực tế và dấu vết bằng chứng khi chạy được đúng phiên bản.

## Môi trường và lệnh

- Chọn commit/build, bảng phiên bản, nền tảng, dữ liệu, quyền và mã đợt thử. Dùng project Compose, cổng, DB, volume, Redis namespace, topic, collection và tài khoản thử tách riêng. Không dùng dữ liệu hằng ngày. Kiểm owner/schema bằng dữ liệu thật của môi trường thử, được ghi qua từng service. Fault injection và provider giả chỉ dành cho ca hợp đồng/lỗi.
- Dùng Node trong khoảng mà repo hỗ trợ (`>=24.19.0 <25` ở Web, contracts và Identity) và cài dependency theo lockfile khi được phép. Kiểm tĩnh cấu hình trước khi khởi động. Playwright Web cần base URL tới stack đã chạy, không tự start Web. Cấu hình bằng `PLAYWRIGHT_BASE_URL` khi đổi cổng.
- Chuẩn bị hai phim tên tương tự, alias và mâu thuẫn Unicode, phim ẩn hoặc đã gỡ còn nằm trong index, phim không có lịch/đánh giá, hai rạp, nhiều suất có điều kiện riêng lẻ không cùng một hàng, nhiều trang kết quả, phòng/định dạng/giá khác nhau. Tạo khách, account xác minh/chưa xác minh, account khác, hồ sơ tắt/bật, bài đánh giá có/không spoiler. Dùng đồng hồ thử điều khiển được cho các mốc hết hạn và fault injection theo từng nguồn độc lập.
- Trước ca quyền riêng tư, dùng dữ liệu tổng hợp có dấu nhận diện kiểm tra và thu bằng chứng ở các sink được phép. Tuyến provider thật dùng dữ liệu tổng hợp và quyền được duyệt. Duyệt bộ truy vấn, cách đo, ngưỡng trước đo chất lượng. Tài khoản dữ liệu thật, quota trả phí và môi trường triển khai có cổng riêng.

### Kiểm hồi quy có sẵn

Từ repo root, sau khi có dependency và môi trường test được duyệt:

```powershell
npm run test:all
npm run test:identity:unit
npm run typecheck
npm run build
docker compose -f docker-compose.dev.yml config --quiet
docker compose -f docker-compose.prod.yml config --quiet
```

Kiểm tra các suite ghi trong `package.json`. `test:all` hiện gồm contracts và Web, không bao hàm E2E, Identity integration, owner service mới hoặc Mobile. Playwright có thể chạy tất cả ca Web trên stack phù hợp. Với ca Identity/fixture hồi quy cũ, stack hiện có cung cấp entry point Web + Identity. Đặt cổng riêng còn trống và dùng đúng nguồn dữ liệu/phiên của project thử trước khi chạy:

```powershell
$env:DEV_WEB_PORT = '4300'
$env:DEV_IDENTITY_PORT = '4310'
$env:DEV_POSTGRES_PORT = '5439'
$env:DEV_REDIS_PORT = '6389'
$env:DEV_TRUSTED_WEB_ORIGINS = 'http://localhost:4300,http://127.0.0.1:4300'
docker compose -p d01-qa -f docker-compose.dev.yml up -d --wait customer-web
$env:PLAYWRIGHT_BASE_URL = 'http://127.0.0.1:4300'
npm run test:e2e --workspace=apps/customer-web
```

Mốc này chỉ dùng làm kiểm hồi quy đường hiện có. Backend D-01 cần entry point đọc thật đã triển khai ở các owner dưới đây. Dừng stack thử theo tên project sau lượt kiểm, giữ dữ liệu hoặc dọn theo quyền đã cấp.

### Entry point đã nối sau triển khai D-01

Từ gốc repo (sau khi cài dependency và chọn project Compose/cổng tách riêng không trùng stack khác):

```powershell
# 1. Kiểm thử đơn vị, hợp đồng, kiểu tĩnh và build
npm run test:all
npm run test:identity:unit
npm run typecheck
npm run build

# 2. Khởi chạy stack Compose cô lập (tham chiếu biến trong .env.dev.example; đặt cổng trống như 4300/4310 nếu cổng 3000/4010 đang bận)
$env:DEV_CATALOG_SERVICE_URL = 'http://catalog-service:4021'
$env:DEV_CINEMA_CORE_URL = 'http://cinema-core:4022'
$env:DEV_COMMUNITY_SERVICE_URL = 'http://community-service:4023'
$env:DEV_DISCOVERY_STRICT_OWNERS = 'true'
docker compose -p d01-qa -f docker-compose.dev.yml --profile d01 config --quiet
docker compose -p d01-qa -f docker-compose.dev.yml --profile d01 up -d --build --wait customer-web catalog-service cinema-core community-service d01-debezium-init

# 3. Kiểm tích hợp owner (Testcontainers + schema/seed + hợp đồng đọc/chẩn đoán/cá nhân hóa)
npm run test:discovery:integration

# 4. Kiểm E2E hành trình Web D-01 và NFR (trợ năng + Web Vitals 20 lượt cache lạnh)
$env:PLAYWRIGHT_BASE_URL = 'http://127.0.0.1:4300'
npm run test:e2e --workspace=apps/customer-web -- --project=desktop-chromium e2e/d01-selection.spec.ts e2e/d01-search.spec.ts e2e/d01-reviews.spec.ts e2e/d01-preferences.spec.ts e2e/d01-source-failures.spec.ts e2e/d01-accessibility.spec.ts
$env:BASE_URL = 'http://127.0.0.1:4300'
node scripts/measure-d01-web-vitals.mjs
```

- Hồ sơ chuẩn bị đánh giá tìm kiếm (chờ duyệt T026): [T019 — Search Quality Benchmark](search-quality-benchmark.md).
- Cổng duyệt provider thật và dữ liệu thật (chờ duyệt T025, mặc định `SEMANTIC_PROVIDER_MODE=stub`): [T025 — Real Provider Approval Gate](real-provider-approval-gate.md).
- Profile `d01` trong `docker-compose.dev.yml` khởi tạo riêng `d01-postgres` (`catalog_dev`, `cinema_core_dev`, `community_dev`), `d01-fence-postgres` (`discovery_fence_dev`), `d01-redis`, `typesense`, `d01-kafka`, `d01-debezium` cùng adapter embedding kiểm thử (`stub`). Không dùng adapter kiểm thử để chấm chất lượng provider thật.
- Mobile là đợt sau (`T044`–`T046`, chưa mở cổng). Khi workspace native tồn tại, Tasks sẽ nối lệnh test native trên package và kịch bản development build theo hướng dẫn app. Mở app với cùng hợp đồng và phiên bản backend được ghi, kiểm iOS thật theo ma trận và Android theo bằng chứng emulator giới hạn, thêm Android thật khi có thiết bị và bằng chứng yêu cầu. Không áp dụng lệnh native chưa tồn tại trong repo.

## Kịch bản chấp nhận

| Ca | Phép kiểm | Kỳ vọng theo đặc tả |
| --- | --- | --- |
| QA-01 Khám phá và chuyển tiếp | Chọn từ phim và chi tiết rạp qua ba trạng thái tài khoản. Kiểm cả hai hướng qua cùng `CheckSelection` và biên B-01. Kiểm cả hai tuyến ghế có thể nhận ngữ cảnh từ D-01. Chạy riêng ca tài khoản thử đã xác minh nhận đúng bộ ba từ Core và ca phiên chưa xác minh hoàn tất A-02 thật rồi quay lại lựa chọn. Thử tài khoản chờ đóng, ngay trước và tại T−5, ID không khớp, giá đổi, suất dừng, đầu nhận chưa sẵn sàng, phim bị Catalog gỡ hoặc Catalog lỗi giữa lúc thấy lịch và lúc chọn/kiểm lại lựa chọn trong khi Core vẫn giữ snapshot. | Giữ đúng bộ ba, kiểm công bố hiện hành ở Catalog và giá/trạng thái ở Core trước giao ngữ cảnh. Khi phim đã gỡ, báo lựa chọn không còn công khai. Khi lỗi nguồn, báo chưa xác nhận và giữ lựa chọn để kiểm lại. Cả hai ca đều dừng trước màn ghế. Chỉ xác nhận tích hợp màn ghế khi hiện đúng sơ đồ và giá từ Core, không có giá, sơ đồ hoặc ghế mẫu. Thiếu sơ đồ hoặc giá thì dừng ở lựa chọn đã xác nhận. Nếu chưa thể tiếp tục, giữ lựa chọn và nêu lý do. 0 thay suất, hold, đơn, thanh toán hoặc vé do D-01. Nếu thiếu A-02 hoặc đầu nhận Core thật, ghi ca tương ứng chưa đủ bằng chứng. Tài khoản thử đã xác minh và mô phỏng không thay ca A-02 tích hợp. SC-001/005. |
| QA-02 Nguồn công bố | Giữ bản ghi Typesense cũ sau khi Catalog gỡ phim hoặc Core dừng bán. Thêm phim mới công bố đáp ứng bộ lọc khi chỉ mục vẫn khỏe, nhưng chưa chứa phim. Thử ID sai và phim công bố chưa có lịch. Mở trailer và gallery từ chi tiết phim và bằng URL trực tiếp, gồm metadata/playlist, với phim vừa gỡ, ID sai, Catalog lỗi và phim có/không có media được phép. | 0 phim gỡ, 0 suất dừng bị gắn trạng thái hoặc tính là còn nhận đặt. Suất dừng còn công bố có thể tra cứu với trạng thái dừng. Trang media chỉ hiện tài sản Catalog đã công bố của đúng phim. Phân biệt không có media, phim không còn công khai và nguồn lỗi, không dùng nội dung hoặc metadata mẫu. Khi Catalog và lịch đủ dữ liệu, nhánh tên/alias trả phim mới đủ điều kiện dù chỉ mục chưa có phim. Với nhánh vẫn chưa chứng minh đủ tập ứng viên, nhận `PARTIAL`, kể cả khi chưa có phần tử nào. Chi tiết phim công bố vẫn đọc được nếu lịch thực sự rỗng. SC-002/005. |
| QA-03 Lọc, phân trang | Kết hợp rạp, ngày, giờ, định dạng và thể loại. Trên Web/Mobile thử chọn giờ khi chưa chọn ngày, rồi chọn và bỏ ngày. Gửi `timeFrom` hoặc `timeTo` thiếu `localDate` ở ca hợp đồng. Duyệt hết trang với input/dữ liệu cố định ở bình thường và dự phòng. Đặt ứng viên ngữ nghĩa hợp lệ ngoài K ban đầu trong khi các ứng viên đứng trước sai thể loại hoặc đã gỡ. Kiểm cả đủ ngân sách và hết ngân sách. Sau đó đổi dữ liệu hoặc mode giữa hai trang. | Thiếu ngày trả `400` ở `localDate` trước truy xuất. UI hướng dẫn chọn ngày, khi bỏ ngày thì bỏ giờ và báo rõ, giữ các lọc khác. Mọi điều kiện suất khớp một hàng; 0 lặp/thiếu trên tập kỳ vọng hoàn chỉnh. Ứng viên hợp lệ được xét khi còn ngân sách mở rộng. Khi không chứng minh đủ độ phủ, báo `PARTIAL`, kể cả không có kết quả để hiển thị. Con trỏ đổi phạm vi yêu cầu bắt đầu lại và vẫn kiểm nguồn. SC-002. |
| QA-04 Chất lượng tiếng Việt | Đo tên, alias, có dấu/không dấu, NFC/NFD, Đ/đ, lỗi gõ, mô tả và truy vấn mơ hồ với tập kỳ vọng, phép đo và ngưỡng đã duyệt trước. Ghi build, dữ liệu, nguồn/chỉ mục, model, cấu hình truy xuất và xếp hạng. | 100% khớp chính xác hợp bộ lọc đứng trước, 0 kết quả ngoài bộ lọc, từng nhóm đạt ngưỡng đã khóa. Báo riêng baseline, hybrid và fallback. Dùng số đo sớm cho hồi quy; trước nghiệm thu, đo lại khi truy xuất, xếp hạng (gồm cấu hình cá nhân hóa) hoặc dữ liệu có thay đổi ảnh hưởng kết quả, hoặc khi chưa chứng minh được tính tương đương. SC-002. |
| QA-05 Lỗi nguồn tách biệt | Gây lỗi riêng embedding, Typesense, Catalog, lịch/giá và Community, sau đó tắt Typesense với lịch. Thử backlog indexing và phụ thuộc chậm để kiểm trần hàng đợi, đồng thời và ngân sách kết nối Search/Core trong môi trường cô lập. Cho dịch vụ embedding còn khỏe ở ca Typesense đã lỗi. | Từng ca theo bảng Edge Cases. Backlog và nguồn chậm nằm trong giới hạn đã cấu hình, tài nguyên Core dành cho giao dịch không bị Search chiếm hết. 0 call embedding cho truy vấn khi đường ngữ nghĩa đã không khả dụng, 0 kết quả rỗng giả và fixture thay thế. SC-005/007. |
| QA-06 Chỉ mục | Cho ghi trùng/đảo thứ tự, tombstone trước vector muộn và đổi alias cùng job cũ. Thử job/truy vấn cùng số chiều nhưng khác phiên bản tiền xử lý/không gian vector. Dừng consumer sau khi ghi nghĩa vụ bền nhưng trước xác nhận Kafka, và sau xác nhận Kafka nhưng trước khi BullMQ nhận job. Sau khi offset đã xác nhận và BullMQ đã nhận job, làm Redis mất job trong môi trường thử cô lập trước khi Typesense ghi, rồi phục hồi Redis trong khi relay vẫn chạy. Cho metadata mới thành công nhưng vector thiếu hoặc lỗi trong khi các dịch vụ vẫn khỏe. Tạo kết quả ghi không chắc hoặc khởi động lại projector. | Nghĩa vụ còn lại được xử lý lại sau restart mà không thất lạc hoặc tạo tác dụng trùng. Khi Redis mất job đã nhận, relay gửi lại từ PostgreSQL khi Redis phục hồi. Độ phủ giữ nguyên cho phiên bản chưa xác nhận kết quả ghi và chỉ tăng sau khi xác minh ghi đúng. Job cũ không ghi đè bản mới vào thế hệ đọc. Khi độ phủ vector chưa đủ, báo `HYBRID/PARTIAL` hoặc `LEXICAL` kèm lý do; `LEXICAL/COMPLETE` chỉ xác nhận từ khóa. Chỉ đổi alias khi parity/catch-up đủ và xác minh nguồn còn hiệu lực. Từ chối vector lệch phiên bản; xác minh tái lập chỉ mục khi đổi cấu hình yêu cầu thế hệ mới. Lưu bằng chứng thế hệ/phiên bản. |
| QA-07 Điểm và spoiler | Cho bài công khai, ẩn, xóa, khôi phục, spoil và phim không đánh giá. Gây lỗi nguồn. | Bài đúng phạm vi, tổng hợp đúng một chữ số, chưa có bài khác gián đoạn. Có spoiler thì người dùng chủ động mở. SC-003. |
| QA-08 Phiên và tài khoản | Bắt đầu bằng hồ sơ rỗng. Phát sinh tín hiệu trước và sau khi bật cho khách và tài khoản qua luồng thật; chạy ca xếp hạng tương đương, khớp chính xác và bộ lọc. Kiểm riêng 30 phút idle, 24 giờ hạn cứng, bật lại, đổi danh tính/thiết bị và phản hồi cũ. Trì hoãn cả trang cuối không có con trỏ, trong khi tắt hoặc đặt lại từ tab thứ hai hay thiết bị khác. Thử đổi tài khoản A → B và đổi lease khách cũ → mới với cùng `stateRevision`, trong khi client chưa nhận thông báo đổi phạm vi. Giữ phản hồi trang cuối của phạm vi cũ đến muộn. | Chỉ tín hiệu hợp lệ khi đang bật cập nhật đúng hồ sơ. Hồ sơ đổi thứ tự trong nhóm tương đương, giữ ưu tiên khớp chính xác và bộ lọc. Phiên khách hết hạn về Tắt và khởi tạo rỗng khi bật lại, hạn cứng giữ nguyên trong phiên. Hồ sơ tài khoản còn sau hơn 30 ngày, dữ liệu giữa các scope được cách ly. Trang cuối và các phản hồi chờ chỉ hiển thị cá nhân hóa khi API trạng thái xác nhận đang bật và cả `scopeMarker` lẫn `stateRevision` khớp kết quả. Thiếu hoặc lệch một giá trị thì chuyển sang kết quả công khai. SC-002/004. |
| QA-09 Xóa và retry | Tín hiệu account ở mốc 7 ngày. Tắt, bật lại, đặt lại hoặc nhận yêu cầu A-07 đã xác thực. Kiểm tài khoản ở trạng thái chờ đóng và hoàn tất, từ chối tín hiệu xóa sai chủ thể hoặc lỗi thời. Gây lỗi giữa purge, gửi lại cùng operation ID, phát lại event trước mốc đã xóa và khôi phục đồng thời Core, Redis và cache từ trước reset/A-07, gồm hồ sơ, tín hiệu, trạng thái và mốc xóa cũ. Thử thiếu, lỗi thời và có đủ bằng chứng độc lập ngoài tập bản sao bị lùi. | Không dùng, giữ hoặc tái tạo dữ liệu ngoài vòng đời đã duyệt. Xóa dữ liệu đủ điều kiện trong thời gian chờ đóng theo BR-38, giữ đơn/vé. Khi chưa có căn cứ độc lập, trả `UNCONFIRMED`, không đọc/hiển thị hồ sơ cũ, học hoặc replay, và vẫn đáp ứng khám phá công khai. Khi đối chiếu đủ, chỉ mở lại phạm vi có hồ sơ và trạng thái còn hợp lệ; kiểm cả hồ sơ chưa từng xóa vẫn dùng được khi đang bật và phần đã xóa không tái tạo kể cả khi replay. Báo riêng bằng chứng hợp đồng mô phỏng và bằng chứng tích hợp từ A-07 thật. Chỉ báo reset xong khi purge đúng phạm vi, ghi bằng chứng xóa và bảo vệ các bản sao. SC-004. |
| QA-10 Dữ liệu gửi và chẩn đoán | Truy vấn hợp lệ với cá nhân hóa tắt, truy vấn hỗn hợp, không tách được an toàn và lỗi dịch vụ. Bắt đầu từ thanh tìm trang chủ và ô tìm trang kết quả với chuỗi nhận diện tổng hợp. Kiểm lịch sử/URL điều hướng, network/referrer và log truy cập đã được phép, gồm tuyến tương thích còn dùng. Quan sát payload tối thiểu trước gửi, log, buffer, exporter/nơi nhận, quyền chủ dự án và kết quả hết hạn tối đa 7 ngày. | Nhánh ngữ nghĩa hoạt động khi đủ điều kiện. 0 thông tin ngoài allowlist hoặc profile/truy vấn thô đi ra log. Không có truy vấn thô trong URL của D-01 hoặc log/trace thuộc phạm vi kiểm. Ca không tách được có 0 gửi ngữ nghĩa. Truy cập ngoài scope bị chặn và dữ liệu đến hạn thực sự được xóa. SC-007. |
| QA-11 Trợ năng và hiệu năng | Web theo NFR-PERF-01 và NFR-ACC-01, gồm Chrome 20 lượt cache lạnh mỗi nhóm, Safari thật/Edge theo ma trận, bàn phím, trình đọc màn hình, reflow 320 CSS px và tăng chữ 200%. Đợt Mobile kiểm hành vi riêng iOS/Android. Hồ sơ hiệu năng iOS dùng build phát hành và thiết bị thật, 100 lần mở mỗi nhóm chuẩn. Đo riêng phản hồi của thao tác tìm, lọc, mở chi tiết và chọn suất theo hồ sơ và ngưỡng nếu đã duyệt ở cổng Mobile. | Kiểm tự động kết hợp thủ công toàn hành trình. 0 vi phạm hoặc tác vụ bị chặn trong phạm vi kiểm. Tính nearest rank và giữ lượt lỗi/không hoàn tất theo NFR. Báo riêng giới hạn Safari. Ở mốc demo, Android emulator cung cấp bằng chứng chức năng/chẩn đoán; ghi hiệu năng Android máy thật chưa kiểm khi thiếu phép đo. SC-006. |

Giữ kết quả thô và bằng chứng đã loại dữ liệu cá nhân, phân biệt lỗi, thiếu bằng chứng, đã đạt. Nếu chạy bài hỗn hợp NFR-COR-01, công bố hồ sơ tải, số phát/lỗi/từ chối, p95 theo nhóm và bất biến riêng. Dùng kết quả D-01 để chứng minh phạm vi đọc đã kiểm.

Nguồn — [NFR và quyền thử](../nfr/README.md), [NFR-PERF-01/02](../nfr/performance.md), [NFR-ACC-01](../nfr/accessibility.md), [NFR-PRIV-01](../nfr/privacy-and-audit.md).
