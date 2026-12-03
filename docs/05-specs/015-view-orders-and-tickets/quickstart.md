# Kiểm chứng B-07 — Quickstart

**Áp dụng** Sau khi có quyền triển khai và đủ điều kiện bên dưới. [Spec v0.2](spec.md) quy định AC và SC. [Plan](plan.md), [hợp đồng](contracts/customer-booking-reads.md) và [mô hình dữ liệu](data-model.md) quy định cách đối chiếu. Ở Plan Gate, chỉ thực hiện kiểm tài liệu.

## Chuẩn bị

1. Ghim SHA kiểm, phiên bản contract/schema, Core, Identity và Web/Mobile Gateway, build Web và hai app native, thiết bị/OS, máy quét, nguồn thời gian và cấu hình. Dùng Node theo package engines và cơ chế auth thật của môi trường thử. Chạy các lệnh từ gốc repo. Chỉ dùng DB/test fixtures cô lập và tuân thủ [quy trình một stack](../../07-guides/local-auth-and-docker.md#chỉ-chạy-một-stack-khi-kiểm-thử-thủ-công).
2. Chuẩn bị hai khách và tài khoản chờ đóng, ít nhất hai rạp với suất/phòng khác nhau. Ghim tập đơn nhiều trang có thời điểm tạo trùng, một insert commit muộn cùng thời điểm, quyền sai chủ, lịch sử trống, B-05 có tiền và 0đ, vé đã phát, từng trạng thái ghế/combo/hoàn và ca qua 0 giờ. Dùng dữ liệu thử có kết quả mong đợi từ Core. Các fixture chỉ hỗ trợ kiểm thành phần, provider trả trạng thái có thẩm quyền và scanner mới dùng cho nghiệm thu tích hợp.
3. Trước kiểm Web/Native end-to-end, B-01/B-06 cung cấp đọc đúng chủ và bằng chứng thật. Kiểm nguồn B-09/O-01/O-04/O-05/R-04 ở các bài cần trạng thái tương ứng. Mobile cần nền native/Gateway, phiên khách, MMKV/SecureStore đã kiểm tương thích và iOS/Android device builds; Organizer hoặc máy quét rạp phải đọc QR và kiểm qua Core online. Nếu nền hoặc provider thiếu, đánh dấu ca tích hợp bị chặn và báo riêng kết quả contract/fixture. Chỉ kiểm ngoài bằng stub/sandbox được phép cho ca tương ứng.

## Lệnh kiểm tra

Các script nền hiện có cho giai đoạn triển khai:

```powershell
npm run test:contracts
npm run test:cinema-core
npm test
npm run typecheck
npm run test:e2e --workspace=apps/customer-web
```

Gắn các ca B-07 vào bộ tương ứng khi triển khai. Chạy Core integration với PostgreSQL cô lập, không tách ca kiểm quyền khỏi điểm kiểm Identity/Core. Không coi bộ test chung hiện tại là bao phủ B-07. Native dùng hai build phát triển qua toolchain đã duyệt sau khi nền sẵn sàng. Khi chưa có Android thật, kết quả emulator chỉ chứng minh chức năng/chẩn đoán trong môi trường đó. Bằng chứng thiết bị thật vẫn còn thiếu.

## Ma trận kiểm hành vi

| AC/SC | Thực hiện và kết quả cần thấy |
| --- | --- |
| AC-01, AC-04 · SC-001 | So danh sách toàn bộ của A và B với trạng thái Core đã xác lập. Mở trang đầu, thêm đơn mới/commit muộn, tải tới hết, retry trang kế, dùng cursor cùng hoặc đổi chủ, làm mới và thử tải cùng thời điểm. Tập cũ không bỏ/lặp, tập mới có đơn mới, thứ tự tie ổn định. Đơn không còn quyền không xuất hiện. Xác minh lỗi/đang tải khác kết quả trống sau 200. |
| AC-02, AC-03, AC-04 · SC-001 | Thử truy cập thẳng detail và QR, kể cả qua URL cũ, không phiên, phiên hết, sai chủ, ID vắng, cursor sai chủ, chỉ cầm QR, thu hồi đã nhận và Identity suy giảm. Kiểm cả HTTP và dữ liệu/headers/cache. Hai 404 tương đương. Đối chứng 200 đúng chủ và đơn cũ của khách chờ đóng. Kiểm giới hạn ghi trên đường B-01 giữ nguyên. |
| AC-05, AC-06 · SC-002 | Đọc đơn chờ, đang thu, chưa rõ và hết hold khi tiền chưa rõ, lỗi dứt khoát, thu muộn, 0đ chưa rõ, 0đ phát hành, có tiền phát hành. Gửi phản hồi ký thiếu/sai/trái đơn qua bề mặt kiểm hợp đồng. Đối chiếu đúng timestamp/tiền/trạng thái. Chỉ thấy QR có đủ chứng cứ và quyền theo Core. Kiểm thao tác đọc không sinh thanh toán/phát hành/ghi soát. |
| AC-07, AC-08, AC-14 · SC-002, SC-004 | Dùng đơn hỗn hợp A đã soát, B đã hủy, C còn quyền, ca hủy suất sau khi soát, Sweetbox và phần tiền giữ lại. Đi qua năm tổ hợp AC-14 gồm chỉ còn combo sau khi đã soát hết ghế và ca qua nửa đêm. Dùng QR với Organizer online đúng quyền, thử quét/giao lặp rồi đối chiếu Core. So tiền hoàn đang chờ/0đ/chưa xác định/hoàn đã xác nhận. Giữ kết quả soát và tiến độ hoàn độc lập. |
| AC-09, AC-13, AC-16 · SC-003 | Làm Core gián đoạn trước và sau đọc đúng chủ. Web chỉ hiện trạng thái cũ có mốc hoặc gián đoạn, tắt QR cũ. Mobile chỉ dùng bản lưu đủ điều kiện. Tái kết nối và đối chiếu trạng thái thu/ghế/combo/hoàn mới. Cố tình trả lượt đọc cũ sau lượt mới trên cùng phiên/đơn ở list/detail/QR. Kiểm cả hết ca theo giờ và hold hết không cần ghi mới. Đọc cũ không đổi UI, snapshot hay dấu vô hiệu sau khởi động lại. |
| AC-10, AC-11, AC-17 · SC-004 | Lưu chủ động trên iOS và Android. Kiểm xem lại ở chế độ máy bay sau khi kill/reopen, thiết bị còn khóa rồi được mở, phiên idle 30 phút và tuổi 24 giờ đã hết. Kiểm trước/tại/sau hạn +24 giờ, ca combo muộn hơn và +48 giờ dự phòng khi quyền combo còn mà mốc ca thiếu. Kiểm hỏng bản/khóa, rollback đồng hồ đã phát hiện, restore/reinstall kể cả khóa iOS còn tồn tại. Bản đủ điều kiện mở không cần bước xác minh riêng. Bản bị chặn hướng dẫn lấy lại online. |
| AC-12, AC-13 · SC-004 | Đăng xuất/đổi A→B→A khi online và offline với fetch/ghi đang chờ. Thử Back, đưa app về trước màn hình, mở lại, dừng tiến trình trong lúc xóa, nhận thu hồi đã xác nhận và mất quyền một đơn. Kiểm QR không xuất hiện, khóa và bản lưu tài khoản cũ đã xóa đối với 4A. Một lần đọc mạng lỗi không biến thành thu hồi. Xác thực lại đúng chủ và lưu lại chủ động làm ca đối chứng. |
| AC-15 · SC-002 | Tạo kết quả đổi ghế một phần thành công/thất bại/chưa rõ từ Core. Ghi đúng quyền ghế hiện hành, không đổi nhãn sang hủy, giữ số tiền/ưu đãi/combo/điểm theo BR-19 và quyền ghế ngoài tập đổi. Đọc lại sau reconnect rồi kiểm bản lưu được cập nhật hoặc vô hiệu theo QR Core trả. |
| SC-005 | Kiểm S20/S16 theo [DESIGN.md](../../../DESIGN.md), WCAG 2.2 AA và [NFR-ACC-01](../nfr/accessibility.md). Bao phủ màn hình tải/trống/lỗi/chưa rõ/bản lưu và quyền hỗn hợp. Web reflow 320 CSS px và tăng chữ 200%, bàn phím/focus, tương phản, giảm chuyển động. Native kiểm VoiceOver/TalkBack, cỡ chữ, nhãn trạng thái, điều hướng và chạm. Ghi ảnh render theo kích thước, hành động hoàn thành và lỗi quan sát được. |
| AC-18 · SC-007 | Dùng QR Core cấp cho fixture thực thi, đọc bằng máy quét rạp trên Web, iOS/Android online và Mobile mở bản lưu offline. So mã giải được với QR Core cấp và ghi kết quả quyết định cho phép/từ chối theo từng quyền riêng. Kiểm tương phản/hình dạng và mã đã lưu cũ. Chỉ điện thoại khách offline. |
| SC-008 | Cô lập sự cố Buaa khi đường khách và Core khỏe. Các hành trình trực tiếp vẫn đọc đúng chủ và trạng thái. Kiểm trace cho thấy luồng B-07 không phụ thuộc Agent. |

## Benchmark Core cho SC-006

- Giữ [NFR-COR-01](../nfr/recovery-and-correctness.md#915-nfr-cor-01---tính-đúng-đắn-giao-dịch-khi-tranh-chấp-và-xử-lý-lặp). Ba đợt độc lập, tăng tải 60 giây tới 20 phiên, duy trì 10 phút ổn định. 16 phiên duyệt thông tin và 4 phiên đặt vé với nhịp nghỉ nghiệp vụ 2 giây. Dữ liệu phân tán, không dùng tiền/cổng thật. Giữ bài tranh chấp riêng.
- Nhóm 16 giữ hành trình khám phá. Trong nhóm 4, ở bước xem đơn/vé sau khi thao tác mua đã có kết quả, đọc lịch sử thật bằng endpoint list rồi mở chi tiết đơn vừa tra. Gắn nhãn từng thao tác `history` và `customer-detail`. Đo riêng lượt tải trang đầu/trang tiếp theo để chẩn đoán độ dài lịch sử. QR thực hiện theo hành trình chọn xuất trình và báo riêng, không gộp vào chỉ số hai thao tác SC-006. Giữ ghi hold/đơn và các lượt tra kết quả theo workload đã duyệt. Chuẩn bị manifest tài khoản, chu kỳ và bộ dữ liệu trước chạy. Thiếu mẫu thì báo thiếu bằng chứng theo NFR, không bù bằng polling, tăng thời lượng hoặc gộp đợt.
- Tính từ bắt đầu gửi đến nhận đủ phản hồi và kiểm đúng kết quả API Core. Mỗi đợt và thao tác cần tối thiểu 100 thành công đúng ở pha ổn định. Dùng mọi mẫu thành công đúng và p95 nearest rank tại vị trí làm tròn lên của `0,95 × N`, ngưỡng ≤ 1 giây cho hai thao tác. Tỷ lệ lỗi hệ thống < 1% từng loại thao tác và toàn bài theo từng đợt. Phân nhóm lỗi, từ chối đúng và HTTP 2xx nhưng kết quả sai theo NFR. Tổng timeout máy tạo tải 10 giây và truy dấu attempt qua biên cuối pha. Báo quyền và bất biến nghiệp vụ cùng số đo. Thời gian hiển thị Web/Native đo riêng khi cần, ngoài mẫu API.

## Bằng chứng cần bàn giao

Ghi đầu lệnh, kết quả, môi trường, manifest dữ liệu, SHA, thời gian, các điều kiện bị chặn và bước tái hiện. Tách bằng chứng contract, Core thật, mô phỏng môi trường lỗi, Web/Native thật, trợ năng, máy quét và hiệu năng. Với kiểm dữ liệu riêng, lưu kết quả sau khi đã loại mã QR, credential, con trỏ và hồ sơ khách. Giữ ảnh/screen recording khi cần đối chiếu S20/S16. Dừng bài kiểm khi phát hiện vi phạm quyền, dữ liệu sai hoặc hết khả năng cô lập môi trường.
