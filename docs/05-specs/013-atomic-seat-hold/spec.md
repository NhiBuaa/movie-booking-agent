# B-02 — Giữ ghế nguyên tử

| Thuộc tính | Giá trị |
| --- | --- |
| Mã và phiên bản | B-02 · v0.1.0 |
| Trạng thái | Dự thảo |
| Ngày | 2026-12-02 |
| Chủ sở hữu | Cinema Core |
| Phạm vi áp dụng | Khách đặt vé qua B-01 trên Customer Web, Customer Mobile và chat Buaa |
| Nguồn yêu cầu | [Mô hình nghiệp vụ](../../03-product/use-cases.md), [mô tả B-02](../../03-product/use-case-descriptions.md#b-02--giữ-ghế-nguyên-tử), [Constitution v2.0.1](../../../.specify/memory/constitution.md) |

Khách xác nhận danh sách ghế đã chọn cho một suất. Cinema Core kiểm quyền đặt, tình trạng suất và sơ đồ của suất, rồi giữ đúng toàn bộ danh sách hoặc từ chối cả yêu cầu. Khách nhận mã lượt giữ và biết chính xác còn bao lâu để tiếp tục. B-01 gọi bước này bắt buộc khi tạo đơn chờ mua. Quyền giữ ghế và đơn chờ mua cùng có hiệu lực sau khi Core ghi thành công. Khách có thể tiếp tục cùng lượt giữ trên kênh khác.

Phạm vi B-02 gồm điều kiện nhận giữ, tính nguyên tử, thời hạn, xử lý tranh chấp và phục hồi kết quả. B-01 sở hữu báo giá, xác nhận nội dung mua và đơn chờ mua. B-08 sở hữu thao tác khách chủ động bỏ giữ. B-05/B-06 sở hữu khởi tạo mua, đối soát và phát hành. M-03/M-04 sở hữu quản lý phòng, sơ đồ và lịch chiếu. B-03/B-04 sở hữu chính sách combo/voucher. B-02 chỉ xác định đầu vào và điểm bàn giao với các luồng này.

## Kịch bản người dùng và nghiệm thu

### US1 — Giữ đúng danh sách đã xác nhận (P1)

Là khách đã đủ quyền, tôi muốn giữ đúng các ghế đã chọn để tiếp tục lập đơn mà cả nhóm vẫn ngồi theo lựa chọn đã xác nhận.

**Lý do ưu tiên.** Đây là đầu ra bắt buộc để B-01 tạo đơn chờ mua hợp lệ.

**Kiểm thử độc lập.** Với một tài khoản và một suất có dữ liệu sơ đồ đã biết, đối chiếu danh sách xác nhận, kết quả Core và quyền ghế thực tế sau mỗi yêu cầu.

| Mã | Điều kiện và thao tác | Kết quả kỳ vọng |
| --- | --- | --- |
| AC-01 | Khách đã đăng nhập, email đã xác minh, xác nhận từ 1 đến 6 ghế hợp lệ tại suất mở bán trước T−5 phút, bao gồm cả cặp Sweetbox nếu có. | Core giữ đủ đúng tập ghế trên đúng suất và trả mã lượt giữ, hạn hết hiệu lực và thời điểm Core dùng để khách tính thời gian còn lại. B-01 có một đơn chờ mua gắn lượt giữ. Nếu B-01 không hoàn tất ghi đơn, yêu cầu không để lại quyền giữ ghế. |
| AC-02 | Khách mới xem/chọn ghế, nhận đề xuất trong chat, hoặc nội dung suất/ghế đã thay đổi sau xác nhận. | Xem, chọn hoặc đề xuất chưa phát sinh giữ ghế. Khi nội dung xác nhận đã thay đổi, khách phải xem và xác nhận lại nội dung hiện hành trước khi Core có thể giữ. |
| AC-03 | Danh sách rỗng, có hơn 6 ghế, có ghế lặp, thiếu nửa cặp Sweetbox, có ghế không bán được hoặc ngoài sơ đồ của suất. | Core từ chối toàn bộ và chỉ ra điều kiện cần sửa trong phạm vi khách được xem. Không có quyền giữ nào phát sinh. |
| AC-04 | Khách chưa đăng nhập, chưa xác minh email, không đủ quyền đặt hoặc tài khoản đang chờ đóng. Cũng thử xác minh email A-02 thành công rồi quay lại. | Lệnh không đủ quyền không làm thay đổi quyền ghế. Khách chưa xác minh được hướng sang A-02. Sau khi đủ điều kiện, khách xác nhận lại lựa chọn còn hợp lệ để giữ ghế. |
| AC-05 | Suất nhận giữ và Core ra quyết định ngay trước T−5 phút, tại đúng T−5 phút, hoặc sau đó. Thử thêm suất đã dừng bán hoặc đang chờ duyệt hủy trước T−5. | Ca trước T−5 có thể thành công nếu mọi điều kiện khác đạt. Từ đúng T−5, hoặc khi suất đã dừng nhận giữ, Core từ chối giữ mới. Giữ đã thành công vẫn theo hạn gốc đối với mốc T−5. |
| AC-06 | Cùng lúc có yêu cầu giữ ghế và thao tác đổi phim, giờ, phòng hoặc sơ đồ của suất từ M-03/M-04. | Nếu giữ ghế có hiệu lực trước, thao tác quản lý bị chặn theo BR-18. Nếu cập nhật suất có hiệu lực trước và làm thay đổi nội dung xác nhận, yêu cầu cũ dừng để xác nhận lại. Hai kết quả không được tạo ra lượt giữ dựa trên dữ liệu suất không còn hợp lệ. |

### US2 — Nhận kết quả rõ ràng khi có tranh chấp (P1)

Là khách đặt vé cùng lúc với người khác hoặc mở nhiều phiên, tôi muốn biết lựa chọn nào còn giữ được và tiếp tục đúng lượt giữ của mình.

**Lý do ưu tiên.** Quyền ghế và giới hạn mỗi tài khoản phải đúng trước khi có thể mở đặt vé thật.

**Kiểm thử độc lập.** Gửi đồng thời các xác nhận được kiểm soát trên cùng suất và khác suất, rồi đối chiếu quyền sở hữu từng ghế, từng tài khoản và kết quả của từng yêu cầu.

| Mã | Điều kiện và thao tác | Kết quả kỳ vọng |
| --- | --- | --- |
| AC-07 | Hai hoặc nhiều tài khoản đủ quyền cùng xin một ghế đang trống, hoặc hai tài khoản xin hai tập ghế giao nhau. Không có sự cố hay điều kiện từ chối khác. | Đúng một yêu cầu giữ thành công toàn bộ tập của mình. Yêu cầu thua không giữ ghế nào, kể cả ghế riêng của tập thua. Core không thay thế bằng ghế khác. Khách có thể xem lại sơ đồ để chọn lại. |
| AC-08 | Hai tài khoản đủ quyền xin hai tập ghế trống không giao nhau tại một suất đang nhận giữ. | Cả hai giữ đủ danh sách của mình. |
| AC-09 | Một tài khoản gửi hai xác nhận khác nhau đồng thời, kể cả từ hai thiết bị khác nhau và cho hai suất khác nhau. Thử thêm khi tài khoản đã có lượt giữ còn hiệu lực trước lúc gửi. | Tối đa một lượt giữ còn hiệu lực. Nếu mọi điều kiện khác đạt và trước đó chưa có lượt giữ thì đúng một yêu cầu thành công. Lượt đang hiệu lực giữ nguyên tập ghế và hạn. Khách có thể tiếp tục lượt của mình hoặc chủ động bỏ qua B-08. |

### US3 — Tiếp tục đúng lượt giữ sau gián đoạn hoặc hết hạn (P1)

Là khách mất phản hồi, mở kênh khác hoặc quay lại sau khi hết hạn, tôi muốn biết lượt giữ thật đang ở trạng thái nào để quyết định bước tiếp theo.

**Lý do ưu tiên.** Mất phản hồi và chuyển kênh có thể xảy ra sau khi lựa chọn đã có hiệu lực. Khách cần trạng thái đúng và thời hạn gốc trước khi mua.

**Kiểm thử độc lập.** Chủ động làm mất phản hồi, tra cứu theo mã thao tác cũ rồi đổi kênh với cùng tài khoản. Thử cả trước và tại thời điểm hết hạn, kể cả khi dọn trạng thái chậm.

| Mã | Điều kiện và thao tác | Kết quả kỳ vọng |
| --- | --- | --- |
| AC-10 | Core đã ghi thành công nhưng khách chưa nhận phản hồi. Khách tra cứu thao tác cũ hoặc gửi lại cùng mã và nội dung theo chỉ dẫn của Core, kể cả khi đề xuất đã hết hạn hoặc suất đã qua mốc T−5. | Khách tìm lại đúng kết quả gốc và trạng thái hiện hành được phép xem. Số lượt giữ và hạn gốc giữ nguyên. Nếu kết quả còn chưa rõ, kênh báo trạng thái chưa xác định và tiếp tục tra cứu thay vì tạo thao tác mới. |
| AC-11 | Gửi đồng thời nhiều bản sao cùng mã và cùng nội dung. Sau đó dùng lại mã với nội dung khác, hoặc dùng mã của tài khoản khác để hỏi kết quả. | Các bản sao hợp lệ quy về cùng thao tác, tối đa một lần ghi có hiệu lực. Nội dung khác bị từ chối. Người ngoài quyền không đọc được kết quả, danh tính chủ ghế hoặc trạng thái đơn của người khác. |
| AC-12 | Khách mở kênh khác bằng cùng tài khoản, kể cả khi kênh đích không có mã thao tác. | Sau khi xác thực, khách có thể tra lượt giữ đang hiệu lực của tài khoản và tiếp tục với cùng mã, suất, ghế và hạn. Chuyển kênh không phát sinh lệnh giữ mới. |
| AC-13 | So sánh ngay trước, tại đúng và sau thời điểm hết hạn. Thử gửi lại thao tác cũ khi trình dọn chưa chạy, rồi thử một xác nhận mới khi suất còn mở và ghế khả dụng. | Lượt giữ còn hiệu lực chỉ trước thời điểm hết hạn. Tại hạn, trả trạng thái hết hạn theo Core và ngừng cấp quyền theo lượt đó. Gửi lại thao tác cũ vẫn không giữ lại ghế. Xác nhận mới hợp lệ có thể giữ ghế theo điều kiện hiện hành, nếu ghế chưa có quyền khác. |
| AC-14 | Tiến trình Core bị ngắt trước khi ghi bền, sau khi ghi bền nhưng chưa trả phản hồi, hoặc sau khi khách đã nhận phản hồi. | Ca trước ghi bền không để lại quyền giữ dở. Hai ca đã ghi vẫn tra được đúng kết quả gốc và trạng thái theo thời gian thực. Hết hạn trong lúc gián đoạn vẫn theo hạn cũ. |
| AC-15 | Khách chuyển sang B-08 hoặc B-05/B-06. Thử nhận bàn giao khi hold hợp lệ, đã bỏ giữ, đã hết hạn, và khi giao dịch mua đã khởi tạo mà kết quả còn chưa rõ. | B-08 nhận đúng lượt và kiểm trạng thái mua trước khi giải phóng. B-05 chỉ bắt đầu mua trước T với quyền giữ còn hiệu lực và điều kiện suất còn cho phép. B-06 vẫn đối soát giao dịch đã bắt đầu hợp lệ khi hold hết hạn. B-02 chỉ trả trạng thái giữ ghế. |

### Trường hợp biên

- Giới hạn 6 tính theo ghế vật lý. Một cặp Sweetbox dùng hai trong sáu chỗ, theo cặp của sơ đồ áp dụng đúng cho suất. Phòng có thể có hơn 64 ghế.
- Quyền đang giữ của người khác và quyền vé đang có hiệu lực đều khiến ghế không khả dụng. Hết hạn một lượt giữ không giải phóng quyền của lượt hoặc vé khác.
- Mốc đóng nhận giữ mới dùng giờ bắt đầu niêm yết T và giờ Core lúc ra quyết định. Một yêu cầu gửi trước mốc nhưng được Core xét sau mốc vẫn bị từ chối giữ mới.
- Mất phản hồi sau ghi khác với Core đã xác nhận từ chối. Cần xác định kết quả thao tác cũ trước khi bắt đầu lại. Nếu cần một lượt mới, khách xác nhận lại theo trạng thái, suất và ghế ở thời điểm mới.

## Yêu cầu

### Yêu cầu chức năng

| Mã | Bắt buộc | Truy vết |
| --- | --- | --- |
| FR-01 | B-02 chỉ phát sinh quyền giữ sau khi khách xác nhận đúng danh sách ghế của một suất trong luồng B-01, theo nội dung hiện hành Core đã kiểm. Mọi kênh thực thi dưới danh tính đã xác thực của khách. | BR-04, Constitution II · AC-01–02 |
| FR-02 | Core kiểm quyền đặt của tài khoản và quyền truy cập khi tra cứu. Khách phải đăng nhập và xác minh email trước khi giữ ghế. Từ chối khách không đủ quyền, gồm tài khoản đang chờ đóng. | BR-02, mô tả B-02 · AC-04, AC-11–12 |
| FR-03 | Core kiểm suất còn nhận giữ, đúng sơ đồ của phòng gắn với suất, 1–6 ghế phân biệt, đủ mỗi cặp Sweetbox được chọn và mọi ghế có thể bán. | BR-03–04, BR-18 · AC-01, AC-03, AC-05–06 |
| FR-04 | Core giữ đủ đúng tập ghế hoặc không giữ ghế nào của yêu cầu. Trong mọi tranh chấp, mỗi ghế ở mỗi suất chỉ có tối đa một quyền giữ hoặc vé hiện hành. Nếu B-01 không ghi thành công đơn chờ mua, giữ ghế của xác nhận đó cũng không có hiệu lực. | BR-04, B-01 include B-02 · AC-01, AC-07–08, AC-14 |
| FR-05 | Core cho phép tối đa một lượt giữ còn hiệu lực trên toàn tài khoản, xuyên kênh, phiên và suất. Yêu cầu mới không được thay thế, bỏ hoặc gia hạn lượt đang hiệu lực. | BR-04–05 · AC-09, AC-12 |
| FR-06 | Core trả mã lượt giữ, hạn gốc và căn cứ giờ Core. Hạn bằng thời điểm Core tạo lượt giữ cộng 300 giây. Lượt hết hiệu lực từ đúng hạn, kể cả khi việc dọn diễn ra sau. Gửi lại, chuyển kênh hoặc sự cố không đổi hạn gốc. | BR-04–05, Q49 · AC-01, AC-05, AC-09–10, AC-12–14 |
| FR-07 | Core từ chối giữ mới từ đúng T−5 phút hoặc khi suất dừng nhận giữ theo trạng thái nghiệp vụ, gồm lúc đang chờ duyệt hủy. Cập nhật phim, giờ, phòng và sơ đồ phải tuân BR-18 và nhất quán với quyết định giữ. | BR-12, BR-18, Q32–Q33, Q49 · AC-05–06 |
| FR-08 | Core nhận biết mỗi thao tác theo mã ổn định gắn với chủ thể và nội dung đã xác nhận. Cùng mã/cùng nội dung trả kết quả đã lưu hoặc trạng thái đang xử lý. Cùng mã/khác nội dung bị từ chối. Khi mất phản hồi, kênh tra kết quả cũ trước khi thử lại và dùng lại cùng mã cho cùng thao tác. | Quyết định mã thao tác của Feature 004, NFR-COR-01 · AC-10–11, AC-13–14 |
| FR-09 | Khách được phép tra lượt giữ còn hiệu lực trên kênh khác và tra kết quả thao tác cũ trong thời hạn tra cứu được chốt ở Plan. Kết quả tra cứu tách lượt từng được tạo thành công khỏi quyền giữ hiện hành. Khi Core chưa xác định được kết quả, kênh thể hiện trạng thái chưa rõ. | BR-05, ranh giới chuyển kênh · AC-10–14 |
| FR-10 | B-01 nhận mã, chủ thể, suất, tập ghế, trạng thái và thời hạn có thẩm quyền để gắn đơn. B-08 nhận cùng lượt khi khách xác nhận bỏ. B-05/B-06 kiểm quyền giữ và trạng thái mua theo luồng riêng. Hết hạn không tự kết luận giao dịch mua thất bại. | BR-05, BR-18, Q49 · AC-01, AC-13, AC-15 |

### Thực thể chính

- **Lượt giữ ghế (hold)** gắn một tài khoản, một suất và toàn bộ tập ghế đã xác nhận. Hạn hết hiệu lực là một thời điểm tuyệt đối do Core cấp.
- **Quyền ghế theo suất** xác định ghế đang khả dụng, được giữ hay có quyền vé đang hiệu lực. Trạng thái ghi nhận của lượt giữ và quyền ghế tại thời điểm đọc có thể khác khi trình dọn chạy chậm.
- **Thao tác đã xác nhận** có định danh ổn định và nội dung đã được kiểm, dùng để tra lại kết quả và phân biệt lần thử lại với lựa chọn mới.
- **Đơn chờ mua** thuộc B-01, liên kết đúng lượt giữ. Trạng thái giữ ghế và trạng thái mua có vòng đời riêng.

## Tiêu chí thành công

| Mã | Kết quả đo được | Điều kiện đo và bằng chứng |
| --- | --- | --- |
| SC-01 | Không có lượt giữ từng phần, quyền trùng hoặc hai lượt cùng còn hiệu lực trên một tài khoản. Mỗi vòng tranh chấp hợp lệ có đúng một bên giữ. Hai tập rời của hai tài khoản đều giữ được trong đối chứng. | NFR-COR-01. Một ghế đơn, 20 tài khoản đồng thời trong 10 vòng. Hai tập giao nhau, hai tài khoản trong 10 vòng. Bổ sung ca đồng thời cùng tài khoản ở hai suất và đối chứng tập rời. Đối chiếu từng kết quả và trạng thái quyền ghế sau vòng. |
| SC-02 | 100% ca thử hợp lệ nhận đúng tập đã xác nhận và hạn gốc đúng 300 giây theo giờ Core. Không có lượt mới tại/sau T−5 hay quyền theo lượt cũ tại/sau hạn. Không có thay đổi quyền từ xác nhận sai hoặc thiếu quyền. | Ma trận quyền, sơ đồ, Sweetbox và thời điểm ngay trước, đúng, ngay sau từng mốc. Ghi giờ quyết định Core, thời điểm hết hạn và trạng thái có thẩm quyền ở từng mốc. |
| SC-03 | Không có lượt trùng, gia hạn, giữ lại ghế đã hết hạn hoặc lộ kết quả ngoài quyền trong các ca gửi lặp, mất phản hồi và đổi kênh. | NFR-COR-01. Chạy 10 vòng cho mỗi nhóm B-02: gửi lặp cùng thao tác và mất phản hồi sau ghi bền. Giữ bằng chứng lần ghi gốc, mỗi kết quả tra cứu và hạn gốc. Bao gồm ca thao tác đang xử lý, cùng mã khác nội dung, khác chủ thể và cùng tài khoản trên kênh khác. |
| SC-04 | Trong từng bài restart Core, khôi phục được bước giữ/tra cứu thuộc hành trình đặt trực tiếp trong tối đa 5 phút từ lúc ngắt tiến trình, với 0 kết quả ghi bền bị mất và 0 quyền giữ sai. | NFR-DUR-01. Ba mốc ngắt trong AC-14, cùng dữ liệu và phụ thuộc nguyên vẹn, có bằng chứng mốc ngắt và mốc giao dịch. Ca hold hết hạn trong lúc gián đoạn vẫn được tính theo hạn gốc. Hành trình đầy đủ đặt vé/xem đơn-vé do B-01 và downstream kiểm chung. |
| SC-05 | Trong bài tải hỗn hợp đã duyệt, p95 tạo lượt giữ kèm lập đơn ≤ 2 giây và lỗi hệ thống < 1%, đồng thời không vi phạm SC-01 hoặc SC-03 trong các lượt đo. | NFR-COR-01. Dùng phép đo tích hợp B-01 với 20 phiên ổn định trong 10 phút sau tăng tải 60 giây, gồm 16 duyệt và 4 đặt vé. Báo riêng từ chối nghiệp vụ hợp lệ và lỗi hệ thống, theo phương pháp/cỡ mẫu của NFR. |

## Giả định, phụ thuộc và điểm bàn giao

| Nguồn | B-02 cần hoặc bàn giao |
| --- | --- |
| [A-02](../009-email-verification/spec.md) | Tình trạng xác minh email có thẩm quyền của tài khoản đang đặt. Khi thiếu, khách qua A-02 rồi quay lại chọn/xác nhận theo tình trạng suất mới nhất. |
| [M-03 và M-04](../../03-product/use-case-descriptions.md#vận-hành-và-quản-trị) | Sơ đồ được áp dụng cho suất, cặp Sweetbox, tình trạng ghế, lịch và điều kiện mở bán có thẩm quyền. Race với sửa suất phải giữ BR-18. Quy trình quản lý phòng và lịch ở use case sở hữu. |
| [B-01](https://github.com/NhiBuaa/movie-booking-agent/pull/31) | Chủ sở hữu xác nhận mua, bản ghi đơn chờ và hợp đồng gọi từ các kênh. B-02 cung cấp quyết định giữ ghế trong cùng lần ghi với đơn chờ và dùng kết quả thao tác B-01 để phục hồi. Hai feature dùng chung một nguồn hợp đồng, một lần ghi và một bộ kiểm tích hợp. [Hợp đồng B-01 tại bản đối chiếu](https://github.com/NhiBuaa/movie-booking-agent/blob/4b3885586648e6f5da33e09824161238c289533a/docs/05-specs/010-booking-order/contracts/booking.md). |
| [B-08](../../03-product/use-case-descriptions.md#b-08--hủy-lượt-giữ-ghế-chưa-thanh-toán) | Dùng mã giữ, chủ và trạng thái hiện hành. Khách chủ động xác nhận bỏ. B-08 kiểm điều kiện mua và trả trạng thái giải phóng/hết hạn nhất quán. |
| [B-05](../../03-product/use-case-descriptions.md#b-05--thanh-toán-đơn) và [B-06](../../03-product/use-case-descriptions.md#b-06--xử-lý-kết-quả-thanh-toán-và-phát-hành-vé) | Dùng liên kết đơn–hold và hạn gốc do Core ghi. B-05 dùng quyền còn hiệu lực và mốc trước T để bắt đầu mua. B-06 kiểm nhận kết quả và quyền ghế trước khi phát hành, gồm đối soát kết quả chưa rõ và nhánh 0đ theo điều kiện riêng. |

**Đối chiếu hiện trạng.** Trên commit nền [`171ee8c516bd31ec621fe2a70575630577d3ccce`](https://github.com/NhiBuaa/movie-booking-agent/commit/171ee8c516bd31ec621fe2a70575630577d3ccce), [đường giữ ghế Web](../../../apps/customer-web/src/app/api/hold/route.ts) gọi [bộ giữ mẫu trên Web](../../../apps/customer-web/src/server/hold-adapter.ts). A-02 đã có kiểm xác minh tại Web. Đây là bằng chứng đọc mã về đường hiện có. Điều kiện xác nhận quyền ghế, tranh chấp giữa các kênh và phục hồi phải được kiểm trên Core có thẩm quyền khi triển khai.

**Phạm vi quyết định ở Plan.** Hòa giải [luồng TX-01](../005-data-design/transactions.md#tx-01-giữ-ghế-nhanh-và-chống-tranh-chấp-seat-hold--concurrency-control) và [thiết kế dữ liệu Core](../005-data-design/databases/cinema-core.md) với bề mặt tạo đơn dùng chung của B-01. Chốt hợp đồng kết quả, thời hạn tra cứu/lưu dấu chống lặp, trạng thái lỗi và cách kiểm trên dữ liệu thật. Khi hết thời hạn tra cứu chi tiết, yêu cầu cũ vẫn không được tự trở thành một lượt giữ mới. Công cụ gây lỗi, topology thử và phép đo là lựa chọn của Plan. Các quyết định rộng hơn về đổi ghế và lịch vẫn thuộc OPEN-05.

**Nguồn kiểm chứng.** [Quyết định ranh giới service, mã thao tác và giao dịch Core](../004-service-decomposition/decisions.md), [NFR-COR-01 và NFR-DUR-01](../nfr/recovery-and-correctness.md). Bài phục hồi sau mất dữ liệu Core NFR-DR-01 thuộc phạm vi vận hành riêng.
