# Phase 1 — Hướng dẫn kiểm chứng B-05

**Bản thiết kế** · v0.1.0 · 2026-12-03 · [Plan](plan.md) · [Spec](spec.md) · [Hợp đồng](contracts/order-payment.md)

## 1. Kiểm ở gate tài liệu

Từ gốc worktree đã xác minh, đặt biến đường dẫn rồi kiểm đúng spec và plan:

```powershell
$env:SPECIFY_FEATURE_DIRECTORY = 'docs/05-specs/014-order-payment'
./.specify/scripts/powershell/check-prerequisites.ps1 -Json -RequireSpec
git diff --check 5b494e6a99842522d0ca3f6ebebd14e92c52882d HEAD
```

Kiểm chỉ thêm bộ Phase 0/1 và so blob của Spec/checklists với SHA đã duyệt. Chạy bộ kiểm repo kit ghim theo CI cùng test tương thích bản vá. Kiểm trace AC-01–AC-20, FR-01–FR-12, NFR-B05-01–04, SC-01–SC-06 và Constitution trước/sau thiết kế. Kết quả runtime và merchant cần các bước dưới đây sau khi được cấp quyền thực thi.

## 2. Chuẩn bị lần kiểm thực thi

- Ghim commit, cấu hình, profile giao thức, topology, dữ liệu fixture và đồng hồ UTC. Chuẩn bị PostgreSQL thử cô lập, hai khách riêng, hai kênh/thiết bị, đơn có khoản dương nhỏ/đúng biên/ngoài biên, 0đ có voucher và chỉ có ưu đãi tự động, Sweetbox, suất chờ hủy và lịch giữ có thể điều khiển. Dùng [quy trình một stack](../../07-guides/local-auth-and-docker.md#chỉ-chạy-một-stack-khi-kiểm-thử-thủ-công) nếu cần kiểm thủ công.
- Chạy theo lớp. Fixture/harness B-01/B-06 kiểm giao diện hợp đồng trước khi có upstream. Chứng minh constraint, commit và lỗi đồng thời bằng PostgreSQL thật, mô phỏng đối tác có kiểm soát. Sau đó chạy Web/Mobile và app/BFF Buaa, rồi sandbox riêng mỗi merchant. Ghi rõ lớp và phần chưa nối.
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
| **V1 Quyền, bản chốt, tiền và cổng** | Kiểm chủ khác, phiên thu hồi/không xác minh, email chưa xác minh, đang chờ đóng, cùng tổng khác revision, client sửa số, nguồn combo/voucher mất hiệu lực. Đối chiếu số nguyên VND, phân bổ và số tác dụng phụ ở hai profile. So một kênh hỗ trợ, không kênh và capability chưa xác minh. Chỉ nhánh hợp lệ có đúng một lần bắt đầu. | AC-01–AC-04, AC-14 · FR-01/02/04/11 · SC-01/04 · NFR-B05-02/03 |
| **V2 Mốc giờ và tranh chấp** | Đảo thứ tự B-01 sửa, B-08 bỏ và B-05 cả hai nhánh, có ca tổng bằng nhau, hai mã/kênh và hai tiến trình. Đo trước/đúng/sau hold và T, lúc suất chuyển/hủy/mở lại. Lấy mốc sau chờ khóa. Kết quả lệnh thắng, revision, allocation, voucher và hạn phải khớp. Kiểm hai writer dùng cùng hàng rào, lệnh thua không tự áp lại. | AC-05/09/12/13 · FR-03/06/08/09 · SC-01/03 · NFR-B05-01 |
| **V3 B05-Q1 và phục hồi khoản dương** | Dừng lần lượt trước admission, sau commit PREPARED, trước cấp egress, sau cấp egress nhưng trước/sau transport cục bộ, sau khi cổng có thể nhận, sau phản hồi cổng và sau khi B-06 đã kết luận. Thao tác chắc chắn chưa gửi tại đúng/sau T hoặc hạn, hay suất dừng, có 0 request/0 URL lần đầu. Buộc transport trì hoãn và chạy đối thủ cập nhật suất để chứng minh thứ tự handoff. Với trường hợp chưa rõ, lookup vắng mặt hoặc mất lease không cấp quyền mới. Replay có ref gốc kể cả khi record lệnh đã dọn. Đọc B-06 khi quay về, kể cả kết quả sau mất quyền ghế. | AC-09–AC-11, AC-13 · FR-06/07/09/10 · SC-03/04 · NFR-B05-01 |
| **V4 Nhánh 0đ** | Chỉ xem tổng, xác nhận hợp lệ, lặp/chéo kênh, mất phản hồi trước/sau B-06, hết hold hoặc voucher tại lần chốt, mất một ghế trong cặp, và ca chỉ ưu đãi tự động. Đếm 1 yêu cầu nội bộ hữu hiệu khi đủ điều kiện, 0 bổ sung, 0 attempt/gọi cổng/đối soát khoản thu. Chỉ chốt hợp lệ theo B-06. Dùng B-06 thật ở checkpoint liên thông. | AC-06–AC-09 · FR-05/06/10 · SC-02 · NFR-B05-01 |
| **V5 Audit nguồn và collector** | Lỗi mất collector, lỗi lưu bền tại Core, mất phản hồi sau commit và restart. Chạy cả khoản dương và 0đ. Lỗi collector còn audit nguồn thì có một thao tác. Lỗi nguồn thì 0 thao tác mới và không có lần xuất URL/create chưa được audit. Sai quyền giữ từ chối đúng. Cho kết quả khoản dương đã xảy ra tới trong lúc lỗi nguồn, cả chưa xác minh/còn quyền/mất quyền, rồi chuyển lại audit; đối chiếu event IDs, thời gian/hạn gốc, outcome, vé và nghĩa vụ đúng một lần theo downstream. | AC-15–AC-17 · NFR-B05-02/04 · SC-05 · AUD-03 |
| **V6 Voucher và Q107** | Chạy thu hồi trước và admission trước với hai nhánh; so mọi thao tác liên quan exact voucherId, kể cả hết hold, dọn reservation, nhiều generation, nguồn khác làm đối chứng. Kiểm thất bại, đã mua, còn thao tác khác mở, hết voucher/hết hold tại B-06 và trường hợp đúng lượt gốc so với cấp bù ID khác. L-10 giữ quyền. Khoản dương bảo toàn lượt bàn giao. 0đ không kéo dài quyền. | AC-07/18–20 · FR-05/08/12 · SC-06 · NFR-B05-01 |
| **V7 Bề mặt kênh và kết quả** | Mở/quay về khi cổng báo thành công, thất bại, hoặc không có tín hiệu, xoay phiên/chuyển thiết bị, Buaa timeout. Đọc trạng thái Core có thẩm quyền, giữ TTL gốc và cách đọc thời hạn/trạng thái không chỉ dựa màu. Chặn sai chủ và bằng chứng giả lập/thiếu chữ ký, kiểm keyboard/focus ở Web và trợ năng native. | AC-03/08/09/11/14 · FR-01/07/10/11 · SC-04 · NFR-B05-02/03 |

Yêu cầu 0 vi phạm bất biến ở từng nhóm. Chạy bài restart ≤ 5 phút trong điều kiện NFR-DUR-01: ngắt tiến trình đã định danh, giữ DB/phụ thuộc và build sẵn sàng, đo Core và đường đặt vé trực tiếp/xem đơn-vé hoạt động lại cũng như trạng thái thực. Không áp mốc này cho kết quả đối tác. Tái dùng NFR-COR-01 cho bài tranh chấp/lặp. Chạy ba nhóm retry/callback đã duyệt, mỗi nhóm 10 vòng, khi các điểm nối tương ứng có thật. Với bài tải Booking hỗn hợp dùng 3 đợt, 20 phiên (16 duyệt/4 đặt), ramp 60 giây và steady 10 phút, nghỉ 2 giây giữa thao tác người dùng. Đo theo loại thao tác và đợt, tối thiểu 100 mẫu thành công đúng nghiệp vụ cho mỗi loại cần nghiệm thu trong steady. Ngưỡng p95 đọc ≤ 1 giây, giữ/lập đơn ≤ 2 giây và lỗi hệ thống < 1% giữ đúng phạm vi đã duyệt. Số đo khởi tạo/đối soát B-05 ghi riêng. Đo theo kênh áp dụng NFR-PERF-01/02 và tách thời gian cổng. Chưa đặt SLA thanh toán riêng. Ghi status trước/sau, phép đo tác dụng phụ và trạng thái lưu. Chỉ kết luận nhiều replica nếu đã chạy topology đó.

## 4. Kiểm chứng merchant và sandbox theo OPEN-03

**Điều kiện chạy.** Chủ tích hợp có quyền dùng sandbox của mỗi merchant, profile và tài khoản thử riêng, endpoint return/IPN được cấu hình cho sandbox, fixture VND và thời hạn kiểm soát được, cách đếm create/URL xuất ra và khoản thu. Dùng tiền/bằng chứng thử. Profile/capability production cần bằng chứng riêng và quyết định mở theo môi trường. Giữ credential, checksum, URL nhạy cảm và dữ liệu cá nhân ngoài repo, báo cáo và fixture. Không truy vấn thật chỉ để tạo bằng chứng cho gate tài liệu.

| Mã | Dữ liệu và phép thử | Chứng cứ để chấp nhận |
| --- | --- | --- |
| **M1 Nguồn và số VND** | Hai merchant kiểm riêng từng nguồn/rail trong profile. Dùng dưới/tại/trên min và max, khoản dương nhỏ, thêm các giá trị sát biên và khác đơn vị. Với VNPAY kiểm ×100 đúng một lần và giới hạn trường, với MoMo kiểm số nguyên VND và profile wallet. Thử nguồn không khả dụng và lựa chọn nguồn phía cổng. | Xác nhận chính thức theo merchant/version, số hiển thị/thu/tra cứu khớp nguyên VND, source không hỗ trợ được loại khỏi các lựa chọn có thể thu. Nếu không giới hạn được các nguồn ở cổng và chưa kiểm tất cả, profile không đạt cho số tiền đó. |
| **M2 Create, PAY và chỉ dẫn** | MoMo kiểm request/response theo vector chính thức và sai chữ ký/ref/amount, payUrl, tùy chọn QR/deeplink nếu được cấp. VNPAY kiểm canonical PAY, timezone/expiry, tham số lặp, Unicode/space/`+`/`%`, empty/null, liên kết hai tab/thiết bị và ref dùng lại. Dùng biến thể giữ gốc sắp hết và profile chặn. | Chỉ dẫn đã xác minh, theo allowlist và bí mật ở Core. Số lần cấp quyền xuất không trùng. Bằng chứng tuổi hiệu lực/minimum, round/truncate timestamp, độ lệch cổng và giới hạn số tiền thực của profile được ghi rõ. Hết quyền ghế giữ quy trình thu muộn của B-06. Không tự gia tăng thời hạn Core để phù hợp cổng. |
| **M3 Mất kết nối và chống thu trùng** | MoMo thử timeout trước/sau khi cổng nhận, lặp cùng ref/payload và khác payload, giới hạn thời gian cho requestId trong bài sandbox có kiểm soát. VNPAY thử mở/refresh nhiều lần cùng TxnRef kể cả mất response, hết expiry, status tra trước/sau. Lặp query read riêng. B-05 thật giữ quy tắc không gửi lại khi khả năng đã gửi. | Provider count và trạng thái Core đối chiếu cùng ref. Bảng mapping kèm căn cứ có thể tra lại và điều kiện kết luận không thể thu tiếp. Một lần query “không tìm thấy”, lỗi mạng hay client return không đủ cấp lần mới. Khi không xác nhận được terminal, giữ chưa rõ và đưa về quy trình vận hành/B-06. |
| **M4 Handoff kết quả** | B-06 cùng kiểm IPN/QueryDr/query với duplicate, out-of-order, tới muộn, sai merchant/ref/amount/currency/kết quả, hỏng ghi và recovery. Với redirect mô phỏng cả dấu hiệu thành công sai. Dùng test fixture B-06 trước, sandbox thật sau khi chốt contract. | Bằng chứng signature/status theo profile, ACK đúng từng cổng và độ bền theo hợp đồng B-06. Chỉ B-06 xác minh/tạo vé. Khoản thu muộn đã xác minh sau mất ghế sang R-03 đúng khoản và ref; không gọi hoàn từ B-05. |
| **M5 Điều kiện mở/tắt** | Kiểm scope môi trường, quyền tạo/query, profile tắt hoặc đổi version giữa việc bắt đầu và lần gửi. Thử chính sách còn lookup/query ref cũ sau khi tắt, và đối chứng 0đ khi cả hai cổng tắt. Xác minh ảnh hưởng expiry thực của cổng đến ca Q1, Q47 và BR-06. | Ghi profile/version, phạm vi hỗ trợ, test IDs đã lọc và thông tin người sở hữu chứng cứ. Thiếu evidence hoặc mốc egress không chứng minh được thì chỉ giữ profile ở trạng thái khóa. Nếu giải pháp đòi đổi hành vi đã duyệt, trình chủ sản phẩm. |

**Hồ sơ bàn giao.** Mỗi ca ghi SHA build, version tài liệu và profile/môi trường, thời điểm (UTC và chuẩn cổng), amount, trạng thái Core trước/sau, outcome đã lọc của cổng, số lần tạo/cấp URL/nghĩa vụ/vé, kỳ vọng, quan sát và phần còn thiếu. Dùng một hồ sơ trên mỗi merchant + profile, phân biệt stub, sandbox và production. R-03 giữ hồ sơ khả năng hoàn khoản nhỏ/nhiều lần, thời gian tiền về và chuyển xử lý ngoại lệ. Ghi blocker cho các nguồn/ca chưa xác minh. Không đổi yêu cầu sản phẩm để tính một ca chưa kiểm là đạt.
