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
| AC-01, AC-04 · SC-001 | So toàn bộ lịch sử của A và B với Core. Mở trang đầu, thêm đơn mới/commit muộn, tải tới hết, thử lại, thử cursor cùng/khác chủ và làm mới. Tập cũ không bỏ/lặp, tập mới có đơn mới và thứ tự đồng hạng ổn định. Đơn mất quyền không xuất hiện. Kiểm tải/lỗi khác kết quả trống sau 200. Trên Web (S20) và Mobile (điều hướng tương đương), mở đúng đơn từ lịch sử và so suất/rạp/ghế/tổng tiền thực tế trên màn hình với Core. C2 chỉ đối chiếu lát cắt History/Detail kỹ thuật. T039/C6 chốt hành trình mở chi tiết trên hai kênh sau khi có màn hình Mobile của T023. |
| AC-02, AC-03, AC-04 · SC-001 | Thử truy cập thẳng detail và QR, kể cả qua URL cũ, không phiên, phiên hết, sai chủ, ID vắng, cursor sai chủ, chỉ cầm QR, thu hồi đã nhận và Identity suy giảm. Kiểm cả HTTP và dữ liệu/headers/cache. Hai 404 tương đương. Đối chứng chủ chờ đóng xem đơn cũ, QR đủ quyền và khoản hoàn. Dùng phiên hợp lệ và Core thật, đối chiếu người chỉ cầm QR có thể xuất trình ở rạp nhưng bị chặn đọc đơn. Giữ giới hạn ghi của B-01. Dùng điều kiện theo từng ca ở T035/C5 và T039/C6 trong [Tasks](tasks.md#checkpoint-và-cấp-bằng-chứng). |
| AC-05, AC-06 · SC-002 | Đọc đơn chờ, đang thu, chưa rõ, hết hold khi tiền chưa rõ, lỗi dứt khoát, thu muộn, 0đ chưa rõ và có tiền/0đ đã phát hành. Đối chiếu nhãn độc lập cho chờ, đang xử lý và chưa rõ trên hai kênh. Với lần thu thất bại dứt khoát nhưng Core còn xác nhận quyền tiếp tục đơn, UI thể hiện đồng thời hai kết quả. Không tự chuyển sang hủy, mất quyền hoặc cấp QR từ kết quả tiền. Thử proof thiếu/sai/trái đơn ở biên kiểm hợp đồng. Chỉ trình QR khi đủ chứng cứ và quyền theo Core. Kiểm đọc không sinh giao dịch thanh toán/phát hành/ghi soát. |
| AC-07, AC-08, AC-14 · SC-002, SC-004 | Đối chiếu ba nhóm vé S20 “Sắp xem”, “Đã xem”, “Đã hủy” và hành vi tương đương qua điều hướng native. Trên Web và Mobile, so đơn A đã soát, B đã hủy, C còn quyền theo từng ghế với Core. Bao phủ hủy suất sau soát, Sweetbox và phần tiền giữ lại. Chạy năm tổ hợp AC-14 gồm combo-only và ca qua nửa đêm. Dùng Organizer online, thử quét/giao lặp và đối chiếu quyền Core. Hiển thị số tiền hoàn `0đ` khác số tiền chưa xác định. Nếu Core chưa có ngày nhận tiền, hiện “Chưa xác định”. Đối chiếu đã hoàn chỉ khi Core xác nhận, giữ riêng kết quả soát và tiến độ hoàn. |
| AC-09, AC-13, AC-16 · SC-003 | Làm Core gián đoạn trước và sau đọc đúng chủ. Web chỉ hiện trạng thái cũ có mốc hoặc gián đoạn, tắt QR cũ. Mobile chỉ dùng bản lưu đủ điều kiện. Tái kết nối và đối chiếu trạng thái thu/ghế/combo/hoàn mới. Cố tình trả lượt đọc cũ sau lượt mới trên cùng phiên/đơn ở list/detail/QR. Kiểm cả hết ca theo giờ và hold hết không cần ghi mới. Đọc cũ không đổi UI, snapshot hay dấu vô hiệu sau khởi động lại. |
| AC-10, AC-11, AC-17 · SC-004 | Lưu chủ động trên iOS và Android. Kiểm xem lại ở chế độ máy bay sau khi kill/reopen, thiết bị còn khóa rồi được mở, phiên idle 30 phút và tuổi 24 giờ đã hết. Kiểm trước/tại/sau hạn +24 giờ, ca combo muộn hơn và +48 giờ dự phòng khi quyền combo còn mà mốc ca thiếu. Kiểm hỏng bản/khóa, rollback đồng hồ đã phát hiện, restore/reinstall kể cả khóa iOS còn tồn tại. Bản đủ điều kiện mở không cần bước xác minh riêng. Bản bị chặn hướng dẫn lấy lại online. |
| AC-12, AC-13 · SC-004 | Đăng xuất/đổi A→B→A khi online/offline với fetch/ghi đang chờ. Thử Back, mở lại app và dừng tiến trình khi xóa. Đối chiếu QR và dữ liệu cũ bị chặn ngay, bản lưu và khóa bị xóa theo 4A, phản hồi cũ bị bỏ. Kiểm UI khi mất mạng, Identity timeout hoặc kết quả từ xa chưa rõ: báo đã đăng xuất cục bộ và chưa xác nhận được thu hồi từ xa. Chỉ báo đã thu hồi từ xa khi session provider hỗ trợ và xác nhận. Nhận thu hồi đã xác nhận hoặc mất quyền một đơn thì chặn đúng phạm vi. Một lần đọc mạng lỗi không biến thành thu hồi. Xác thực lại đúng chủ và lưu chủ động làm đối chứng. |
| AC-15 · SC-002 | Tạo kết quả đổi ghế một phần thành công/thất bại/chưa rõ từ Core. Ghi đúng quyền ghế hiện hành, không đổi nhãn sang hủy, giữ số tiền/ưu đãi/combo/điểm theo BR-19 và quyền ghế ngoài tập đổi. Đọc lại sau reconnect rồi kiểm bản lưu được cập nhật hoặc vô hiệu theo QR Core trả. |
| SC-005 | Kiểm S20/S16 theo [DESIGN.md](../../../DESIGN.md), WCAG 2.2 AA và [NFR-ACC-01](../nfr/accessibility.md). Bao phủ màn hình tải/trống/lỗi/chưa rõ/bản lưu và quyền hỗn hợp. Web reflow 320 CSS px và tăng chữ 200%, bàn phím/focus, tương phản, giảm chuyển động. Native kiểm VoiceOver/TalkBack, cỡ chữ, nhãn trạng thái, điều hướng và chạm. Ghi ảnh render theo kích thước, hành động hoàn thành và lỗi quan sát được. |
| AC-18 · SC-007 | Dùng QR Core cấp cho fixture thực thi, đọc bằng máy quét rạp trên Web, iOS/Android online và Mobile mở bản lưu offline. So mã giải được với QR Core cấp và ghi kết quả quyết định cho phép/từ chối theo từng quyền riêng. Kiểm tương phản/hình dạng và mã đã lưu cũ. Chỉ điện thoại khách offline. |
| SC-008 | Cô lập sự cố Buaa khi đường khách và Core khỏe. Các hành trình trực tiếp vẫn đọc đúng chủ và trạng thái. Kiểm trace cho thấy luồng B-07 không phụ thuộc Agent. |

## Ca remediation cần đối chứng riêng

Các phép kiểm sau mở rộng cách chứng minh những tiêu chí đã duyệt. Chạy với provider thật ở vòng tích hợp và ghi đối chứng ở Core/Identity. Nếu chỉ mô phỏng, ghi loại bằng chứng tương ứng.

| Finding và truy vết | Dữ liệu và hành động | Kết quả bắt buộc |
| --- | --- | --- |
| PR-36-R07 · FR-006, FR-008–FR-010, FR-012 · AC-09/10/13/15/16 · SC-002/003/004 | Lưu từ Ticket v1. Trả riêng History và Detail v2 trước Ticket v2. Lặp với binding giữ nguyên, binding đổi, thiếu binding và Core xác nhận hết quyền. Ngắt mạng sau projection rồi kill/reopen. Gửi Ticket v1 muộn trước/sau reconnect, rồi Ticket mới với QR giữ nguyên và nhánh Core thay mã. Gây gián đoạn trước/sau commit bản thay và gây lỗi ghi kho; kiểm rào lỗi sau mở lại. | Cùng binding bảo toàn nguyên envelope đăng ký và mốc/hạn cũ. Thay đổi/thiếu binding cho trạng thái cần xác minh, tồn tại sau restart và không hiển thị QR cũ. Hết quyền tạo dấu vô hiệu. Lỗi mạng không làm mất bản đủ điều kiện chưa có thay đổi cần xác minh. Ticket mới khớp stamp/binding khôi phục bản đang chờ, không suy quy tắc rotation. Đối chiếu UI, watermark, snapshot và tombstone; khi chưa chứng minh được khả năng giữ rào khi ghi lỗi thì chưa đạt ca native. |
| PR-36-R08 · FR-001/002/008/010 · AC-01–04/12/13/17 · SC-001/004 | Thử 3 read action qua hai cổng. Kiểm History không orderId, đúng chủ, khác chủ, không tồn tại, đúng chủ chờ đóng và email chưa xác minh cho đọc. Inject claim sai/hết hạn, epoch thấp, SID thu hồi, projection thiếu từng điều kiện R9, Identity timeout/cặp HTTP-code hoặc action/sub/SID/epoch không khớp. Đồng thời sai chủ với nguồn quyền lỗi, rồi chèn thu hồi giữa Identity ALLOWED và truy vấn/điểm công bố. | Theo đúng thứ tự 401 claim → 401 đã thu hồi → 503 mất căn cứ → điều kiện tài khoản/chủ. Kiểm 401 ưu tiên 503 khi thu hồi đã nhận. Lượt đua bỏ payload. History dùng subject đã kiểm và trải qua cùng gate. Chủ hợp lệ (kể cả chờ đóng) vẫn đọc, kiểm đối chứng đường ghi không được mở. Kiểm baseline issuer/verifier và cơ chế R5/R9 trên handler thật, không dùng verifier thử qua gate. |
| PR-36-R09 · FR-001/002/008 · AC-02/04 · SC-001 | Thực hiện History cursor sai chủ, Detail/Ticket/alias sai chủ hoặc vắng, phiên thu hồi và nguồn quyền suy giảm. Đối chiếu sự kiện ở đúng service nguồn rồi gây lỗi audit-source và relay. Đặt dữ liệu bí mật giả trong đầu vào, kiểm allowlist và mẫu trước/tại/sau hạn lưu. | Có event denial đúng nguồn/kết quả và năm nhóm cần thiết khi nguồn khỏe. 404 bên ngoài tương đương, kể cả khi audit lỗi: trạng thái, body, headers và không có khác biệt thời gian có thể khai thác trong bộ đối chứng. Audit-source lỗi vẫn từ chối và có tín hiệu khoảng thiếu; relay lỗi giữ nguồn và chuyển lại cùng ID trong hạn. Không có QR/chữ ký/token/cursor/PII hay payload thô trong audit/diagnostic. Kiểm 7 ngày và 30 ngày riêng, retry không gia hạn. |
| PR-36-R10 · FR-009/010 · AC-10–13/17 · SC-004 | Trên cả hai nền tảng, kiểm ngay trước/tại/sau từng nhánh 2A và ca quầy qua nửa đêm. Kiểm process restart, reboot offline với mốc tốt, mất/hỏng mốc, chỉnh đồng hồ lùi trước hạn khi có/không neo monotonic cùng boot và lùi sau hạn. Dùng Core mới điều chỉnh cutoff của bản đang lưu, rồi thử ghi cũ/khởi động lại. | Mốc Core mới hợp lệ mới được cập nhật hạn đang lưu. Kết quả cũ không gia hạn. Reboot bình thường với mốc đủ căn cứ còn mở được. Rollback có neo tốt dùng thời gian monotonic; không đủ căn cứ về hạn thì tạm chặn và lấy lại online, khác với hết hạn đã xác nhận. Dấu hết hạn tồn tại qua restart, dữ liệu cũ/chỉnh giờ không mở lại. Chỉ lưu chủ động bản Core mới có hạn còn lại sau khi bản cũ hết hạn. Ghi rõ giới hạn phát hiện can thiệp offline của thử nghiệm. |
| PR-36-R11 · FR-001/002/004/005/006/008 · AC-01/02/05/06/09/18 · SC-001/002/003/007 | Gọi trực tiếp GET API vé cũ/mới và S16 theo order ID, alias booking ID/ticket code, mã sai chủ/không có, phiên hỏng, Account chờ đóng và Core gián đoạn. Kiểm `tickets.get`, link PaymentSuccess/Reconciliation, đường ghi và đọc mặc định của B-01 và nhánh B-05 0đ/chờ/chưa rõ. Quay lui rồi cố truy cập fixture/Map hoặc màn demo từ kênh thật. | Cùng kết quả quyền ở cũ/mới; chỉ ánh xạ alias đã có trong Core; sai chủ/vắng có phản hồi chung trên từng bề mặt. Chỉ vé Core đủ điều kiện ánh xạ thành công. S16 kiểm cả server metadata, endpoint thật không trả mẫu/Map hay QR giả, kể cả rollback. Checkout và `OrderView` mặc định giữ ngữ nghĩa. |

### R16 · Hết hạn cục bộ và thứ tự đọc Core

Dùng bản lưu đã xác minh, ghi dấu Core, mốc thời gian cục bộ và thế hệ kho trước/sau mỗi bước. Kiểm ở kho cô lập và trên hai native build theo T025–T031. Dùng Core/Gateway thật cho đối chứng QR online và lần lưu mới. Dùng DEP-MOVE cho ca bản lưu sau đổi ghế, cùng DEP-REV của nguồn được đọc. Áp thêm các điều kiện C4 theo ca trong [Tasks](tasks.md#checkpoint-và-cấp-bằng-chứng).

| Ca | Thực hiện và kết quả cần thấy |
| --- | --- |
| Hết hạn rồi khởi động lại | Đưa bản lưu tới hạn khi offline, restart, giao phản hồi Core cũ. Bản ghi giữ `EXPIRED` và tombstone, không có QR; dấu Core giữ nguyên. |
| Ghi đã bắt đầu | Giữ một tác vụ ghi từ trước hạn, cho chạy tiếp sau khi hạn đã chạm. Kiểm lại hạn và thế hệ tại điểm commit. Tác vụ cũ không ghi envelope vào bản đã hết hạn. |
| Projection đến trước Ticket | Gửi riêng History và Detail mới cho bản đã `EXPIRED`, rồi mới trả Ticket. Projection có thẩm quyền có thể làm tiến dấu Core; bản lưu tiếp tục hết hạn và không trộn QR cũ. |
| QR giữ nguyên | Trả Ticket có QR giống khi không có căn cứ về hạn mới còn hiệu lực. Bản cũ vẫn đóng. Nếu lượt đọc online thật còn đủ quyền và evidence, QR được trình online theo FR-006. |
| Lưu mới có căn cứ | Sau hàng rào hết hạn, xác thực online, kiểm đúng chủ và đọc Ticket có evidence hợp lệ, stamp/binding phù hợp và hạn mới còn hiệu lực theo 2A. Mở online không tự lưu. Chỉ hành động lưu chủ động tạo envelope mới. |
| Lỗi ghi và restart | Ngắt trước/sau commit tombstone và gây lỗi ghi hoặc commit chưa rõ, rồi khởi động lại. Bản cũ, phản hồi đang bay hoặc bản sao cũ không phục hồi QR. Nếu không chứng minh được rào bền qua gián đoạn, cấu hình native chưa đạt. |
| Giờ thiết bị thay đổi | Kiểm rollback trước/sau hạn và so dấu trước/sau khi chạm hạn. Cả rollback và expiry đều giữ nguyên dấu Core. Mốc cục bộ hợp lệ và dấu hết hạn tiếp tục áp theo R10. |
| Hồi quy R07 và 4A | Lặp ca cùng/khác/thiếu binding, kết luận Core hết quyền, đổi tài khoản hoặc nhận thu hồi. Kết luận có thẩm quyền vẫn vô hiệu, hàng rào tài khoản vẫn chặn, ca cần xác minh vẫn chỉ dùng Ticket đủ căn cứ. |

### R21 · Mở chi tiết đơn từ S20 trên Web

Tại C2/T017, chạy lát cắt kỹ thuật từ S20 với dữ liệu đơn chờ của B-01 và đối chứng thành phần cho lỗi. T039/C6 mở từ lịch sử qua UI thật, đối chiếu đúng đơn, suất/rạp/ghế/tổng tiền từ Core và thử vào trực tiếp theo `orderId`. T024 đối chiếu các trạng thái mua, xuất trình và hoàn qua dữ liệu thật theo ca. Kiểm `private, no-store`, kiểm chủ/phiên, độ mới và việc không dùng Map/fixture. Quan sát request để xác nhận mở chi tiết không gọi Ticket API.

| Ca | Kết quả cần thấy |
| --- | --- |
| Đơn chờ chưa có vé/QR | Bấm “Xem chi tiết đơn” ở S20. Chi tiết hiển thị đúng dữ liệu B-01, không cần ticket ID hay DEP-PAY/DEP-SCAN. Dùng DEP-A05/DEP-B01 và DEP-REV của nguồn đơn cho ca thật. |
| Đang xử lý hoặc kết quả chưa rõ | Mở cùng đường chi tiết và hiện đúng nhãn Core. Dùng DEP-PAY cho trạng thái tiền thật. Không yêu cầu provider xuất trình, máy quét hoặc kho offline. |
| Đã phát hành còn hoặc hết quyền xuất trình | Hai nhánh đều mở được chi tiết. Chỉ có hành động trình QR khi Core xác nhận còn quyền. Nếu chọn xuất trình, S16 kiểm lại quyền/evidence trước khi hiện QR. Dùng DEP-PAY cho phát hành và DEP-VENUE theo dữ liệu quyền. Máy quét dùng riêng cho ca đối chứng tại rạp. |
| Có hủy/hoàn | Hiện phần bị ảnh hưởng, quyền giữ lại và tiến độ hoàn đúng dữ liệu Core/R-04 theo ca R22. Dùng DEP-REFUND/DEP-REV theo nguồn, không đòi mở S16. |
| Sai chủ, vắng mặt, hết phiên hoặc Core suy giảm | Mở trực tiếp theo `orderId`. Sai chủ và vắng có cùng 404 công khai. Hết phiên yêu cầu xác thực lại. Suy giảm báo gián đoạn hoặc chỉ giữ dữ liệu cũ đúng ngữ cảnh với mốc xác nhận theo AC-09. Không cấp dữ liệu riêng mới khi quyền chưa xác minh. |

### R22 · Đối chứng ngày nhận tiền trên Web và Mobile

T004/T007 kiểm schema và hai ngữ nghĩa ngày ở biên. T019/T020 đối chiếu projection với R-04/Core. T017/T022/T023 và T024 kiểm dữ liệu/nhãn thực tế trên hai UI. T040 kiểm cùng transaction với revision đọc và giữ binding khi xuất trình không đổi.

| Dữ liệu nguồn | Kết quả cần thấy |
| --- | --- |
| R-04 có ngày dự kiến hoặc ngày thực nhận có căn cứ | Chiếu đúng trường ngày và giữ nhãn dự kiến/thực nhận riêng, kể cả khi nguồn cung cấp cả hai. Ngày thực nhận chưa có giữ `null`. Kiểm schema ngày lịch hợp lệ và mốc hồ sơ UTC RFC 3339. |
| Không có ngày có căn cứ | Hai trường ngày là `null`, UI hiện “Chưa xác định”. Thử khi khoản hoàn còn chờ và khi Core đã xác nhận hoàn nhưng không có ngày nhận. Kết quả hoàn chỉ đổi khi Core xác nhận. |
| `updatedAt`, `evaluatedAt`, giờ tạo hồ sơ hoặc gửi yêu cầu khác ngày nhận | Không có trường ngày nào lấy các mốc này hoặc tính từ hạn xử lý 15 phút, phản hồi 4 giờ, cập nhật 24 giờ. Khi chỉ đổi mốc cập nhật, ngày đã xác nhận giữ nguyên. |
| Số tiền đã xác nhận bằng 0đ hoặc chưa biết | `"0"` hiển thị 0đ, `null` hiển thị chưa xác định. Hai ca không làm thay đổi trạng thái hoàn hoặc ngày nhận nếu Core chưa xác nhận. |
| R-04 cập nhật dữ liệu hoàn trong khi quyền xuất trình giữ nguyên | Đối chiếu transaction thay đổi ngày hoặc kết quả hoàn và `orderReadRevision`. `presentationBinding` giữ nguyên. Rollback không công bố ngày hoặc revision chưa commit. |

Dùng DEP-REFUND và DEP-REV cho các đối chứng tích hợp tương ứng. Ca ngày có căn cứ chỉ nghiệm thu khi owner R-04 bàn giao nguồn và ngữ nghĩa thật. Nếu provider chưa có trường ngày, dùng `null` theo hợp đồng và ghi rõ phần đối chứng còn thiếu. Dữ liệu kiểm thành phần không khép OPEN-03.

## Benchmark Core cho SC-006

- Giữ [NFR-COR-01](../nfr/recovery-and-correctness.md#915-nfr-cor-01---tính-đúng-đắn-giao-dịch-khi-tranh-chấp-và-xử-lý-lặp). Ba đợt độc lập, tăng tải 60 giây tới 20 phiên, duy trì 10 phút ổn định. 16 phiên duyệt thông tin và 4 phiên đặt vé với nhịp nghỉ nghiệp vụ 2 giây. Dữ liệu phân tán, không dùng tiền/cổng thật. Giữ bài tranh chấp riêng.
- Nhóm 16 giữ hành trình khám phá. Trong nhóm 4, ở bước xem đơn/vé sau khi thao tác mua đã có kết quả, đọc lịch sử thật bằng endpoint list rồi mở chi tiết đơn vừa tra. Gắn nhãn từng thao tác `history` và `customer-detail`. Đo riêng lượt tải trang đầu/trang tiếp theo để chẩn đoán độ dài lịch sử. QR thực hiện theo hành trình chọn xuất trình và báo riêng, không gộp vào chỉ số hai thao tác SC-006. Giữ ghi hold/đơn và các lượt tra kết quả theo workload đã duyệt. Chuẩn bị manifest tài khoản, chu kỳ và bộ dữ liệu trước chạy. Thiếu mẫu thì báo thiếu bằng chứng theo NFR, không bù bằng polling, tăng thời lượng hoặc gộp đợt.
- Tính từ bắt đầu gửi đến nhận đủ phản hồi và kiểm đúng kết quả API Core. Mỗi đợt và thao tác cần tối thiểu 100 thành công đúng ở pha ổn định. Dùng mọi mẫu thành công đúng và p95 nearest rank tại vị trí làm tròn lên của `0,95 × N`, ngưỡng ≤ 1 giây cho hai thao tác. Tỷ lệ lỗi hệ thống < 1% từng loại thao tác và toàn bài theo từng đợt. Phân nhóm lỗi, từ chối đúng và HTTP 2xx nhưng kết quả sai theo NFR. Tổng timeout máy tạo tải 10 giây và truy dấu attempt qua biên cuối pha. Báo quyền và bất biến nghiệp vụ cùng số đo. Thời gian hiển thị Web/Native đo riêng khi cần, ngoài mẫu API.

## Bằng chứng cần bàn giao

Ghi đầu lệnh, kết quả, môi trường, manifest dữ liệu, SHA, thời gian, các điều kiện bị chặn và bước tái hiện. Tách bằng chứng contract, Core thật, mô phỏng môi trường lỗi, Web/Native thật, trợ năng, máy quét và hiệu năng. Với kiểm dữ liệu riêng, lưu kết quả sau khi đã loại mã QR, credential, con trỏ và hồ sơ khách. Giữ ảnh/screen recording khi cần đối chiếu S20/S16. Dừng bài kiểm khi phát hiện vi phạm quyền, dữ liệu sai hoặc hết khả năng cô lập môi trường.
