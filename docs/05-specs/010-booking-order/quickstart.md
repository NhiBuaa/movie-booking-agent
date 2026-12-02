# Quickstart — kiểm chứng B-01 sau triển khai

Tài liệu hướng dẫn chạy ở mốc đã có mã/phê duyệt kiểm chứng. Phase Plan chỉ so hợp đồng và tài liệu. Dùng DB, volume, tài khoản và ID test riêng. Khi chạy thử thủ công, chọn một stack theo [hướng dẫn Compose](../../07-guides/local-auth-and-docker.md), khóa các đường provider thật ngoài phạm vi bài kiểm. Công bố SHA, topology, phiên bản runtime, kế hoạch fixture, môi trường support và kết quả từng kênh.

## Chuẩn bị và lệnh

1. Chọn checkout triển khai được giao, Node/npm theo `package.json`, Docker cho Testcontainers PostgreSQL/Redis, Playwright cho Web và k6 nếu chạy tải. Dùng schema Core áp từ lịch sử migration, cấu hình Identity test và nguồn audit cô lập. Theo hướng dẫn repo cài từ lockfile trên worktree phục vụ chạy thử.
2. Chạy kiểm hợp đồng và Core trước. Trên nền có A-05, các npm entry point sau đã hiện hữu. Khi B-01 được viết chúng phải bao gồm bộ ca mới. Dùng tooling riêng của service cho Pydantic và native sau khi đường tích hợp đã có.

```powershell
npm ci
npm run test:contracts
npm run test:identity
npm run test:cinema-core
npm test
npm run typecheck
npm run build
```

3. Chạy Web E2E bằng `npm run test:e2e --workspace=apps/customer-web` sau khi test target dùng Core thật cô lập. Gắn browsers và kịch bản tới fixture đã định, chọn test theo phạm vi. Entry point/tệp mới cho k6 và Mobile được ghi ở bước triển khai. Dữ liệu kết quả từ harness B-05/B-06 chỉ dùng cho kiểm ranh giới B-01. Báo riêng nghiệm thu B-05/B-06, callback và cổng.

## Bộ kiểm và kết quả cần quan sát

| Nhóm truy vết | Dữ liệu/thao tác | Kết quả/điều kiện đạt |
| --- | --- | --- |
| AC-01–04, AC-07, AC-13/15/17/23/24 · FR-02–05/10/13 | Hai phòng khác nhau, có phòng >64 ghế, ghế hỏng/sai suất, cặp Sweetbox. Kiểm mốc T−5, 0/7/6 ghế, đúng T, đúng hạn hoặc bị treo khóa tới sau hạn. Xác nhận nháp sau A-02, thử suất chờ hủy và khi bác đề nghị. | Ranh giới đóng bán/khởi tạo mua tính theo giờ Core. 0 giữ một phần hoặc thời hạn bị đặt lại. Xác nhận cũ sai nội dung bị từ chối, bản chụp điều kiện đúng với khách đã xác nhận. Hold đã có giữ hạn gốc. |
| AC-05/16/26/31 · FR-06/12/15 · NFR-COR-01/DUR-01/REL-01 | Gửi đồng thời cùng mã, khác payload, chủ khác, mất phản hồi sau commit và kết quả từ chối. Giết Core trước commit, sau commit trước phản hồi, sau phản hồi. Restart giữ nguyên DB. Tách lỗi Agent khỏi lỗi Core. | Tra outcome theo quyền. Cùng key không phát sinh tác dụng phụ. Kiểm **10 vòng độc lập** gửi lại cùng thao tác và **10 vòng độc lập** mất phản hồi đã commit theo NFR-COR-01. Nhóm callback 10 vòng thuộc B-05/B-06. Các ca DUR-01–03 phục hồi ≤5 phút ở biên đã duyệt, 0 trạng thái mất/nhân đôi hoặc TTL tăng. Luồng trực tiếp vẫn hoạt động nếu chỉ Agent lỗi. |
| AC-06/14/25 · FR-01 · NFR-SEC-01/02, PRIV-01 | Cổng A-02, SID/epoch, quyền sai chủ, tài khoản chờ đóng. Race thu hồi trước/sau commit ở handler thật. Giả lỗi đích audit sau commit, rồi lỗi ghi audit nguồn trong giao dịch. | Các đường bị chặn có 0 tác dụng phụ. Thu hồi không đảo ghi đã hợp lệ. Hết quyền nhận 401/403 hay suy giảm 503 đúng hợp đồng. Audit đủ 5 nhóm, phục hồi đích theo định danh gốc. Audit nguồn không bền chặn lệnh ghi mới. Không lộ mã voucher hoặc credentials vào chẩn đoán/audit. |
| AC-08–12/18–21/27 · FR-07–09/14/15 | Đơn vé, combo ngoài phạm vi, coupon sai/khác chủ, mốc đổi/thu hồi và lượt cuối. Phân bổ 30.000đ trên vé 100.000đ + combo 50.000đ, làm tròn đồng hạng, mã phần trăm/trần và ngưỡng sau tự động. Kiểm thêm vector D02 và đảo thứ tự input. | 20.000đ/10.000đ. AC-10 giữ 3.334đ/3.333đ/3.333đ theo khóa đã chốt. Giá cả cặp, hai ghế. AC-20 và AC-27 đúng theo spec. Bộ mã có ngưỡng giữ phương án dùng mã hợp lệ lợi nhất, phía bỏ mã chỉ là lựa chọn. B-01 không thanh toán/phát vé/cấp quyền/điểm/thông báo. |
| AC-30–31 · FR-13–15 | Hai đơn tranh voucher mới trên thao tác sửa, lượt cũ còn hoặc mất hiệu lực, retry cả khi thắng và bị từ chối. | Đọc version/tổng, từng dòng, lượt cũ/mới, outcome và hold đồng thời. Nếu thua, giữ chính xác version cũ và lượt cũ còn hiệu lực. Không khôi phục lượt mất độc lập. |
| AC-22/28/29/32–36 · FR-11/16 | Hai mã cho sửa vs mua, bỏ vs mua, hai sửa, hai mua. Đảo thứ tự Core ghi nhận và cặp Web/Mobile, Web/Buaa, Mobile/Buaa. Test cùng tổng khác nội dung, replay thế hệ mua cũ sau terminal, và nhánh 0đ với hold hết hạn hoặc mất phản hồi. | Cả hai thứ tự đúng theo ma trận spec. Lệnh mua sau chỉ tra kết quả đang có. Chỉ mua đúng phiên bản/tổng/nhánh khách đã xác nhận. 0đ có 0 payment attempt và không gọi cổng, vẫn kiểm đúng hạn ở bước ghi. Chỉ báo đạt đa kênh khi đã có các kênh thật. |
| SC-02/05 · NFR-COR-01 | 20 khách tranh một ghế ×10, hai tập giao nhau ×10, và cùng khách trên 2 lệnh. Tải hỗn hợp 3 đợt độc lập, 20 VU (16 duyệt/4 đặt), ramp 60s, steady 10 phút, nghỉ 2s giữa thao tác, timeout generator 10s. Dùng ≥100 thành công nghiệp vụ/thao tác/đợt. Nếu thiếu mẫu, không gọi kết quả đạt. | 0 vi phạm bất biến. Phân nhóm từ chối nghiệp vụ đúng. p95 nearest rank trên mọi phản hồi thành công đúng trong pha ổn định, ngưỡng đọc ≤1s và tạo hold/lập đơn ≤2s. Lỗi hệ thống <1% theo thao tác và cả bài. B-01 chỉ báo phần hành trình của mình trước khi nối B-05/B-06. |
| SC-06 · NFR-PERF-01/02 và ACC-01 | Thử Web desktop/mobile và bàn phím/trình đọc màn hình. Với Mobile, VoiceOver và TalkBack, tách thiết bị thật với emulator. Kiểm tỷ lệ hoàn thành, từng trạng thái focus, đọc hold và thông báo lỗi ngoài màu. | Web p75 LCP ≤2,5s, INP ≤200ms, CLS ≤0,1. Native ≥95% mở thường dùng được ≤5s. Ghi rõ khoảng trống Android thật. WCAG 2.2 AA, 320 CSS px, 200% cỡ chữ, vùng chạm Web 44×44 CSS px. |
| Migration/cutover · D06/M1–M4 | Chạy schema trên DB trống và DB có 0004. Ngắt ở giữa, khởi động lại và tái chạy. Thử ngắt Core/Redis/CDC, xem toàn bộ kênh thật trong khi demo cùng tồn tại. | Không thay đổi dữ liệu revocation/không có schema nửa chừng. Bật/tắt đường Core đúng cấu hình, 0 trạng thái mock trong luồng Core. Dữ liệu thật và trạng thái đối soát giữ được khi tắt ghi. |

Nguồn đo [NFR giao dịch/phục hồi](../nfr/recovery-and-correctness.md), [Web/Mobile](../nfr/performance.md), [trợ năng](../nfr/accessibility.md), [audit](../nfr/privacy-and-audit.md). Đối chiếu [hợp đồng](contracts/booking.md) và [mô hình](data-model.md) cho đầu vào/đầu ra. Bài nghiệm thu chỉ dùng stub ở ranh giới được đánh dấu và ghi đúng phần bằng chứng đã thu.
