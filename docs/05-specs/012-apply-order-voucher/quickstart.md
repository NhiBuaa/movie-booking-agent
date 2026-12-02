# Quickstart — kiểm chứng B-04 sau triển khai

Hướng dẫn cho phiên kiểm chứng được giao sau khi triển khai. Dùng [hợp đồng B-04](contracts/voucher.md), [mô hình và thứ tự khóa](data-model.md), [spec có các AC](spec.md) và [bộ kiểm B-01](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/quickstart.md). Gate Plan kiểm tài liệu và ví dụ số học. Hành vi runtime cần các đường tích hợp nêu bên dưới.

## Chuẩn bị và lệnh

1. Chốt SHA code tích hợp, ghi phiên bản contracts, topology và kênh được chạy. Dùng worktree kiểm thử, cấu hình Identity/audit, PostgreSQL 16 và dữ liệu riêng. Dùng Testcontainers cho kiểm giao dịch thật. Nếu chạy stack thủ công, theo [thủ tục một stack](../../07-guides/local-auth-and-docker.md) và DB/volume cô lập. Giữ mốc đồng hồ DB UTC, dữ liệu cần thiết và các chốt điều phối cho từng ca cạnh tranh. Dùng hai kết nối/transaction độc lập. Khi kiểm nhiều replica, ghi lại topology đã chạy.
2. Sau khi bộ ca B-04 được nối vào các workspace, chạy theo lockfile và các entry point hiện có của repo. Dùng runner hợp đồng xuyên ngôn ngữ theo B-01/ADR-0014 khi có dữ liệu cho Buaa.

```powershell
npm ci
npm run test:contracts
npm run test:cinema-core
npm test
npm run typecheck
npm run build
```

3. Chạy luồng Web qua `npm run test:e2e --workspace=apps/customer-web` khi fixture nối Core thật cô lập. Kiểm Mobile và Buaa bằng entry point của kênh khi kênh đã nối. Chi tiết seed, selector của runner, test ID và script tải được ghi trong công việc triển khai, cùng SHA bằng chứng. Dùng adapter mô phỏng khi cần kiểm đường bàn giao sớm và gắn nhãn kết quả giả lập. Cổng thật hoặc sandbox chỉ thử khi bước thanh toán được phép và cấu hình đã xác minh.

## Ma trận giá và phân bổ

| Nhóm và dấu vết | Mẫu và số liệu phải đối chiếu |
| --- | --- |
| G01 · AC-01…04, AC-22 · FR-01/02/12 | Đơn chỉ vé, có combo, thêm hai mã, mã sai/hết hạn/chưa hiệu lực/hết lượt/thu hồi/ngoài quyền, lỗi nguồn rồi phục hồi, ưu đãi tự động khi bỏ mã. Cùng hành vi công khai cho mã sai và ngoài quyền; mã chủ biết có lý do phù hợp. Voucher đổi điểm 10.000đ trên phần 8.000đ giảm 8.000đ, không giữ dư. Danh mục đổi điểm cập nhật không hồi tố cài đặt lúc cấp đúng. |
| G02 · AC-05/06/33 · FR-03/04 · B04-Q3 | AC-05 kiểm 110.000đ ở ngưỡng 125.000đ và 115.000đ ở 125.001đ. AC-06 có mã 80.000đ và chỉ trình thêm phương án bỏ mã 70.000đ. AC-33: ngưỡng đơn lấy toàn đơn sau tự động, dòng giữ ưu đãi không tương thích không nhận mã. Khi được áp một phần, thực trả vé/combo 70.000đ/40.000đ và tổng 110.000đ. Chính sách bắt buộc áp cả hai dòng đạt 80.000đ/40.000đ và tổng 120.000đ. Kiểm B-01 nhận cùng phân bổ và khách xác nhận phương án đã chọn. |
| G03 · AC-07…10 · FR-04/05 · B04-Q1/Q2 | Chia 10.000đ thành 3.334/3.333/3.333 cho các dòng đồng giá và 0đ cho dòng ngoài phạm vi. Đảo dòng/nguồn. Sweetbox là giá cả cặp. Thêm ca hai dòng combo bằng nhau dùng thứ tự mã. AC-09: 15.001/15.000, mã 10% trên 101đ ra 9đ với trần 9đ và 10đ với trần 20đ. Mã 0đ không tạo lượt; khi có phương án hợp lệ giảm dương khác vẫn xét theo FR-04. |
| G04 · AC-07/11 · R05 · FR-04/06 | Hai phương án có cùng mã cố định 10.000đ và cùng tổng 120.000đ. Vé 100.000đ, combo 50.000đ. A giảm tự động chung 20.000đ và phải áp cả hai dòng. B giảm tự động 20.000đ chỉ trên vé. Cả hai cho chồng mã. A giảm tự động 13.333/6.667, mã 6.667/3.333, thực trả 80.000/40.000đ. B giảm tự động 20.000/0, mã 6.154/3.846, thực trả 73.846/46.154đ. ID chính sách A đứng trước B theo [D2](research.md#d2--chọn-phương-án-tất-định-và-tính-tiền-chính-xác) nên A thắng. Đảo dữ liệu đầu vào vẫn chọn A. Đổi chính sách trước xác nhận để B thắng dù cùng tổng thì cần xác nhận lại. R-02 dùng đúng thực trả đã mua. |
| G05 · SC-02 · phép tính tổng quát | So phiên bản tính giá với oracle liệt kê đầy đủ trên bộ nhỏ có nhóm, trần, ngưỡng, xung đột và phân bổ 0đ. Với từng lần áp, tổng phân bổ bằng khoản giảm, dòng ngoài phạm vi nhận 0, dòng không âm, trần và giá trị đủ điều kiện không bị vượt. Đảo thứ tự giỏ và tập chính sách giữ nguyên kết quả và dấu nội dung. Kiểm phép trung gian ở miền VND của hợp đồng. |

## Ma trận tranh chấp và phục hồi trên PostgreSQL

Điều phối bằng mốc trước/sau lấy khóa, trước ghi có điều kiện và trước/sau COMMIT. Chặn từng bên theo thứ tự mong muốn rồi cho chạy tiếp. Dùng đồng hồ DB được kiểm soát cho ca đúng hạn. Sau mỗi ca đọc revision/quote, hold/ghế, suất, lượt, liên kết mua, outcome, audit/outbox và tác dụng phụ đã ghi, cả bên thắng lẫn bên thua.

| Nhóm và dấu vết | Thứ tự cần thử và kết quả cần lưu |
| --- | --- |
| C01 · AC-11/12, AC-22 · FR-06/07, B-01/B-03 | Writer đổi bảng giá hoặc công bố chương trình mới trước/sau lệnh tạo/sửa, kể cả tập áp được trước đó rỗng; đổi mốc hiệu lực trong khi chờ. Tổng giống nhưng nội dung/phân bổ đổi phải xác nhận lại. Ca giá/ưu đãi tự động đổi khi đơn chờ chưa sửa giữ đúng giá. Ca combo tắt/đổi nội dung hoặc ca theo B-03 chặn bản cũ trước B-05; nếu khách sửa, báo lại cả đơn và giữ hạn gốc. Lỗi nguồn trả lỗi tạm thời, 0 ghi nghiệp vụ. |
| C02 · AC-13/14 · FR-08 | Hai chủ khác ghế tranh một lượt còn lại, thử từ dữ liệu trống và đảo bên ghi trước. Kiểm sửa giữ cùng mã, mã đích khác nguồn hết lượt, B-08 và dọn hết hạn chậm. Với sửa cùng nguồn, dùng [C02a–C02c](#c02--đổi-mã-và-sức-chứa) để kiểm trạng thái ròng, phạm vi giới hạn, cạnh tranh và replay. Bên thua tạo 0 quyền mới. Khi chưa dọn, tại hoặc sau hạn vẫn không mua bằng lượt cũ. |
| C03 · AC-15 · B01-R6 · FR-08/09 | Hai sửa, sửa vs mua, B-08 vs mua, hai lệnh mua cùng generation với ID khác nhau. Đảo thứ tự Core ghi nhận, chạy dương/0đ. Khi mua thắng, khóa sửa/bỏ và trả ref mua gốc cho lệnh mua cạnh tranh. Khi sửa thắng, bản cũ cần xác nhận lại. Khi bỏ thắng, quyền mua kết thúc. Đổi kênh giữa Web/Mobile/Buaa ở mức tích hợp có bằng chứng. |
| C04 · AC-16/23…26 · FR-09/12 | L-10 thắng trước khi mua thì chặn bản cũ. B-05 thắng thì Q107 hoãn khi đang xử lý/chưa rõ, kể cả 0đ đã mất quyền do hết hạn. Tách ca clock đúng/sau hạn hold và đúng/sau hạn mã sau chờ khóa, thiếu một ghế, và mất phản hồi sau ghi 0đ thành công. B-06 chỉ chốt nếu đủ quyền ở điểm ghi. Lặp trả outcome gốc; 0 payment attempts, gọi cổng hoặc đối soát thu muộn. Khi kết luận không mua, L-10 kiểm lại Q107 trên toàn bộ thao tác gắn đúng voucher theo [C04a–C04c](#c04--q107-khi-nhiều-thao-tác-cùng-gắn-voucher). Mua thành công xử lý sửa sai theo biên Q105, không thu hồi lượt đã dùng theo Q107. |
| C05 · AC-13/15/16/20 · NFR-DUR-01 | Ngắt tiến trình tại ba mốc DUR-01–03: trước ghi bền, sau ghi bền trước trả phản hồi, sau trả thành công. DB vẫn nguyên. Gồm thử lại cùng ID, xử lý kết quả chưa rõ, worker cũ sau khi lease/fence đổi và cleanup cạnh tranh. Không ghi một phần/ghi lặp, không đổi hạn gốc. Đo phục hồi hành trình theo mục tiêu ≤5 phút của bài NFR, giữ đúng điều kiện của bài. |
| C06 · AC-03/20/22 · NFR-SEC-01/02/PRIV-01 | Thu hồi quyền phiên theo biên A-05, sai chủ, voucher không được biết và audit nguồn/đích lỗi. Không phụ thuộc kết quả mã để rò danh tính. Kiểm 0 mã thô trong phản hồi ngoài quyền, audit/chẩn đoán và dữ liệu Buaa. Lỗi đích vẫn lưu audit bền, gửi bù đúng ID/hạn. Lỗi nguồn chặn ghi nhạy cảm mới theo B-01, giữ thứ tự lỗi quyền đã duyệt. |
| C07 · AC-15 và R04 · B-06/R-03 | Khoản dương đã bắt đầu khi hợp lệ, hold hết trong lúc chưa rõ vẫn giữ bàn giao. Khi Core xác minh đã thu nhưng mất quyền ghế, chốt không mua, kết thúc quyền bàn giao cùng bằng chứng thu và đúng một nghĩa vụ hoàn toàn bộ khoản thu. Kiểm callback và worker lặp, 0 phát vé, 0 ghi lượt đã dùng/khôi phục. Mã còn khả dụng hay không theo điều kiện/hạn gốc. Khi dùng harness, kết luận chỉ ở mức biên hợp đồng B-06/R-03. |

### C02 — Đổi mã và sức chứa

| Ca | Điều phối và kết quả cần lưu |
| --- | --- |
| C02a · Cùng nguồn đang kín | Nguồn S giới hạn một lượt. Mã A và B cùng S. Đơn đang sửa giữ lượt cuối bằng A. Xác nhận A → B với B đủ mọi điều kiện. Core chốt revision/phân bổ mới và quyền B, giải phóng A trong cùng commit. S vẫn dùng đúng một lượt. So cùng đơn, ghế, hold và hạn hold gốc. Quyền B dùng mốc sớm hơn của hold gốc và hạn B. |
| C02b · Đối chứng phạm vi | Để kiểm giới hạn riêng, dùng biến thể S có hai lượt đã kín: một lượt B đã dùng và quyền A của đơn đang sửa. Đặt giới hạn riêng của B là một lượt theo mã hoặc theo chủ thể, với lịch sử dùng B thuộc đúng phạm vi đang xét. Đổi A → B giữ mức sử dụng S là hai nhưng đẩy phạm vi riêng lên hai, nên phải từ chối. Thử riêng B không có quyền dùng, hết hiệu lực ở mốc ghi, hoặc thuộc nguồn khác đã kín. Thêm ca A hết hạn hay bị thu hồi độc lập trước mốc ghi rồi đơn khác chiếm lượt trống. Chỉ trừ quyền cũ thực sự được tính trong từng phạm vi. Từ chối giữ đúng revision/phân bổ và quyền A còn hiệu lực. Nếu A đã mất hiệu lực thì không phục hồi. 0 thay đổi quyền của đơn khác. |
| C02c · Cạnh tranh và phục hồi | Cho đơn khác tranh S khi C02a còn giữ khóa và đảo thứ tự lấy khóa. Nếu S luôn kín bởi A hoặc B của đơn sửa, đơn kia không chiếm được lượt ở giữa. Đối chứng C02b có lượt cũ mất độc lập để quan sát trường hợp đơn kia ghi trước. Gây rollback sau khi đã thử đổi quyền nhưng trước commit, xác minh không có ghi rời. Gây mất phản hồi sau commit rồi tra/gửi lại cùng thao tác để thấy đúng một kết quả, đúng một quyền và không gia hạn. |

### C04 — Q107 khi nhiều thao tác cùng gắn voucher

| Ca | Điều phối và kết quả cần lưu |
| --- | --- |
| C04a · Thao tác cũ chưa rõ | Cùng chủ voucher từ điểm sai, voucher còn hạn. Đơn A bắt đầu mua 0đ hợp lệ rồi chưa rõ. Để hold A hết hạn, có và không chạy dọn. Quyền dành A ngừng chiếm hạn mức, liên kết thao tác A vẫn có. Đơn B mới dành lại voucher và bắt đầu hợp lệ, rồi kết luận không mua trước A. Chạy L-10 với quyết định Q104 hợp lệ. Core vẫn hoãn Q107 vì A chưa rõ, 0 thu hồi, 0 thay điểm hoặc tăng hạn. Lặp kiểm trong lúc A chưa rõ cho cùng kết quả hoãn. Sau khi A kết luận không mua, chỉ thực thi nếu mọi thao tác đã dứt khoát và các điều kiện Q107 còn lại đạt. Kiểm đúng một lần thu hồi và điều chỉnh điểm, kể cả mất phản hồi sau commit. |
| C04b · Đảo thứ tự chốt và thu hồi | Đặt chốt điều phối tại khóa nguồn. Cho L-10 lấy khóa trước khi thao tác cuối dứt khoát thì phải hoãn. Cho B-06 hoặc worker phục hồi chốt trước thì truy vấn sau khóa phải thấy kết quả mới, rồi kiểm lại toàn bộ điều kiện. Với biến thể mua thành công hợp lệ, không thực thi Q107 trên voucher đã dùng và giữ bước xử lý Q105 cho L-10. Thử cả B-05 mới thắng trước thu hồi và thu hồi hợp lệ thắng trước B-05. |
| C04c · Phục hồi và phạm vi | Đảo thứ tự kết luận A/B, giữ lần lượt từng thao tác chưa rõ. Worker tiếp quản dùng cùng khóa và fence, còn worker cũ không chốt lại. Thu hồi chỉ xét đúng voucher, có đối chứng thao tác chưa rõ của mã khác cùng nguồn. Mọi biến thể 0đ giữ hạn gốc, 0 payment attempt, 0 gọi cổng và 0 đối soát thu muộn. |

## Hủy và khôi phục

- **H01 · AC-17/18 · FR-10/11.** Hủy một phần dùng thực trả đã chốt, 0 tính lại phần giữ, 0 nghĩa vụ hoàn cho dòng 0đ. Dùng phân bổ voucher 2/1/0đ để phân biệt tập hưởng dương. Đảo thứ tự hai lệnh hủy các dòng hưởng cuối, kể cả cạnh tranh với soát hoặc giao combo. Chỉ khi đủ căn cứ mới xử lý lượt.
- **H02 · AC-19/27…32 · FR-11/12.** Kiểm mã còn hạn và hết hạn trước/sau hủy, gửi đúng hạn rồi xử lý trễ, sự cố đang chiếu giữ lịch sử soát, combo giao đúng còn hưởng mã, Q87 chờ rồi được duyệt đúng phạm vi. Retry sau thay đổi hạn chỉ trả kết quả gốc. Nếu trả lượt gốc, thử một lần dùng lại đồng thời để kiểm sức chứa. Nếu cấp bù, đủ 14 ngày từ mốc cấp thành công, đúng loại/mức/trần và điều kiện hiện hành đã duyệt. Chỉ một kết quả cho mỗi lượt gốc; không tự hoàn điểm cùng voucher.
- R-02/R-07 chỉ phát sinh nghĩa vụ hoàn dương cho phần đủ chính sách. Kiểm tra kết quả hoàn riêng ở R-03, giữ khoảng trống OPEN-03 cho khoản nhỏ và năng lực cổng. [Quyết định hủy](spec.md#quy-tắc-khôi-phục-và-cấp-bù)

## Kênh, NFR và bằng chứng

- **AC-21/SC-05.** Dùng [NFR-ACC-01](../nfr/accessibility.md) và [ma trận kênh B-03](https://github.com/NhiBuaa/movie-booking-agent/blob/1f7687237c82fa265d662ce437f5ec8a2a3832bb/docs/05-specs/011-add-order-combos/quickstart.md) cho báo lỗi mã, focus/thông báo, phân bổ và xác nhận lại. Tách kết quả Web, mobile browser, native iOS/Android và Buaa theo đúng môi trường; chạy đối chứng luồng trực tiếp khi AI lỗi theo NFR-REL-01.
- **NFR-COR-01/DUR-01.** Dùng cấu hình [tải và phục hồi](../nfr/recovery-and-correctness.md) và bộ B-01: tải hỗn hợp 20 phiên, 10 phút × 3 đợt theo mix/ramp đã duyệt, một ghế 20 tài khoản × 10 vòng và các bài lặp/callback của NFR. Ghi riêng p95 đọc ≤1 giây, giữ/lập đơn ≤2 giây, lỗi hệ thống <1% và 0 vi phạm bất biến; báo riêng tỷ lệ từ chối đúng do cạnh tranh. Đo tìm phương án giá và thời gian khóa để định vị chi phí, giữ tách với kết luận bài NFR chính. Chỉ kết luận hiệu năng native/Web theo baseline PERF của kênh.
- **Bằng chứng bàn giao.** Ghi SHA, topology, dữ liệu, mốc thử, câu lệnh, kết quả lưu của từng bên và tác dụng phụ. Phân biệt kết quả tài liệu, hợp đồng giả lập, PostgreSQL thật, kênh thật và cổng. R04/R05 là tình huống kiểm chứng tiếp theo. OPEN-02 còn cần chứng cứ tích hợp và thuật toán, OPEN-03 thuộc phần thu/hoàn.
