# B-02 — Giữ ghế nguyên tử

| Thuộc tính | Giá trị |
| --- | --- |
| Mã và phiên bản | B-02 · v0.1.1 |
| Trạng thái | Dự thảo chờ tái review |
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
| AC-01 | Khách đã đăng nhập, email đã xác minh, xác nhận từ 1 đến 6 ghế hợp lệ tại suất mở bán trước T−5 phút, bao gồm cả cặp Sweetbox nếu có. Các điều kiện B-01 đều đạt. | Core ghi đúng một lượt giữ đủ tập ghế, một đơn chờ mua gắn lượt giữ và một kết quả thao tác thành công nhất quán. Phản hồi có mã lượt giữ, hạn gốc và giờ Core. Nếu không thể ghi đủ kết quả chung, yêu cầu không để lại hold, đơn chờ hoặc quyền ghế và không được báo thành công. |
| AC-02 | Khách mới xem/chọn ghế, nhận đề xuất trong chat, hoặc nội dung suất/ghế đã thay đổi sau xác nhận. | Xem, chọn hoặc đề xuất chưa phát sinh giữ ghế. Khi nội dung xác nhận đã thay đổi, khách phải xem và xác nhận lại nội dung hiện hành trước khi Core có thể giữ. |
| AC-03 | Danh sách rỗng, có hơn 6 ghế, có ghế lặp, thiếu nửa cặp Sweetbox, có ghế không bán được hoặc ngoài sơ đồ của suất. | Core từ chối toàn bộ và chỉ ra điều kiện cần sửa trong phạm vi khách được xem. Không tạo hold, đơn chờ hay quyền ghế. |
| AC-04 | Khách chưa đăng nhập, chưa xác minh email, không đủ quyền đặt hoặc tài khoản đang chờ đóng. Cũng thử xác minh email A-02 thành công rồi quay lại. | Lệnh không đủ quyền không làm thay đổi quyền ghế. Khách chưa xác minh được hướng sang A-02. Sau khi đủ điều kiện, khách xác nhận lại lựa chọn còn hợp lệ để giữ ghế. |
| AC-05 | Suất nhận giữ và Core ra quyết định ngay trước T−5 phút, tại đúng T−5 phút, hoặc sau đó. Thử thêm suất đã dừng bán hoặc đang chờ duyệt hủy trước T−5. | Ca trước T−5 có thể thành công nếu mọi điều kiện khác đạt. Từ đúng T−5, hoặc khi suất đã dừng nhận giữ, Core từ chối giữ mới. Giữ đã thành công vẫn theo hạn gốc đối với mốc T−5. |
| AC-06 | Cùng lúc có yêu cầu giữ ghế và thao tác đổi phim, giờ, phòng hoặc sơ đồ của suất từ M-03/M-04. | Nếu giữ ghế có hiệu lực trước, thao tác quản lý bị chặn theo BR-18. Nếu cập nhật suất có hiệu lực trước và làm thay đổi nội dung xác nhận, yêu cầu cũ dừng để xác nhận lại. Hai kết quả không được tạo ra lượt giữ dựa trên dữ liệu suất không còn hợp lệ. |
| AC-16 | Token khách còn hạn, nhưng Core thiếu căn cứ kiểm phiên hiện hành. Gửi giữ mới và tra hold, đơn hoặc thao tác riêng. Kiểm trong lúc thiếu căn cứ, khi đang đồng bộ bù và sau khi có căn cứ hiện hành. Có đối chứng phiên hợp lệ đủ quyền và phiên đã thu hồi. | Trong khoảng thiếu căn cứ, Core báo tạm thời chưa xác minh được, không tạo hold/đơn hay cấp dữ liệu riêng. Sau khi có căn cứ đáng tin, phiên hợp lệ đủ quyền tiếp tục theo quyền và phiên đã thu hồi bị từ chối. Không suy lỗi kiểm phiên thành tài khoản bị khóa hoặc kết quả đặt vé. |
| AC-17 | Lệnh đã qua kiểm quyền đầu. Lần lượt cho thu hồi thuộc phạm vi có hiệu lực tại Core trước khi ghi và sau khi Core ghi thành công. Thử thu hồi ngoài phạm vi, mất phản hồi sau ghi, phiên hết hạn và gửi lại từ phiên đã bị thu hồi. | Thu hồi trước ghi chặn hold, đơn và quyền mới. Ghi trước thu hồi giữ nguyên kết quả, quyền và hạn theo vòng đời nghiệp vụ. Thu hồi ngoài phạm vi không tự chặn lệnh đủ điều kiện. Phiên hết hạn hoặc bị thu hồi không được đọc riêng hay phát lại lệnh. Sau xác thực bằng phiên hiện hành đủ quyền, tra mã cũ để nhận kết quả đã ghi. Không tự hủy, gia hạn hoặc nhân tác dụng. |
| AC-18 | Buaa đề xuất suất/ghế đã được Core kiểm. Thử đề xuất hoặc checkpoint đứng riêng, xác nhận cũ khi nội dung/phiên bản đã đổi, Agent tự gửi lệnh, app/BFF gửi xác nhận đúng nhưng Core từ chối điều kiện hiện tại, và luồng xác nhận đúng khi mọi điều kiện đều đạt. | Chỉ trường hợp cuối tạo hold và đơn chờ: app/BFF gửi dưới danh tính khách, Core kiểm lại và ghi, chat hiển thị kết quả Core đã xác minh. Các trường hợp còn lại không tạo hold/đơn và không báo giữ thành công. Kết quả kiểm vai trò các bên và dữ liệu đưa cho model/checkpoint xác nhận không cấp credential giao dịch rộng. |

### US2 — Nhận kết quả rõ ràng khi có tranh chấp (P1)

Là khách đặt vé cùng lúc với người khác hoặc mở nhiều phiên, tôi muốn biết lựa chọn nào còn giữ được và tiếp tục đúng lượt giữ của mình.

**Lý do ưu tiên.** Quyền ghế và giới hạn mỗi tài khoản phải đúng trước khi có thể mở đặt vé thật.

**Kiểm thử độc lập.** Gửi đồng thời các xác nhận được kiểm soát trên cùng suất và khác suất, rồi đối chiếu quyền sở hữu từng ghế, từng tài khoản và kết quả của từng yêu cầu.

| Mã | Điều kiện và thao tác | Kết quả kỳ vọng |
| --- | --- | --- |
| AC-07 | Hai hoặc nhiều tài khoản đủ quyền cùng xin một ghế đang trống, hoặc hai tài khoản xin hai tập ghế giao nhau. Không có sự cố hay điều kiện từ chối khác của B-01. | Đúng một yêu cầu ghi trọn tập ghế, một hold, một đơn chờ và kết quả thành công tương ứng. Mỗi yêu cầu thua có kết quả từ chối và không tạo hold, đơn chờ hay quyền ghế, kể cả ghế riêng của tập thua. Core không tự đổi ghế. Khách có thể xem lại sơ đồ để chọn lại. |
| AC-08 | Hai tài khoản xin hai tập ghế trống không giao nhau tại một suất đang nhận giữ. Mọi điều kiện khác của B-01 đều hợp lệ, không có tranh chấp độc lập như tranh lượt voucher. | Cả hai ghi đủ tập ghế của mình, mỗi yêu cầu có đúng một hold, một đơn chờ và kết quả thành công tương ứng. |
| AC-09 | Một tài khoản gửi hai xác nhận khác nhau đồng thời, kể cả từ hai thiết bị và hai suất khác nhau. Thử thêm khi tài khoản đã có lượt giữ còn hiệu lực. | Tối đa một lượt giữ còn hiệu lực. Nếu trước đó chưa có hold và mọi điều kiện khác của B-01 đạt, đúng một yêu cầu tạo đủ hold, đơn chờ và kết quả thành công. Yêu cầu thua hoặc bị chặn vì hold đang hiệu lực không tạo hold, đơn chờ hay quyền ghế mới. Lượt hiện hành giữ nguyên tập ghế và hạn. Khách có thể tiếp tục lượt đó hoặc xác nhận bỏ qua B-08. |

### US3 — Tiếp tục đúng lượt giữ sau gián đoạn hoặc hết hạn (P1)

Là khách mất phản hồi, mở kênh khác hoặc quay lại sau khi hết hạn, tôi muốn biết lượt giữ thật đang ở trạng thái nào để quyết định bước tiếp theo.

**Lý do ưu tiên.** Mất phản hồi và chuyển kênh có thể xảy ra sau khi lựa chọn đã có hiệu lực. Khách cần trạng thái đúng và thời hạn gốc trước khi mua.

**Kiểm thử độc lập.** Chủ động làm mất phản hồi, tra cứu theo mã thao tác cũ rồi đổi kênh với cùng tài khoản. Thử cả trước và tại thời điểm hết hạn, kể cả khi dọn trạng thái chậm.

| Mã | Điều kiện và thao tác | Kết quả kỳ vọng |
| --- | --- | --- |
| AC-10 | Core đã ghi thành công nhưng khách chưa nhận phản hồi. Khách tra cứu thao tác cũ hoặc gửi lại đúng mã và nội dung sau khi tra cứu, kể cả khi đề xuất đã hết hạn hoặc suất đã qua T−5. | Khi còn quyền, khách tìm lại cùng kết quả đã ghi, cùng mã hold, mã đơn, hạn gốc và trạng thái hiện hành. Không phát sinh hold, đơn hay lần ghi thành công thứ hai. Nếu chưa rõ, kênh báo đang chờ xác minh và tiếp tục tra mã cũ. Điều kiện quyền của AC-16–17 vẫn áp dụng. |
| AC-11 | Gửi lại tuần tự và đồng thời cùng mã/cùng nội dung khi lệnh đang xử lý hoặc đã thành công. Thử cùng mã/khác nội dung, khác chủ thể và tra theo loại lệnh khác. | Lệnh đang xử lý trả trạng thái đang xử lý. Lệnh đã thành công trả kết quả gốc theo quyền và không ghi thêm. Khác nội dung trong cùng phạm vi bị từ chối. Chủ thể hay loại lệnh không khớp không truy ra kết quả gốc, không cấp thêm quyền và không thay xác nhận riêng của lệnh khác. |
| AC-12 | Khách mở kênh khác bằng cùng tài khoản, kể cả khi kênh đích không có mã thao tác. | Sau khi xác thực, khách có thể tra lượt giữ đang hiệu lực của tài khoản và tiếp tục với cùng mã, suất, ghế và hạn. Chuyển kênh không phát sinh lệnh giữ mới. |
| AC-13 | So sánh ngay trước, tại đúng và sau thời điểm hết hạn đối với lượt chưa giải phóng hoặc chuyển thành quyền vé. Thử gửi lại thao tác cũ khi trình dọn chưa chạy, rồi thực hiện một xác nhận mới khi suất còn mở và ghế khả dụng. | Lượt giữ chỉ còn hiệu lực trước hạn gốc. Tại hạn, Core trả trạng thái hết hạn và ngừng cấp quyền theo lượt đó. Gửi lại thao tác cũ không giữ lại ghế. Lệnh mới đủ điều kiện xác nhận và tiếp nhận của B-01 có thể giữ ghế nếu ghế chưa có quyền khác. |
| AC-14 | Core bị ngắt trước ghi bền, sau ghi bền nhưng trước phản hồi, hoặc sau khi khách đã nhận phản hồi. | Trước ghi bền không có hold hoặc đơn chờ mồ côi, quyền ghế dở hay kết quả thành công giả. Hai ca đã ghi vẫn tra được theo quyền cùng một kết quả gắn đúng hold và đơn, với trạng thái hiện tại và hạn gốc. Nếu mất phản hồi hoặc gửi lại sau restart, không nhân bản bất kỳ phần nào của kết quả. |
| AC-15 | Khách bàn giao sang B-08 hoặc B-05/B-06. Thử khi hold hợp lệ, đã bỏ, đã hết hạn, khi suất chờ hủy, và khi mua đã bắt đầu hợp lệ nhưng kết quả chưa rõ. | B-08 nhận đúng lượt và kiểm điều kiện mua trước khi giải phóng. B-05 chỉ bắt đầu trước T khi hold còn hiệu lực và suất còn cho phép. Giao dịch đã bắt đầu hợp lệ trước khi tạm dừng vẫn do B-06 xử lý theo Q47, chỉ phát hành nếu Core xác minh đủ điều kiện và còn quyền ghế. Hết hold không kết luận mua thất bại hay dừng đối soát. |
| AC-19 | Thao tác X bị Core từ chối dứt khoát vì ghế không khả dụng. Sau khi ghế khả dụng, chủ thể đủ quyền gửi lại đúng X và nội dung. Sau đó khách chủ động xác nhận lại với mã mới, thử báo giá cũ còn hợp lệ và báo giá đã hết hạn hoặc thay đổi nội dung. | Gửi lại X vẫn trả từ chối đã ghi, tạo 0 hold, đơn và quyền mới. Ý định mới dùng xác nhận và mã mới đủ điều kiện B-01. Có thể dùng báo giá cũ chỉ nếu còn hiệu lực, chưa tiêu thụ và còn đúng, nếu không phải lấy và xác nhận báo giá mới. Lệnh cũ chưa rõ không được đổi thành ý định mới để phục hồi. |
| AC-20 | B-08 giải phóng hợp lệ hoặc B-06 chuyển thành quyền vé trước hạn gốc. Tra lượt giữ của chủ, thử yêu cầu mới hợp lệ trên tập ghế khác, rồi để việc dọn lượt cũ chạy. | Lượt cũ không còn tính đang giữ ngay khi giải phóng/chuyển quyền có hiệu lực. Giới hạn mỗi tài khoản được xét theo lượt còn hiệu lực. Dọn lượt cũ bảo toàn mọi quyền vé và quyền giữ khác. Ghế có quyền vé hiện hành vẫn không được giữ lại. |
| AC-21 | Đề nghị hủy suất bị bác. Thử suất trước T−5 đã đủ điều kiện mở, suất đã tới T−5 và suất còn lý do dừng khác. Thử cả hold còn hiệu lực và hold đã hết hạn trong khi chờ duyệt. | Chỉ mở lại thao tác đủ điều kiện hiện hành. Giữ mới vẫn đòi trước T−5 và suất còn nhận giữ. Bắt đầu B-05 vẫn đòi trước T, lượt giữ còn hiệu lực và đủ điều kiện mua. Lượt còn hiệu lực giữ hạn gốc. Lượt đã hết hạn không hồi sinh và lý do dừng khác vẫn có hiệu lực. |

### Trường hợp biên

- Giới hạn 6 tính theo ghế vật lý. Một cặp Sweetbox dùng hai trong sáu chỗ, theo cặp của sơ đồ áp dụng đúng cho suất. Phòng có thể có hơn 64 ghế.
- Quyền đang giữ của người khác và quyền vé đang có hiệu lực đều khiến ghế không khả dụng. Hết hạn một lượt giữ không giải phóng quyền của lượt hoặc vé khác.
- Mốc đóng nhận giữ mới dùng giờ bắt đầu niêm yết T và giờ Core lúc ra quyết định. Một yêu cầu gửi trước mốc nhưng được Core xét sau mốc vẫn bị từ chối giữ mới.
- Mất phản hồi sau ghi khác với Core đã xác nhận từ chối. Cần xác định kết quả thao tác cũ trước khi bắt đầu lại. Ý định mới chỉ được xét theo điều kiện xác nhận và tiếp nhận của B-01.

## Yêu cầu

### Yêu cầu chức năng

| Mã | Bắt buộc | Truy vết |
| --- | --- | --- |
| FR-01 | B-02 chỉ phát sinh quyền giữ sau khi khách xác nhận đúng nội dung và phiên bản Core đã kiểm trong B-01, gồm suất và danh sách ghế. Buaa chỉ đọc theo quyền và tạo đề xuất. App/BFF thực thi lệnh dưới danh tính khách sau xác nhận rõ ràng. Core kiểm lại quyền, nội dung và điều kiện lúc thực thi. Agent không trực tiếp ghi hold. Credential có quyền giao dịch rộng của khách không được cấp cho model hoặc đưa vào checkpoint Agent. Kênh chat chỉ báo giữ thành công từ kết quả Core đã được xác minh. | BR-04, BR-17, Constitution II, B-01 FR-03/12 · AC-01–02, AC-18 |
| FR-02 | Core kiểm phiên hiện hành và quyền đối với lệnh tạo, tra hold, đơn và kết quả thao tác, kể cả khi gửi lại. Khách phải đăng nhập và xác minh email để giữ ghế. Tài khoản đang chờ đóng không được tạo hold/đơn mới. Khi thiếu căn cứ kiểm phiên hiện hành, Core tạm chặn yêu cầu cần tài khoản, không tạo hold/đơn mới hoặc trả dữ liệu riêng. Token còn hạn không tự đủ căn cứ trong lúc suy giảm. Thu hồi đã có hiệu lực tại Core trước khi ghi nhận thì chặn lệnh thuộc phạm vi thu hồi. Nếu Core đã ghi thành công trước thu hồi thì bảo toàn kết quả. Phiên hết hạn, bị thu hồi hoặc mất căn cứ xác minh không tự hủy, gia hạn hay phát lại giao dịch. Tra cứu lại vẫn cần phiên hiện hành và đúng quyền. | BR-02, B-01 FR-01, A-05, NFR-SEC-01 §9.14.14–15 · AC-04, AC-11–12, AC-16–17 |
| FR-03 | Core kiểm suất còn nhận giữ, đúng sơ đồ của phòng gắn với suất, 1–6 ghế phân biệt, đủ mỗi cặp Sweetbox được chọn và mọi ghế có thể bán. | BR-03–04, BR-18 · AC-01, AC-03, AC-05–06 |
| FR-04 | Core giữ đủ đúng tập ghế trong cùng kết quả nguyên tử của lệnh tạo đơn B-01. Thành công ghi đúng một hold, một đơn chờ gắn hold và một kết quả thành công bền vững tương ứng. Lệnh thua hoặc bị từ chối không tạo hold, đơn chờ mới hay quyền ghế từng phần, kể cả khi điều kiện riêng của B-01 không đạt. Không tồn tại hold hoặc đơn chờ mồ côi do lần tạo này, hay kết quả thành công thiếu trạng thái tương ứng. Cùng một ghế/suất chỉ có tối đa một quyền giữ hoặc vé hiện hành. Tra cứu và chống lặp bảo toàn kết quả chung sau mất phản hồi hoặc restart. | BR-04, B-01 FR-04/06/10/15, Feature 004 · AC-01, AC-07–10, AC-14, AC-19 |
| FR-05 | Core cho phép tối đa một lượt giữ còn hiệu lực trên toàn tài khoản, xuyên kênh, phiên và suất. Yêu cầu mới không được thay thế, bỏ hoặc gia hạn lượt hiện hành. Lượt đã hết hạn, được B-08 giải phóng hợp lệ hoặc được B-06 chuyển thành quyền vé không còn tính vào giới hạn lượt giữ còn hiệu lực. | BR-04–06, B-01 FR-05 · AC-09, AC-12–13, AC-20 |
| FR-06 | Core trả mã lượt giữ, hạn gốc và căn cứ giờ Core. Hạn bằng thời điểm Core tạo lượt giữ cộng 300 giây. Lượt hết hiệu lực từ đúng hạn, kể cả khi dọn muộn. Gửi lại, chuyển kênh hoặc sự cố không đổi hạn gốc. Dọn lượt cũ không được giải phóng quyền vé hoặc quyền của lượt khác. | BR-04–06, Q49, B-01 FR-05 · AC-01, AC-05, AC-09–10, AC-12–14, AC-20–21 |
| FR-07 | Core từ chối giữ mới từ đúng T−5 phút hoặc khi suất dừng nhận giữ, gồm lúc chờ duyệt hủy. Sau khi đề nghị hủy bị bác, Core chỉ mở lại thao tác vẫn đủ điều kiện hiện tại, gồm các mốc thời gian và mọi lý do dừng khác. Không hồi sinh hoặc gia hạn hold cũ. Cập nhật phim, giờ, phòng và sơ đồ phải tuân BR-18 và nhất quán với quyết định giữ. | BR-12, BR-18, Q32–Q33, Q45/Q47–49, B-01 FR-05 · AC-05–06, AC-15, AC-21 |
| FR-08 | Mã thao tác B-01 ổn định theo chủ thể và loại lệnh, gắn với nội dung đã xác nhận. Sau kiểm quyền, gửi lại cùng phạm vi và nội dung trả trạng thái đang xử lý, kết quả thành công gốc hoặc kết quả từ chối dứt khoát đã ghi, tương ứng trạng thái thao tác. Cùng phạm vi và mã nhưng khác nội dung bị từ chối. Sai chủ thể hoặc loại lệnh không truy được kết quả gốc, không cấp quyền ghi và không thay xác nhận của lệnh khác. Khi mất phản hồi, tra mã cũ trước và dùng lại đúng mã/nội dung nếu Core cho tiếp tục cùng lệnh. | Feature 004, B-01 FR-06 và hợp đồng đã duyệt, NFR-COR-01 · AC-10–11, AC-13–14, AC-17, AC-19 |
| FR-09 | Khách có phiên hiện hành và đúng quyền có thể lấy lượt giữ còn hiệu lực khi đổi kênh và tra kết quả thao tác theo hợp đồng B-01. Core phân biệt kết quả gốc với quyền hiện hành. Khi chưa rõ, kênh báo chưa xác định và tra thao tác cũ. Ý định mới sau kết quả dứt khoát cần xác nhận rõ ràng và mã mới được tiếp nhận theo B-01. Sau từ chối dứt khoát, chỉ dùng lại báo giá còn hiệu lực, chưa tiêu thụ và còn đúng nội dung/điều kiện. Khi nội dung đổi hoặc báo giá đã tiêu thụ/hết hạn, dùng báo giá mới theo B-01. Việc kết thúc tra cứu kết quả cũ không cho phép lệnh cũ mở lại thành lệnh mới. | BR-05, B-01 FR-03/06/12 và hợp đồng đã duyệt · AC-10–14, AC-16–17, AC-19 |
| FR-10 | B-01 nhận mã, chủ thể, suất, tập ghế, trạng thái và hạn có thẩm quyền để gắn đơn. B-08 nhận cùng lượt khi khách xác nhận bỏ. B-05/B-06 kiểm quyền giữ và trạng thái mua theo luồng riêng. Chờ hủy chặn bắt đầu B-05 theo Q45. B-06 tiếp tục xử lý giao dịch đã bắt đầu hợp lệ theo Q47. Hết hạn không tự kết luận giao dịch mua thất bại. | BR-05–06, BR-12, BR-18, Q45/Q47–49 · AC-01, AC-13, AC-15, AC-20–21 |

### Thực thể chính

- **Lượt giữ ghế (hold)** gắn một tài khoản, một suất và toàn bộ tập ghế đã xác nhận. Hạn hết hiệu lực là một thời điểm tuyệt đối do Core cấp.
- **Quyền ghế theo suất** xác định ghế đang khả dụng, được giữ hay có quyền vé đang hiệu lực. Trạng thái ghi nhận của lượt giữ và quyền ghế tại thời điểm đọc có thể khác khi trình dọn chạy chậm.
- **Thao tác đã xác nhận** có định danh ổn định và nội dung đã được kiểm, dùng để tra lại kết quả và phân biệt lần thử lại với lựa chọn mới.
- **Đơn chờ mua** thuộc B-01, liên kết đúng lượt giữ. Trạng thái giữ ghế và trạng thái mua có vòng đời riêng.

## Tiêu chí thành công

| Mã | Kết quả đo được | Điều kiện đo và bằng chứng |
| --- | --- | --- |
| SC-01 | Không có hold từng phần, quyền trùng, hai hold còn hiệu lực trên cùng tài khoản, hold/đơn chờ mồ côi hay kết quả thành công thiếu hold hoặc đơn. Mỗi vòng tranh chấp hợp lệ có một kết quả thành công nhất quán và các lệnh thua tạo 0 hold/đơn/quyền ghế mới. Hai tập rời thành công trong đối chứng đủ mọi điều kiện B-01. | NFR-COR-01 · AC-01, AC-07–09, AC-14. Một ghế đơn, 20 tài khoản đồng thời trong 10 vòng. Hai tập giao nhau, hai tài khoản trong 10 vòng. Bổ sung hai suất cùng tài khoản và tập rời không tranh điều kiện độc lập. Đối chiếu quyền ghế, hold, đơn chờ và kết quả từng lệnh. |
| SC-02 | 100% ca thử hợp lệ nhận đúng tập đã xác nhận và hạn gốc đúng 300 giây theo giờ Core. Không có lượt mới tại/sau T−5 hay quyền theo lượt cũ tại/sau hạn. Không có thay đổi quyền từ xác nhận sai hoặc thiếu quyền. Sau giải phóng/chuyển quyền, 0 lượt cũ còn tính là đang giữ và 0 quyền vé bị dọn nhầm. Khi bác đề nghị hủy, 0 lượt cũ hồi sinh hay được gia hạn. | AC-01–06, AC-13, AC-15, AC-18, AC-20–21. Ma trận quyền, sơ đồ, Sweetbox, trạng thái suất và các mốc trước/đúng/sau. Đối chiếu giờ Core, hạn, trạng thái hold và quyền từng ghế. |
| SC-03 | Không có hold/đơn trùng, gia hạn, giữ lại ghế đã hết hạn, lộ dữ liệu ngoài quyền hay thay đổi kết quả từ chối dứt khoát khi gửi lại, mất phản hồi và đổi kênh. | NFR-COR-01 · AC-10–14, AC-19. Chạy 10 vòng cho mỗi nhóm B-02: gửi lặp cùng thao tác và mất phản hồi sau ghi bền. Đối chiếu từng lần ghi, tra cứu, mã hold/đơn và hạn. Bao gồm đang xử lý, thành công, từ chối dứt khoát, khác nội dung, sai chủ thể hoặc loại lệnh và đổi kênh. |
| SC-04 | Trong từng bài restart Core, khôi phục được bước giữ/tra cứu thuộc hành trình đặt trực tiếp trong tối đa 5 phút từ lúc ngắt tiến trình. Có 0 kết quả ghi bền bị mất, 0 bản sao hoặc trạng thái mồ côi và 0 quyền giữ sai. | NFR-DUR-01 · AC-14. Ba mốc ngắt, cùng dữ liệu và phụ thuộc nguyên vẹn. Ghi bằng chứng mốc ngắt, mốc ghi bền và phản hồi, đối chiếu outcome với hold, đơn và quyền trước/sau. Hold hết hạn khi gián đoạn vẫn theo hạn gốc. B-01 và downstream kiểm chung hành trình đầy đủ. |
| SC-05 | Trong bài tải hỗn hợp đã duyệt, p95 tạo lượt giữ kèm lập đơn ≤ 2 giây và lỗi hệ thống < 1%, đồng thời không vi phạm SC-01 hoặc SC-03 trong các lượt đo. | NFR-COR-01. Dùng phép đo tích hợp B-01 với 20 phiên ổn định trong 10 phút sau tăng tải 60 giây, gồm 16 duyệt và 4 đặt vé. Báo riêng từ chối nghiệp vụ hợp lệ và lỗi hệ thống, theo phương pháp/cỡ mẫu của NFR. |
| SC-06 | 0 lệnh tạo hold/đơn hoặc lần đọc riêng được cấp khi Core thiếu căn cứ phiên hiện hành. 0 lệnh thuộc phạm vi ghi thành công sau thu hồi có hiệu lực. 0 kết quả đã ghi trước bị đảo, gia hạn hay nhân bản chỉ do phiên. 0 lần Agent trực tiếp ghi hoặc báo giữ thành công thiếu kết quả Core đã xác minh. | NFR-SEC-01 §9.14.14–15, Constitution II · AC-16–18. Đối chiếu quyết định quyền theo phạm vi, thứ tự hiệu lực tại Core, trạng thái bền vững và phản hồi. Bao gồm đối chứng hợp lệ, khác phạm vi, và ranh giới quyền/credential trong chat. |

## Giả định, phụ thuộc và điểm bàn giao

| Nguồn | B-02 cần hoặc bàn giao |
| --- | --- |
| [A-02](../009-email-verification/spec.md) | Tình trạng xác minh email có thẩm quyền của tài khoản đang đặt. Khi thiếu, khách qua A-02 rồi quay lại chọn/xác nhận theo tình trạng suất mới nhất. |
| [A-05](../008-password-recovery/spec.md) và [NFR-SEC-01 §9.14.14–15](../nfr/security.md#91414-quyền-khách-hàng-khi-không-xác-minh-được-phiên-hiện-hành) | B-02 dùng kiểm quyền hiện hành và thu hồi của B-01/A-05. Identity sở hữu vòng đời phiên, Core quyết định quyền đối với giao dịch và tài nguyên. |
| [M-03 và M-04](../../03-product/use-case-descriptions.md#vận-hành-và-quản-trị) | Sơ đồ được áp dụng cho suất, cặp Sweetbox, tình trạng ghế, lịch và điều kiện mở bán có thẩm quyền. Race với sửa suất phải giữ BR-18. Quy trình quản lý phòng và lịch ở use case sở hữu. |
| [B-01](https://github.com/NhiBuaa/movie-booking-agent/pull/31) | Chủ sở hữu xác nhận mua, bản ghi đơn chờ và hợp đồng gọi từ các kênh. B-02 cung cấp quyết định giữ ghế trong cùng lần ghi với đơn chờ và dùng kết quả thao tác B-01 để phục hồi. Hai feature dùng chung một nguồn hợp đồng, một lần ghi và một bộ kiểm tích hợp. [Spec đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/43926e900198b4c69e11cceabd624ffd2c72541f/docs/05-specs/010-booking-order/spec.md) và [hợp đồng thuộc Plan đã duyệt](https://github.com/NhiBuaa/movie-booking-agent/blob/c1cb2166db1c13db814cc37c6c25f995adc4d766/docs/05-specs/010-booking-order/contracts/booking.md) là căn cứ cho quyền, xác nhận và chống xử lý lặp. |
| [B-08](../../03-product/use-case-descriptions.md#b-08--hủy-lượt-giữ-ghế-chưa-thanh-toán) | Dùng mã giữ, chủ và trạng thái hiện hành. Khách chủ động xác nhận bỏ. B-08 kiểm điều kiện mua và trả trạng thái giải phóng/hết hạn nhất quán. |
| [B-05](../../03-product/use-case-descriptions.md#b-05--thanh-toán-đơn) và [B-06](../../03-product/use-case-descriptions.md#b-06--xử-lý-kết-quả-thanh-toán-và-phát-hành-vé) | Dùng liên kết đơn–hold và hạn gốc do Core ghi. B-05 dùng quyền còn hiệu lực và mốc trước T để bắt đầu mua. B-06 kiểm nhận kết quả và quyền ghế trước khi phát hành, gồm đối soát kết quả chưa rõ và nhánh 0đ theo điều kiện riêng. |

**Đối chiếu hiện trạng.** Trên commit nền [`171ee8c516bd31ec621fe2a70575630577d3ccce`](https://github.com/NhiBuaa/movie-booking-agent/commit/171ee8c516bd31ec621fe2a70575630577d3ccce), [đường giữ ghế Web](../../../apps/customer-web/src/app/api/hold/route.ts) gọi [bộ giữ mẫu trên Web](../../../apps/customer-web/src/server/hold-adapter.ts). A-02 đã có kiểm xác minh tại Web. Đây là bằng chứng đọc mã về đường hiện có. Điều kiện xác nhận quyền ghế, tranh chấp giữa các kênh và phục hồi phải được kiểm trên Core có thẩm quyền khi triển khai.

**Phạm vi quyết định ở Plan.** Hòa giải [luồng TX-01](../005-data-design/transactions.md#tx-01-giữ-ghế-nhanh-và-chống-tranh-chấp-seat-hold--concurrency-control) và [thiết kế dữ liệu Core](../005-data-design/databases/cinema-core.md) với bề mặt tạo đơn dùng chung của B-01. Áp dụng hợp đồng và vòng đời thao tác đã duyệt của B-01 cho bước giữ, gồm điều kiện tiếp nhận, đọc lại và lưu kết quả. Chi tiết phối hợp và kiểm trên dữ liệu thật thuộc Plan. Công cụ gây lỗi, topology thử và phép đo là lựa chọn của Plan. Các quyết định rộng hơn về đổi ghế và lịch vẫn thuộc OPEN-05.

**Nguồn kiểm chứng.** [Quyết định ranh giới service, mã thao tác và giao dịch Core](../004-service-decomposition/decisions.md), [NFR-COR-01 và NFR-DUR-01](../nfr/recovery-and-correctness.md). Bài phục hồi sau mất dữ liệu Core NFR-DR-01 thuộc phạm vi vận hành riêng.
