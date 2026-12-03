# Phase 1 — Hướng dẫn kiểm chứng B-05

**Bản thiết kế** · v0.1.3 · 2026-12-03 · [Plan](plan.md) · [Spec](spec.md) · [Hợp đồng](contracts/order-payment.md)

## 1. Kiểm ở gate tài liệu

Từ gốc worktree đã xác minh, đặt biến đường dẫn rồi kiểm đúng spec và plan:

```powershell
$env:SPECIFY_FEATURE_DIRECTORY = 'docs/05-specs/014-order-payment'
./.specify/scripts/powershell/check-prerequisites.ps1 -Json -RequireSpec
git diff --check 5b494e6a99842522d0ca3f6ebebd14e92c52882d HEAD
```

Tại review delta, đối chiếu danh sách file đã được phép sửa và so Git blob của các tài liệu ngoài phạm vi với SHA đã duyệt. Chạy bộ kiểm repo kit ghim theo CI cùng test tương thích bản vá. Kiểm trace AC-01–AC-20, FR-01–FR-12, NFR-B05-01–04, SC-01–SC-06 và Constitution trước/sau thiết kế. Kết quả runtime và merchant cần các bước dưới đây sau khi được cấp quyền thực thi.

## 2. Chuẩn bị lần kiểm thực thi

- Ghim commit, cấu hình, profile giao thức, topology, dữ liệu fixture và đồng hồ UTC. Chuẩn bị PostgreSQL thử cô lập, hai khách riêng, hai kênh/thiết bị, đơn có khoản dương nhỏ/đúng biên/ngoài biên, 0đ có voucher và chỉ có ưu đãi tự động, Sweetbox, suất chờ hủy và lịch giữ có thể điều khiển. Dùng [quy trình một stack](../../07-guides/local-auth-and-docker.md#chỉ-chạy-một-stack-khi-kiểm-thử-thủ-công) nếu cần kiểm thủ công.
- Chuẩn bị contract/UI Web, Mobile và app/BFF Buaa với fixture B-01/B-06 trước sandbox nếu cần. Ghi rõ lớp, fixture và phần chưa nối. Fixture PASS là bằng chứng cho hợp đồng và hành vi giả lập. Nghiệm thu thật cần bằng chứng tại các điểm nối tương ứng.
- Chạy kiểm Core dùng chung trên PostgreSQL thật, có writer thật theo các điều kiện tích hợp và downstream fixture khai báo cho cả POSITIVE/ZERO. Kiểm race, audit, voucher/Q107, idempotency, recovery và durability Core. Mốc restart đầu-cuối cần thêm bằng chứng kênh và B-06 thật. Từng hồ sơ production phải có kết quả Core dùng chung.
- Trước bài HTTP/Core/B-06 dương, xác minh route thật đã đăng ký đúng adapter/version/profile riêng của cổng đó, đi qua biên F/A đã duyệt, không fallback fixture và giữ khóa profile thiếu bằng chứng. Sandbox M1–M5 cần quyền riêng. Nghiệm thu khoản dương thật theo từng profile cần B-06 thật và hồ sơ sandbox M1–M5 đã hoàn tất cho đúng profile theo mục 4. Nghiệm thu ZERO thật đi qua B-06 nội bộ khi nền chung đủ, kể cả khi cả hai profile dương khóa. Trong mỗi phạm vi ZERO/MoMo/VNPAY, nghiệm thu Web trước nghiệm thu Mobile và Buaa.
- Tái dùng lệnh đang có sau khi nhánh thực thi thêm các ca vào suite. Lệnh dưới đây là điểm gọi của package. Kết quả suite cũ riêng lẻ chưa đủ chứng minh B-05.

```powershell
npm run test --workspace=packages/contracts
npm run test --workspace=services/cinema-core
npm test
```

Khi Core/B-05 có suite, lọc theo đường dẫn đã bàn giao ở SHA thực thi, ghi toàn bộ tên ca chạy và kết quả. Thêm đối chiếu schema Zod 4 và mô hình Pydantic nếu Buaa nhận đầu ra có cấu trúc. Sau khi có Customer Mobile chạy được, ghi lệnh suite/simulator/device thật theo owner Mobile. Bổ sung Web E2E cho rời/quay lại, bàn phím/focus, phản hồi chờ/lỗi và đọc trạng thái. Với Buaa, kiểm failover sang luồng trực tiếp và căn cứ xác minh riêng ở app/BFF bằng fixture và kiểm tích hợp.

## 3. Ma trận nghiệm thu

| Nhóm | Cách gây tình huống và đầu ra bắt buộc | Truy vết |
| --- | --- | --- |
| **V1 Quyền, bản chốt, tiền và cổng** | Kiểm chủ khác, phiên thu hồi/không xác minh, email chưa xác minh, đang chờ đóng, cùng tổng khác revision, client sửa số, nguồn combo/voucher mất hiệu lực. Đổi giá công bố nhưng giữ bản chốt còn hợp lệ và chưa sửa: thử thu đúng giá cũ. Gửi ZERO cho đơn dương và POSITIVE cho đơn 0đ: từ chối, 0 tác dụng phụ. Đối chiếu số nguyên VND, phân bổ và số tác dụng phụ ở hai profile. So một kênh hỗ trợ, không kênh và capability chưa xác minh. Chỉ nhánh hợp lệ có đúng một lần bắt đầu. | AC-01–AC-04, AC-14 · FR-01/02/04/11 · SC-01/04 · NFR-B05-02/03 |
| **V2 Mốc giờ và tranh chấp** | Đảo thứ tự B-01 sửa, B-08 bỏ và B-05 cả hai nhánh, có ca tổng bằng nhau, hai mã/kênh và hai tiến trình. Đo trước/đúng/sau hold và T, lúc suất chuyển/hủy/mở lại. Có ca hold cũ còn hiệu lực trong khoảng T−5 đến trước T và vẫn đủ điều kiện mua, đồng thời luật tạo hold mới từ T−5 giữ nguyên. Lấy mốc sau chờ khóa. Kết quả lệnh thắng, revision, allocation, voucher và hạn phải khớp. Kiểm hai writer dùng cùng hàng rào, lệnh thua không tự áp lại. | AC-05/09/12/13 · FR-03/06/08/09 · SC-01/03 · NFR-B05-01 |
| **V3 B05-Q1 và phục hồi khoản dương** | Chạy F1–F5 cho cả hai biên phát, A1–A4 về phiên/quyền và H1–H4 về recovery/lịch sử ở các bảng dưới. Đối chiếu mốc DB và biên phát, kết quả commit, trạng thái và số lần phát. Khoản chưa rõ giữ cùng ref và B-06 xử lý, kể cả sau khi mất quyền ghế. | AC-09–AC-11, AC-13 · FR-06/07/09/10 · SC-03/04 · NFR-B05-01 |
| **V4 Nhánh 0đ** | Chỉ xem tổng, xác nhận hợp lệ, lặp/chéo kênh, mất phản hồi trước/sau B-06, hết hold hoặc voucher tại lần chốt, mất một ghế trong cặp, và ca chỉ ưu đãi tự động. Đếm 1 yêu cầu nội bộ hữu hiệu khi đủ điều kiện, 0 bổ sung, 0 attempt/gọi cổng/đối soát khoản thu. Chỉ chốt hợp lệ theo B-06. Dùng B-06 thật ở checkpoint liên thông. | AC-06–AC-09 · FR-05/06/10 · SC-02 · NFR-B05-01 |
| **V5 Audit nguồn và collector** | Lỗi mất collector, lỗi lưu bền tại Core, mất phản hồi sau commit và restart. Chạy cả khoản dương và 0đ. Lỗi collector còn audit nguồn thì có một thao tác. Lỗi nguồn thì 0 thao tác mới và không có lần xuất URL/create chưa được audit. Sai quyền giữ từ chối đúng. Cho kết quả khoản dương đã xảy ra tới trong lúc lỗi nguồn, cả chưa xác minh/còn quyền/mất quyền, rồi chuyển lại audit; đối chiếu event IDs, thời gian/hạn gốc, outcome, vé và nghĩa vụ đúng một lần theo downstream. | AC-15–AC-17 · NFR-B05-02/04 · SC-05 · AUD-03 |
| **V6 Voucher và Q107** | Chạy thu hồi trước và admission trước với hai nhánh; so mọi thao tác liên quan exact voucherId, kể cả hết hold, dọn reservation, nhiều generation, nguồn khác làm đối chứng. Kiểm thất bại, đã mua, còn thao tác khác mở, hết voucher/hết hold tại B-06 và trường hợp đúng lượt gốc so với cấp bù ID khác. L-10 giữ quyền. Khoản dương bảo toàn lượt bàn giao. 0đ không kéo dài quyền. | AC-07/18–20 · FR-05/08/12 · SC-06 · NFR-B05-01 |
| **V7 Bề mặt kênh và kết quả** | Mở/quay về khi cổng báo thành công, thất bại, hoặc không có tín hiệu, xoay phiên/chuyển thiết bị, Buaa timeout. Đọc trạng thái Core có thẩm quyền, giữ TTL gốc và cách đọc thời hạn/trạng thái không chỉ dựa màu. Chặn sai chủ và bằng chứng giả lập/thiếu chữ ký, kiểm keyboard/focus ở Web và trợ năng native. | AC-03/08/09/11/14 · FR-01/07/10/11 · SC-04 · NFR-B05-02/03 |

Yêu cầu 0 vi phạm bất biến ở từng nhóm. Chạy bài restart ≤ 5 phút trong điều kiện NFR-DUR-01: ngắt tiến trình đã định danh, giữ DB/phụ thuộc và build sẵn sàng, đo Core và đường đặt vé trực tiếp/xem đơn-vé hoạt động lại cũng như trạng thái thực. Không áp mốc này cho kết quả đối tác. Tái dùng NFR-COR-01 cho bài tranh chấp/lặp. Chạy ba nhóm retry/callback đã duyệt, mỗi nhóm 10 vòng, khi các điểm nối tương ứng có thật. Với bài tải Booking hỗn hợp dùng 3 đợt, 20 phiên (16 duyệt/4 đặt), ramp 60 giây và steady 10 phút, nghỉ 2 giây giữa thao tác người dùng. Đo theo loại thao tác và đợt, tối thiểu 100 mẫu thành công đúng nghiệp vụ cho mỗi loại cần nghiệm thu trong steady. Ngưỡng p95 đọc ≤ 1 giây, giữ/lập đơn ≤ 2 giây và lỗi hệ thống < 1% giữ đúng phạm vi đã duyệt. Số đo khởi tạo/đối soát B-05 ghi riêng. Đo theo kênh áp dụng NFR-PERF-01/02 và tách thời gian cổng. Chưa đặt SLA thanh toán riêng. Ghi status trước/sau, phép đo tác dụng phụ và trạng thái lưu. Chỉ kết luận nhiều replica nếu đã chạy topology đó.

### Ca bổ sung cho V3

**Phép thử khả thi F1–F5.** Chủ thanh toán Core/B-05 ghim topology/clock, dùng hai hay nhiều tiến trình và ghi log thử từ biên phát độc lập cùng dấu commit của DB/writer. Đếm create ở biên phát MoMo, URL thực sự publish ở VNPAY và lần B-06 tiếp nhận ref gốc. Mọi ca có đối chứng phát hợp lệ trước hạn. Chạy với cổng giả lập trước adapter thật. Bằng chứng phải gồm giao thức giải thích sự tuần tự và kết quả gây lỗi, không chỉ số lần thử. [Điều kiện dừng D3](research.md#d3--hàng-rào-gửi-lần-đầu-và-phép-thử-khả-thi)

| Ca | Dàn dựng và kỳ vọng |
| --- | --- |
| **F1 Thứ tự và deadline** | Dừng ngay trước biên phát, thử đúng/sau hạn hold hay T với giờ DB đã ghi. Cho writer dừng suất thắng và đảo thứ tự với phát thắng. Ca bị chặn có 0 request/URL mới, ca phát thắng giữ trạng thái để B-06 xử lý. Đo sai lệch đồng hồ và quá trình đổi sang deadline đơn điệu. |
| **F2 DB session mất nhưng tiến trình sống** | Giết session DB đang giữ hàng rào sau commit chuẩn bị, giữ tiến trình sống hoặc trì hoãn sự kiện ngắt. Cho writer dừng suất, worker khác hoặc consumer tiến trước rồi đánh thức worker cũ. Ghi bằng chứng quyền cũ không còn phát được hoặc có chứng minh bên kia chưa thể công bố mốc mới trong phạm vi ngân sách. Không cho first egress dựa token/lease cũ, không chặn writer vô hạn. |
| **F3 Process pause và transport** | Dừng tiến trình sau lần kiểm cuối, cho transport/proxy trì hoãn, retry/redirect tự động, response buffer hoặc tiếp quản tiến trình. Kiểm ở chính biên phát, gồm khi timer không chạy trong lúc pause. Đúng mốc hoặc writer dừng thắng thì 0 create/URL xuất lần đầu. Một handoff chỉ có một tác dụng theo điều kiện D3. |
| **F4 Commit / handoff chưa rõ** | Mất ACK commit, ngắt trước khi biết đã được cấp quyền, mất response sau khi transport có thể nhận hoặc URL có thể đã publish. Thử query vắng mặt, worker mất lease và kết quả về sau hạn. 0 phát lại. Giữ ref và B-06 xác minh. Chỉ chốt chưa gửi khi có bằng chứng bền rằng chưa phát và đã triệt tiêu quyền cũ tại biên. |
| **F5 Đo tài nguyên và điều kiện dừng** | Xác minh không có SQL transaction qua lúc chờ provider, bảo toàn ngân sách D04, và ca thu hồi/đổi suất không bị chặn vô hạn khi tách mạng/restart. Thử đối chứng nhiều tiến trình và mọi đường bypass dưới topology công bố. Nếu không chứng minh bất biến hoặc thiếu chứng cứ cho một cổng thì giữ profile khóa, dừng trước adapter thật. |

| Ca | Dàn dựng và kỳ vọng |
| --- | --- |
| **A1 Thu hồi SID/epoch giữa admission và phát** | Sau khi nhận PREPARED, áp logout SID hoặc thu hồi epoch. Thử trước quyền live, giữa trả live và commit, sau commit chuẩn bị và trước biên phát. Nếu thu hồi có hiệu lực trước phát, chặn quyền cũ. Đảo thứ tự để kiểm lần đã phát giữ ref, B-06 tiếp tục. Đối chứng user/SID khác. |
| **A2 Thay đổi quyền tài khoản** | Sau admission chuyển tài khoản sang restricted/chờ đóng hoặc mất xác minh email. Thử live từ chối và sự kiện hạn chế được áp dụng trước mốc phát. Giữ lỗi quyền, 0 egress. Sai chủ không được đóng thao tác người khác. Sau khi quyền thực sự được khôi phục, chỉ POST resume của đúng chủ được xét lại trong cửa sổ còn hiệu lực. |
| **A3 Hết hạn bằng chứng** | Để session, assertion hoặc hạn bằng chứng live ngắn hạn chạm mốc giữa admission và first egress. Chặn, không dùng credential trích từ store/queue. Request mới của đúng chủ có assertion còn hạn và live đúng scope có thể resume PREPARED theo điều kiện Q1. |
| **A4 Identity suy giảm** | Gây lỗi live hoặc response lệch claim, startup chưa đồng bộ, heartbeat quá tuổi, watermark còn thiếu, sự cố DB và phục hồi. 0 first egress bằng căn cứ cũ. B-06 vẫn xử lý các kết quả bên ngoài có bằng chứng kể cả phiên khách hết hạn. Đối chiếu SES-03/05/06, mốc đồng bộ và precedence trong thiết kế. |

| Ca | Dàn dựng và kỳ vọng |
| --- | --- |
| **H1 VNPAY mất response và resume** | Mất response trước khi cấp quyền phát, thử GET liên tục rồi POST resume từ đúng chủ, hai request đồng thời. Chỉ POST đủ quyền mới có thể phát URL lần đầu dùng TxnRef cũ. Nếu mất response sau lần có thể publish, giữ trạng thái B-06 và không phát lần đầu qua resume/GET. Đối chứng 0đ từ chối route resume. |
| **H2 Đóng chưa gửi và generation** | Thử nguồn lỗi tạm thời so với nguồn đã mất điều kiện, profile bị tắt, suất dừng hoặc cửa sổ hết. Đối chiếu PREPARED chờ khôi phục so với CLOSED_UNSENT đã commit cùng audit và cập nhật khóa/lượt. Nếu FR-09 cho phép mua mới, cần generation hợp lệ và xác nhận mới. Mã/generation cũ không lặp hiệu ứng, và nếu còn khả năng đã gửi thì chờ B-06. |
| **H3 Replay/binding trước và sau dọn command** | Ghi mã thắng và hai mã gộp với digest riêng. Dùng lại cùng ID đổi nhánh/kênh/nội dung, dùng confirmationId cũ với mã mới. Giả lập trước, đúng và sau `cleanupAfter` và tranh chấp dọn với replay. Sau dọn, GET và exact POST replay của mã thắng/gộp còn ánh xạ trả outcome/ref theo quyền, kể cả ngoài admission window. Khác digest vẫn bị chặn, 0 lần phát hoặc tạo attempt. Thử sai chủ. |
| **H4 Lịch sử và thao tác còn mở** | Kết quả chưa rõ tồn tại qua dọn record start terminal và hết hold, vẫn tra theo mọi ID liên kết, giữ quyền đối soát và liên kết voucher. Sau khi hồ sơ terminal đã đủ điều kiện dọn theo chính sách thử, GET vắng trả không tìm thấy, ID quá hạn không được nhận lại. Gửi generation cũ với cả ID cũ và ID mới rồi thử generation hiện hành đủ FR-09. Chỉ lần thực sự hợp lệ tiến được. |

## 4. Kiểm chứng merchant và sandbox theo OPEN-03

**Điều kiện chạy.** Chủ tích hợp có quyền dùng sandbox của mỗi merchant, profile và tài khoản thử riêng, endpoint return/IPN được cấu hình cho sandbox, fixture VND và thời hạn kiểm soát được, cách đếm create/URL xuất ra và khoản thu. Dùng tiền/bằng chứng thử. Profile/capability production cần bằng chứng riêng và quyết định mở theo môi trường. Giữ credential, checksum, URL nhạy cảm và dữ liệu cá nhân ngoài repo, báo cáo và fixture. Không truy vấn thật chỉ để tạo bằng chứng cho gate tài liệu.

**Kiểm sớm tại cổng (T025 MoMo, T026 VNPAY).** Hoàn thành M1 và phần giao thức của M2/M3 trong sandbox được phép. Kiểm signing, canonical encoding, amount, capability theo nguồn/profile, expiry, hành vi RequestId/TxnRef, ngữ nghĩa query và replay/idempotency phía cổng bằng bài thử tách khỏi luồng B-05. Có thể chạy khi recovery và route Core chưa sẵn sàng. Ghi rõ phạm vi đã kiểm và phần M2/M3 tích hợp còn chờ.

| Mã | Dữ liệu và phép thử | Chứng cứ để chấp nhận |
| --- | --- | --- |
| **M1 Nguồn và số VND** | Hai merchant kiểm riêng từng nguồn/rail trong profile. Dùng dưới/tại/trên min và max, khoản dương nhỏ, thêm các giá trị sát biên và khác đơn vị. Với VNPAY kiểm ×100 đúng một lần và giới hạn trường, với MoMo kiểm số nguyên VND và profile wallet. Thử nguồn không khả dụng và lựa chọn nguồn phía cổng. | Xác nhận chính thức theo merchant/version, số hiển thị/thu/tra cứu khớp nguyên VND, source không hỗ trợ được loại khỏi các lựa chọn có thể thu. Nếu không giới hạn được các nguồn ở cổng và chưa kiểm tất cả, profile không đạt cho số tiền đó. |
| **M2 Create, PAY và chỉ dẫn** | MoMo kiểm request/response theo vector chính thức và sai chữ ký/ref/amount, payUrl, tùy chọn QR/deeplink nếu được cấp. VNPAY kiểm canonical PAY, timezone/expiry, tham số lặp, Unicode/space/`+`/`%`, empty/null, liên kết hai tab/thiết bị và ref dùng lại. Dùng biến thể giữ gốc sắp hết và profile chặn. | Chỉ dẫn đã xác minh, theo allowlist và bí mật ở Core. Số lần cấp quyền xuất không trùng. Bằng chứng tuổi hiệu lực/minimum, round/truncate timestamp, độ lệch cổng và giới hạn số tiền thực của profile được ghi rõ. Hết quyền ghế giữ quy trình thu muộn của B-06. Không tự gia tăng thời hạn Core để phù hợp cổng. |
| **M3 Mất kết nối và chống thu trùng** | MoMo thử timeout trước/sau khi cổng nhận, lặp cùng ref/payload và khác payload, giới hạn thời gian cho requestId trong bài sandbox có kiểm soát. VNPAY thử mở/refresh nhiều lần cùng TxnRef kể cả mất response, hết expiry, status tra trước/sau. Lặp query read riêng. B-05 thật giữ quy tắc không gửi lại khi khả năng đã gửi. | Provider count và trạng thái Core đối chiếu cùng ref. Bảng mapping kèm căn cứ có thể tra lại và điều kiện kết luận không thể thu tiếp. Một lần query “không tìm thấy”, lỗi mạng hay client return không đủ cấp lần mới. Khi không xác nhận được terminal, giữ chưa rõ và đưa về quy trình vận hành/B-06. |
| **M4 Handoff kết quả** | B-06 cùng kiểm IPN/QueryDr/query với duplicate, out-of-order, tới muộn, sai merchant/ref/amount/currency/kết quả, hỏng ghi và recovery. Với redirect mô phỏng cả dấu hiệu thành công sai. Dùng test fixture B-06 trước, sandbox thật sau khi chốt contract. | Bằng chứng signature/status theo profile, ACK đúng từng cổng và độ bền theo hợp đồng B-06. Chỉ B-06 xác minh/tạo vé. Khoản thu muộn đã xác minh sau mất ghế sang R-03 đúng khoản và ref; không gọi hoàn từ B-05. |
| **M5 Điều kiện mở/tắt** | Kiểm scope môi trường, quyền tạo/query, profile tắt hoặc đổi version giữa việc bắt đầu và lần gửi. Thử chính sách còn lookup/query ref cũ sau khi tắt, và đối chứng 0đ khi cả hai cổng tắt. Xác minh ảnh hưởng expiry thực của cổng đến ca Q1, Q47 và BR-06. | Ghi profile/version, phạm vi hỗ trợ, test IDs đã lọc và thông tin người sở hữu chứng cứ. Thiếu evidence hoặc mốc egress không chứng minh được thì chỉ giữ profile ở trạng thái khóa. Nếu giải pháp đòi đổi hành vi đã duyệt, trình chủ sản phẩm. |

### Hoàn tất M2/M3 trên Core đã tích hợp

Chủ tích hợp MoMo và B-06 tại T037, hoặc chủ tích hợp VNPAY và B-06 tại T038, hoàn tất phần M2/M3 tích hợp cùng M4–M5. Dùng route/recovery Core đã ghép, adapter đã đăng ký, điểm nối B-06 thật và sandbox được phép của đúng merchant/profile/version/environment. Ghim SHA build và đối chiếu bằng chứng Core trước/sau với bằng chứng cổng theo cùng order/revision/generation/purchaseRef/attempt và merchant ref của lần mua gốc.

| Ca trên Core đã tích hợp | Kết quả bắt buộc |
| --- | --- |
| M2 · Phát lần đầu, gần hạn, profile bị chặn hoặc thay đổi | Đếm riêng số HTTP request theo loại (lệnh, create/PAY, query), số quyền first egress đã cấp, số MoMo create hoặc số VNPAY URL publication từ Core, số bản ghi giao dịch phía cổng và số khoản đã thu thực tế. Đối chiếu với trạng thái lưu và bằng chứng cổng. Chỉ lần hợp lệ có thể phát, không cấp/phát trùng. Chạm mốc B05-Q1 hoặc mất điều kiện profile thì chặn lần phát mới, giữ hạn gốc và xử lý đúng căn cứ chưa gửi hoặc có thể đã gửi. |
| M3 · Exact replay, đổi payload dưới cùng mã, thao tác cạnh tranh và mất phản hồi trước/sau mốc có thể gửi | Giữ thao tác và ref gốc, chặn đổi nội dung dưới cùng mã, không thêm attempt/khoản thu trùng. GET/lookup chỉ đọc, 0 first egress. POST resume chỉ có thể phát lần đầu cùng thao tác khi chứng minh chưa gửi, quyền hiện hành đủ và bản chốt, nguồn, profile, hold, T, suất còn hợp lệ. |
| M3 · Query vắng, lỗi mạng, chưa rõ và kết quả terminal | Khi chưa rõ, giữ ref gốc, chặn generation và khoản thu mới, rồi đối chiếu tác dụng phụ phía cổng. B-05 không gửi lại yêu cầu thu để thử idempotency merchant. B-06 giữ quyền xác minh kết quả cổng theo ref gốc. Chỉ kết luận terminal khi có căn cứ; FR-09 quy định điều kiện mở lại và xác nhận mới. |

Hồ sơ M1–M5 chỉ hoàn tất khi có đủ bằng chứng kiểm sớm, phần M2/M3 tích hợp và M4–M5 của cùng profile. Web và production eligibility kế thừa trạng thái hoàn tất của hồ sơ đó. Kiểm capability production, quyết định activation và quyền mở cấu hình là các điều kiện riêng.

**Hồ sơ bàn giao.** Mỗi ca ghi SHA build, version tài liệu và profile/môi trường, thời điểm (UTC và chuẩn cổng), amount, trạng thái Core trước/sau, outcome đã lọc của cổng, số lần tạo/cấp URL/nghĩa vụ/vé, kỳ vọng, quan sát và phần còn thiếu. Dùng một hồ sơ trên mỗi merchant + profile, phân biệt stub, sandbox và production. Lọc bằng chứng và báo cáo theo DP1–DP4 áp dụng ở mục 5. Giữ đủ định danh thử hoặc liên kết tương quan đã lọc để đối chiếu giữa Core và cổng. R-03 giữ hồ sơ khả năng hoàn khoản nhỏ/nhiều lần, thời gian tiền về và chuyển xử lý ngoại lệ. Ghi blocker cho các nguồn/ca chưa xác minh. Không đổi yêu cầu sản phẩm để tính một ca chưa kiểm là đạt.

## 5. Kiểm chứng quyền riêng tư trong chẩn đoán

Áp dụng NFR-B05-02 và [NFR-PRIV-01](../nfr/privacy-and-audit.md#96-nfr-priv-01---nhật-ký-chẩn-đoán-chỉ-chứa-thông-tin-kỹ-thuật). Ghim SHA, build, config, profile/môi trường, bề mặt và danh sách nơi tạo, bộ đệm, điểm gửi và nơi nhận. Chỉ dùng dữ liệu giả có chuỗi nhận diện cho các trường nhạy cảm. Không ghi lại giá trị nhận diện hoặc gói nhạy cảm vào báo cáo nghiệm thu.

| Ca | Cách kiểm và tiêu chí |
| --- | --- |
| **DP1 · Đường thành công và từ chối** | Chạy xác nhận khoản dương và ZERO, từ chối quyền/nghiệp vụ. Kiểm đầu ra client và Agent theo bề mặt áp dụng. Kiểm log/trace tại nơi tạo, bộ đệm, gói trước khi gửi và nơi nhận. Có 0 credential, token, OTP, merchant secret, raw transaction payload, chữ ký, nội dung chat hoặc PII không cần thiết. Log/trace chỉ chứa trường kỹ thuật trong danh sách cho phép, đủ xác định bước, thời gian và loại lỗi. Giữ đường xác minh bằng chứng Core ở app/BFF theo hợp đồng. |
| **DP2 · Đường lỗi và SDK** | Gây timeout, mất phản hồi và lỗi adapter trên mỗi cổng áp dụng. Kích hoạt các đường tự ghi lỗi của SDK/thư viện, middleware và exporter trong cấu hình dự kiến. Đối chiếu cùng nơi và cùng tiêu chí DP1, kể cả exception, metadata và dữ liệu đệm. ZERO kiểm timeout/lỗi đường nội bộ khi áp dụng. Ghi rõ điểm nào dùng fixture, Core thật, adapter đã đăng ký hay B-06 thật. |
| **DP3 · Thời hạn lưu demo** | Khi dùng diagnostic telemetry demo, tạo log/trace mẫu có mốc kiểm được. Kiểm tự hết hạn/xóa tối đa 7 ngày từ lúc tạo tại nguồn, điểm nhận, bộ đệm và bản sao thuộc phạm vi kiểm soát. Kiểm dữ liệu quá hạn không còn đọc/xuất được theo các đường tương ứng và ghi căn cứ xóa/hết hạn. Nếu chưa chứng minh được ở một nơi áp dụng, giữ thu thập chẩn đoán tắt cho phạm vi đó. |
| **DP4 · Quyền xem/xuất demo** | Khi dùng diagnostic telemetry demo ở mốc portfolio đầu, kiểm chủ dự án được xác thực chỉ xem/xuất trong phạm vi được cấp. Kiểm tài khoản khách, vai trò nghiệp vụ và truy cập không xác thực bị từ chối qua UI/API và đường xuất. |

Chủ Core/B-05 và chủ telemetry ghi hồ sơ Core dùng chung. Chủ từng adapter và B-06 bổ sung hồ sơ cho đường thật của profile. Chủ ZERO/B-06 và từng owner Web/BFF, Mobile/Gateway, executor Buaa/Agent kiểm phần tích hợp và đầu ra thuộc phạm vi mình. Hồ sơ tại PR ghi ca đã chạy, phạm vi, điểm thu/nhận, số vi phạm, trường kỹ thuật quan sát được, kiểm quyền/thời hạn nếu áp dụng và phần chưa đủ chứng cứ. Thiếu bằng chứng thì checkpoint nghiệm thu hoặc phát hành liên quan còn chờ. Trước khi bật thu thập demo cần DP3/DP4 của đúng phạm vi và cấu hình.

Kiểm chẩn đoán riêng với V5 audit nghiệp vụ và H3/H4 purchase history. Hạn 7 ngày chỉ áp cho log/trace chẩn đoán chi tiết của demo. Giữ audit bền và bằng chứng cần để đối soát theo chính sách tương ứng. Đánh giá AI dùng hội thoại mẫu riêng.
