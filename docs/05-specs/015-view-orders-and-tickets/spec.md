# Feature Specification: B-07 — Xem đơn và vé

**Feature Branch** `docs/view-orders-and-tickets`

**Mã và phiên bản** B-07 · v0.2 · 2026-12-02

**Status** Draft

**Nguồn sở hữu** [Mô hình sản phẩm](../../03-product/use-cases.md), [mô tả B-07](../../03-product/use-case-descriptions.md#b-07--xem-đơn-và-vé) và [thuật ngữ](../../../GLOSSARY.md). Cinema Core sở hữu quyết định về đơn, vé, quyền từng ghế, quyền nhận combo và kết quả tiền.

**Input** Khách xem lịch sử, chi tiết đơn và vé đúng quyền trên Customer Web và Customer Mobile, kể cả khi kết quả mua chưa rõ hoặc quyền của từng ghế đã thay đổi. Customer Mobile hỗ trợ lưu vé đã phát hành để xuất trình khi điện thoại mất mạng.

**Phạm vi áp dụng.** S20 là điểm vào lịch sử và chi tiết đơn trên Web, với S16 là mặt xuất trình vé. Mobile cung cấp tác vụ tương đương bằng điều hướng phù hợp iOS và Android, gồm bản vé đã lưu để xuất trình. [DESIGN.md](../../../DESIGN.md#8-ma-trận-dữ-kiện-màn-hình-nghiệp-vụ-screen-by-screen-blueprint) và [chuẩn chuyển động](../../04-standards/motion-design.md) định hướng S20/S16. Ba nhóm vé S20 “Sắp xem”, “Đã xem”, “Đã hủy” phục vụ duyệt vé đã mua. Đơn chờ và kết quả chưa rõ có nhãn riêng, còn đơn có kết quả khác nhau giữa các ghế luôn thể hiện phần cụ thể. Khách có thể nhận biết trạng thái bằng chữ.

B-07 là luồng tra cứu và xuất trình. Các thao tác mua, đổi/hủy ghế, soát vé, ghi nhận giao combo, duyệt hủy, hoàn tiền và đóng tài khoản thuộc các use case sở hữu tương ứng. Đơn/chi tiết trên Web cần kết nối để đọc từ Core. Quyền ngoại tuyến chỉ áp dụng cho bản vé trên Customer Mobile. Tra cứu đơn/vé qua Buaa thuộc đợt riêng. Khi đặc tả đợt đó, áp dụng kiểm phiên và quyền chủ đơn từ Core, chỉ gửi kết quả tối thiểu đúng quyền theo BR-34, giữ QR, chữ ký và hồ sơ đầy đủ ngoài dữ liệu gửi tới mô hình. Khách xem chi tiết và QR trên màn hình trực tiếp có kiểm quyền. Xem [đặc tả luồng hội thoại](../conversational-booking.md).

## Clarifications

### Session 2026-12-02

- Q: Tra cứu Buaa thuộc cùng đợt triển khai B-07 hay đợt riêng? → A: Đợt này gồm Customer Web và Customer Mobile trực tiếp. Tra cứu qua Buaa sang đợt riêng.
- Q: Khi phiên online hết hạn thông thường và điện thoại mất mạng, việc mở vé đã lưu có cần một bước xác minh cục bộ riêng không? → A: Không. Chủ sản phẩm chọn dùng ngữ cảnh cục bộ của đúng tài khoản đã xác minh khi lưu trên thiết bị đã mở khóa, với bản lưu đủ điều kiện. Đăng xuất, đổi tài khoản hoặc thu hồi đã xác nhận chặn truy cập theo FR-010. Thời hạn lưu, sinh trắc học và cơ chế kỹ thuật còn cần quyết định riêng.

## User Scenarios & Testing

### User Story 1 - Xem lịch sử và mở đúng đơn của mình (Priority: P1)

Khách đã đăng nhập mở S20 hoặc điểm vào tương đương trên Mobile, xem đơn của mình theo dòng thời gian và mở chi tiết khi cần biết tình trạng mua.

**Why this priority**. Quyền xem đơn phải được bảo vệ xuyên suốt, từ danh sách đến khi mở trực tiếp một đơn hoặc vé.

**Independent Test**. Dùng hai tài khoản, tập đơn vượt một đợt tải và tài khoản đối chứng chưa có đơn. Thử qua lịch sử, liên kết trực tiếp và khôi phục phiên sau lỗi.

**Acceptance Scenarios**

1. **AC-01** — Với một tập đơn cố định của hai khách, chủ đơn mở lịch sử rồi xem thêm đến cuối. Các đơn của chính khách xuất hiện theo thứ tự mới trước, mỗi đơn đúng một lần, kể cả khi nhiều đơn cùng thời điểm tạo. Chi tiết mở đúng đơn và khớp thông tin suất, rạp, ghế, tổng tiền từ Core.
2. **AC-02** — Khi khách đã xác thực yêu cầu mã đơn/vé sai chủ hoặc mã không tồn tại, cả hai nhận cùng kết quả công khai “Không tìm thấy”, không lộ đơn, vé, QR hoặc sự tồn tại của bản ghi. Thiếu phiên thì yêu cầu đăng nhập trước khi đọc. Người chỉ cầm QR chung có thể xuất trình tại rạp. Khi người đó mở chi tiết của chủ đơn, hệ thống từ chối.
3. **AC-03** — Với tài khoản đang chờ đóng còn phiên hợp lệ, khách vẫn xem được các đơn cũ thuộc quyền, QR đủ điều kiện và khoản hoàn liên quan. Đơn của khách khác vẫn bị chặn. B-07 không mở lại quyền mua mới hoặc đổi điểm.
4. **AC-04** — Với tài khoản chưa có đơn, chỉ hiện trạng thái trống sau khi Core đọc thành công. Khi mất kết nối lúc xem thêm, kết quả đã đọc đúng quyền vẫn được đánh dấu theo độ mới, lần đọc thêm báo lỗi và có cách thử lại. Khi phiên đã bị thu hồi hoặc không xác minh được quyền hiện hành, yêu cầu trực tuyến mới bị chặn theo NFR-SEC-01 và không công bố dữ liệu riêng tư mới.

### User Story 2 - Hiểu trạng thái đơn và xuất trình đúng quyền còn lại (Priority: P1)

Khách mở lại đơn khi đang chờ kết quả hoặc khi cần vào rạp. Khách phân biệt phần còn sử dụng được, phần đã soát/hủy và tiến độ hoàn tiền.

**Why this priority**. Một trạng thái chung có thể che mất quyền từng ghế hoặc khiến khách tin rằng giao dịch chưa rõ đã thành công.

**Independent Test**. Cho Core lần lượt cung cấp các trạng thái đủ căn cứ và chưa rõ. Đối chiếu cả trạng thái gốc và thông tin khách thấy trước/sau mỗi thay đổi.

**Acceptance Scenarios**

1. **AC-05** — Với đơn chờ thanh toán, lần thu đang xử lý/chưa rõ hoặc xác nhận 0đ chưa rõ, đều có nhãn tương ứng với Core và không có QR. Redirect quay về, lỗi chờ phản hồi hoặc hết hold trong lúc đối soát không tự đổi kết quả mua sang thất bại hay thành công. Các đơn hết hạn/bỏ/thu thất bại dứt khoát hiển thị đúng phần Core đã kết luận, gồm trường hợp vẫn còn quyền tiếp tục của đơn.
2. **AC-06** — Với đơn có tiền hoặc 0đ đã phát hành, khi có bằng chứng Core hợp lệ đúng đơn và Core xác nhận còn quyền ghế có thể xuất trình hoặc quyền nhận combo hợp lệ, khách có thể mở QR chung. Chi tiết ghi rõ quyền dùng QR. Nếu chỉ có xác nhận tiền, bằng chứng thiếu/không hợp lệ/sai đơn, hoặc khoản thu muộn đã mất quyền ghế và không dẫn đến phát hành, khách không nhận QR. Khoản đã thu nhưng cần hoàn vẫn theo dõi riêng.
3. **AC-07** — Với đơn ba ghế đã phát hành, Core ghi A đã soát, B đã hủy, C còn quyền và đơn không còn quyền nhận combo. Chi tiết phân biệt đủ ba ghế. Khi nhân viên soát online, Core từ chối A/B và chỉ chấp nhận C nếu đáp ứng O-01/O-05. Sau khi Core xác nhận cả quyền xuất trình ghế và quyền nhận combo đều không còn, lịch sử vẫn xem được và nút xuất trình QR biến mất. Lịch sử soát vẫn xuất hiện nếu suất bị hủy sau đó.
4. **AC-08** — Với phần hủy được ghi nhận nhưng hoàn còn xử lý, khách thấy riêng phần bị ảnh hưởng, số tiền thực trả, số tiền hoàn và tiến độ đúng dữ liệu R-04, kể cả khi khoản hoàn là 0đ hoặc chưa có số tiền xác nhận. Chỉ khi Core xác nhận kết quả thì hiện đã hoàn. Phần giữ lại vẫn thể hiện đúng quyền và số tiền đã chốt. Hồ sơ chưa có ngày nhận tiền hiển thị “Chưa xác định”.
5. **AC-09** — Khi Core đọc lỗi sau một lần đọc thành công và phiên vẫn đủ điều kiện, nếu trình bày dữ liệu đã có thì hiện rõ thời điểm xác nhận lần cuối và tình trạng chưa cập nhật. Web không xuất trình QR từ dữ liệu cũ. Nếu chưa từng có dữ liệu thì báo gián đoạn và cho thử lại, không dùng đơn hoặc vé mẫu. Sau khi Core trả kết quả mới đúng quyền, màn hình hiển thị kết quả mới và bỏ nhãn dữ liệu cũ.

### User Story 3 - Mở bản vé đã lưu khi điện thoại mất mạng (Priority: P2)

Khách muốn lưu vé trên Customer Mobile khi còn mạng và mở lại trong rạp khi điện thoại không kết nối, với thông tin rõ về lần xác nhận gần nhất.

**Why this priority**. Khách vẫn cần xuất trình được vé, trong khi điều kiện vào rạp tiếp tục được kiểm online theo từng ghế.

**Independent Test**. Lưu vé hợp lệ trên iOS và Android, đóng app rồi mở ở chế độ máy bay. So sánh với trường hợp không lưu sẵn, mất khóa, đăng xuất và đổi sang tài khoản khác.

**Acceptance Scenarios**

1. **AC-10** — Chủ đơn có phiên hợp lệ chủ động lưu vé đã qua kiểm quyền và có bằng chứng Core phát hành, với QR đủ điều kiện xuất trình theo AC-06. Khi mở lại app lúc mất mạng, thiết bị đã mở khóa, app còn nhận diện đúng tài khoản đã xác minh khi lưu và bản lưu còn đủ điều kiện theo FR-009, khách mở được QR mà không cần bước xác minh riêng và thấy thông tin suất/rạp/phòng/ghế tối thiểu, nhãn “Vé đã lưu” và mốc Core xác nhận gần nhất. App nói rõ quyền hiện hành được kiểm online tại rạp. Khi mục đích còn lại của QR là nhận combo, vẫn dùng cùng bản vé lưu đủ điều kiện để xuất trình tại quầy. Kho vé không thêm hồ sơ combo ngoại tuyến. Lịch sử đơn đầy đủ, dữ liệu thanh toán và hồ sơ hoàn nằm ngoài bản lưu.
2. **AC-11** — Khi thiết bị còn khóa, app không để truy cập QR. Sau khi mở khóa thì áp dụng AC-10. Khi vé chưa lưu, bản lưu hỏng/không đọc được, bản lưu hết hạn hoặc app không xác định được đúng tài khoản đã xác minh khi lưu, không hiện QR. App hướng dẫn kết nối và xác thực lại để lấy bản mới. Sau khi cài lại hoặc khôi phục thiết bị, chỉ lấy lại bản vé theo quy tắc quyền hiện hành. Hạn bản lưu được kiểm riêng với hạn phiên đăng nhập.
3. **AC-12** — Khách chủ động đăng xuất hoặc chuyển tài khoản, kể cả khi offline và còn lượt đọc đang chạy. QR và dữ liệu tài khoản trước bị khóa hoặc xóa, biến mất ngay khỏi màn hình và không hiện khi Back, mở lại app hoặc có phản hồi đến muộn. Đăng nhập lại đúng tài khoản vẫn xem được sau xác thực online và kiểm quyền. Với đăng xuất lúc offline, app báo đúng tình trạng thu hồi từ xa.
4. **AC-13** — Nếu ghế đã soát/hủy hoặc combo hết quyền trong lúc điện thoại mất mạng, nhân viên vẫn kiểm quyền tương ứng qua Core online và từ chối phần đó. Sau khi có mạng, với phiên và chủ đơn đã được kiểm hiện hành, trạng thái có thẩm quyền mới cập nhật bản lưu hoặc làm QR cũ không còn xuất trình được. Nếu Core còn xác nhận một quyền xuất trình, QR đủ điều kiện vẫn có thể dùng theo quyền đó. Khi app nhận xác nhận phiên bị thu hồi, khác chủ hoặc mất quyền đọc đơn/vé, app khóa hoặc loại bỏ dữ liệu bị ảnh hưởng và bỏ phản hồi cũ đến muộn. Mất kết nối hoặc thiếu căn cứ xác minh phiên chặn lượt đọc trực tuyến mới, đồng thời áp dụng riêng điều kiện mở vé đã lưu.

### Kịch bản nghiệm thu bổ sung

1. **AC-14** — Với vé đã phát hành và chủ đơn đã được kiểm quyền, đối chiếu năm ca từ Core. Còn quyền ghế thôi thì QR dùng để xuất trình ghế. Còn quyền combo thôi, kể cả khi tất cả ghế đã soát, thì QR dùng tại quầy và màn hình vẫn ghi các ghế đã soát. Còn cả hai thì QR dùng cho cả hai mục đích. Không còn quyền nào thì ẩn QR. Khi combo hết ca, kể cả ca gắn ngày chiếu kéo qua 0 giờ, hiển thị hết quyền nhận và chỉ giữ QR nếu còn ghế đủ điều kiện. Một bản vé lưu còn đủ điều kiện có thể dùng để xuất trình cùng QR theo AC-10. Quầy kiểm quyền hiện hành online theo O-04. Khi có kết quả Core mới, áp dụng AC-13 cho bản lưu.
2. **AC-15** — Với đơn đã phát hành, Core xác nhận đổi một phần ghế thành công. Chi tiết thể hiện quyền ở ghế mới, không còn trình bày ghế cũ đã được thay như quyền hiện hành. Ghế ngoài tập đổi vẫn giữ nguyên quyền. Số tiền, ưu đãi, combo, điểm và khoản hoàn khớp trạng thái Core trước đổi nếu không có biến động nghiệp vụ khác. Đổi ghế không tạo nhãn hủy hoặc khoản hoàn. Với thất bại dứt khoát, quyền ghế cũ giữ nguyên. Với kết quả chưa rõ, hiển thị chưa xác nhận cho lần đổi, giữ rõ mốc của quyền gần nhất đã xác nhận và cho tra cứu lại. QR online chỉ dùng khi lần đọc có thẩm quyền vẫn xác nhận quyền xuất trình theo FR-006. Khi Mobile có mạng và nhận kết quả đổi đã xác nhận đúng quyền, cập nhật hoặc vô hiệu bản lưu theo quyền và QR mà Core cung cấp. Không kết luận QR phải đổi hay phải giữ nguyên.
3. **AC-16** — Hai lượt đọc cùng tài khoản, phiên và đơn trả kết quả ngược thứ tự cập nhật tại Core. Kết quả mới được ứng dụng chấp nhận trước. Chạy các ca Core đã cập nhật quyền ghế, đã vô hiệu QR do quyền ghế/combo thay đổi, và đã chuyển trạng thái hoàn. Khi kết quả cũ đến sau, màn hình giữ trạng thái và mốc xác nhận mới. QR đã bị vô hiệu không hiện lại. Bản lưu giữ dữ liệu mới hoặc trạng thái đã vô hiệu ngay cả khi mở lại app.
4. **AC-17** — Kiểm riêng hai mốc hết phiên khách hàng, sau 30 phút không hoạt động hợp lệ và tối đa 24 giờ tính từ lần xác thực/xác thực lại thành công gần nhất. Khi chạm một trong hai mốc, lần đọc trực tuyến mới trên Web/Mobile cần xác thực lại. Khi điện thoại mất mạng, nếu thiết bị đã mở khóa, app còn nhận diện đúng tài khoản đã xác minh khi lưu và bản lưu đáp ứng FR-009, khách vẫn mở được QR mà không cần một bước xác minh cục bộ riêng hoặc đăng nhập online lại. Hết phiên thông thường không tự xóa hoặc làm hết hạn bản vé lưu. Ca bản lưu hết hạn, đăng xuất, đổi tài khoản và thu hồi đã biết dẫn đến kết quả âm tương ứng ở AC-11–AC-13.
5. **AC-18** — Với QR do Core môi trường kiểm chứng cấp cho đơn thử, máy quét rạp đọc và nhận đúng mã khi vé được trình bày trên Customer Web, Customer Mobile iOS/Android online và Customer Mobile iOS/Android với bản lưu lúc điện thoại mất mạng. Mã vẫn đủ tương phản và giữ nguyên hình dạng theo S16. Đối chiếu khả năng đọc mã riêng với quyết định của Core về quyền ghế hoặc combo. Thiết bị nhân viên vẫn kết nối Core.

### Edge Cases

- Core có thể trả riêng trạng thái đơn, hold, kết quả tiền, quyền từng ghế, quyền nhận combo và tiến độ hoàn. Ví dụ hold đã hết nhưng tiền vẫn đang đối soát, hoặc hồ sơ hủy mới gửi trong khi ghế chưa bị vô hiệu. Không suy trạng thái của phần này từ phần khác.
- Sweetbox có thể là một dòng giá cho cặp ghế. Chi tiết vẫn tách kết quả soát theo từng ghế và không tự phân đôi tiền hoặc hoàn. Hủy suất có thể vô hiệu quyền và giữ lịch sử đã soát của cùng ghế.
- Khi có đơn mới trong lúc đang xem thêm, cập nhật danh sách có mốc rõ để không bỏ hoặc lặp đơn trong tập đang duyệt. Sau khi làm mới, khách thấy đơn mới theo đúng thứ tự.
- Trong lúc đang tải trang, đổi tài khoản, offline hoặc thiếu quyền, không chuyển nhầm sang trạng thái “chưa có đơn”. Khi lỗi kiểm phiên đã được xác định online, không dùng dữ liệu cũ để lách kiểm quyền. Bản lưu offline có sẵn chịu điều kiện riêng ở AC-10–AC-13 và AC-17.
- Khi app đi nền, quay lại từ link, mất mạng hoặc mở màn hình vé sau thay đổi quyền, độ mới hiển thị và khả năng xuất trình tuân thủ cùng quy tắc. Vé đã lưu không kéo dài hold, quyền vào rạp hoặc ca nhận combo.

## Requirements

### Functional Requirements

- **FR-001** — Kiểm phiên và dùng danh tính khách hiện hành. Core kiểm quyền chủ sở hữu ở mỗi lần đọc danh sách, trang tiếp theo, chi tiết hoặc vé. Mã đơn, địa chỉ email, QR, liên kết và phản hồi đã lưu không thay thế kiểm quyền. Khi không xác minh được phiên hiện hành, chặn yêu cầu trực tuyến mới cần quyền khách. (AC-01, AC-02, AC-04)
- **FR-002** — Trả cùng kết quả công khai cho mã sai chủ và mã không tồn tại, không lộ dữ liệu riêng. Duy trì quyền xem đơn cũ và quyền xuất trình đã có của khách chờ đóng tài khoản theo BR-38, với phiên hợp lệ và đúng chủ. (AC-02, AC-03)
- **FR-003** — Lịch sử hiển thị các đơn Core đã ghi nhận còn trong quyền xem của khách, mới trước, thứ tự ổn định khi cùng thời điểm, tải tiếp đến hết mà không bỏ/lặp đơn trong cùng tập lịch sử. Hỗ trợ đang tải, trống, lỗi, thử lại, hết kết quả và chưa đăng nhập/phiên đã hết. Không hiển thị QR trong danh sách lịch sử. (AC-01, AC-02, AC-04)
- **FR-004** — Tái sử dụng ngữ nghĩa đọc lại đơn đúng chủ của B-01. Chi tiết hiển thị mã đơn, phim/suất/rạp/phòng, ghế và quyền hiện hành theo Core, gồm kết quả đổi ghế đã xác nhận. Hiển thị dòng giá và tổng dựa trên dữ liệu Core, gồm combo/giảm giá nếu có. Số phải trả, số thực trả đã xác nhận và số tiền hoàn có nhãn riêng. Giữ cách biểu diễn Sweetbox và phần tiền đã chốt của Core. (AC-01, AC-05, AC-08, AC-15)
- **FR-005** — Phân biệt chờ thanh toán, đang xử lý/chưa rõ, kết quả dứt khoát, đã xác nhận mua và phát hành. Tra cứu lại là thao tác đọc. Giờ thiết bị, redirect, lỗi hoặc hold hết hạn không tự kết luận trạng thái tiền, phát hành hay quyền ghế. (AC-05, AC-06)
- **FR-006** — Chỉ cho xuất trình QR trên kết quả online sau khi xác minh bằng chứng Core phát hành cho đúng đơn và Core xác nhận còn ít nhất một quyền xuất trình, gồm quyền ghế hoặc quyền nhận combo. Hiển thị rõ mục đích xuất trình theo từng quyền. QR chung là phương tiện xuất trình. Core kiểm quyền rồi ghi nhận soát từng ghế theo O-01/O-05 hoặc giao combo theo O-04, đều online. Quyền combo, ca và kết quả giao do Core xác định riêng theo BR-13/BR-23. B-07 chỉ đọc và trình bày. (AC-06, AC-07, AC-10, AC-13, AC-14)
- **FR-007** — Hiển thị từng ghế và phân biệt quyền còn lại, đã soát, đã hủy, ghế đã thay khi đổi đã xác nhận và các trường hợp không còn quyền theo Core, kể cả kết quả hỗn hợp. Giữ lịch sử soát khi quyền sau đó bị vô hiệu. Tách trạng thái hồ sơ hủy, vô hiệu ghế và hoàn tiền. Hiển thị phần ảnh hưởng và tiền/tiến độ R-04 đã xác nhận. Không suy hoàn thành, số tiền hoặc ngày nhận tiền. (AC-07, AC-08, AC-15)
- **FR-008** — Phân biệt trạng thái Core vừa đọc, dữ liệu cũ có mốc xác nhận và chưa có kết quả. Khi Core gián đoạn, chỉ giữ trên màn hình dữ liệu đã đọc trong cùng ngữ cảnh còn quyền, gắn nhãn cũ, cho thử lại. Web cần kết quả có thẩm quyền để xuất trình QR. Mobile có riêng luồng mở bản lưu theo FR-009. Chặn đọc trực tuyến mới khi phiên hết hạn hoặc không kiểm được quyền hiện hành. Khi đăng xuất, đổi tài khoản hoặc có xác nhận phiên bị thu hồi/mất quyền đọc, ẩn dữ liệu bị ảnh hưởng và bỏ phản hồi đến muộn. Ngay trong cùng tài khoản, phiên và đơn, dữ liệu cũ không được ghi đè kết quả Core mới hơn đã xác nhận, khôi phục QR đã vô hiệu hoặc ghi đè bản lưu mới. Dữ liệu mẫu không thay thế dữ liệu riêng. (AC-02, AC-04, AC-09, AC-12, AC-13, AC-16, AC-17)
- **FR-009** — Customer Mobile cho chủ đơn chủ động lưu bản vé tối thiểu đã qua kiểm quyền và bằng chứng phát hành với QR đủ điều kiện xuất trình. Bảo vệ bản vé khi lưu và cách ly theo tài khoản theo ADR-0023. Cho mở bản lưu còn hạn và đọc được trên thiết bị đã mở khóa khi app còn nhận diện đúng tài khoản đã xác minh khi lưu và không có sự kiện chặn theo FR-010. Dùng ngữ cảnh tài khoản cục bộ đó ngay cả khi phiên online hết hạn thông thường. Luồng này không thêm bước xác minh cục bộ riêng. Giữ khả năng xuất trình offline khi kết quả Core gần nhất cho biết QR còn dùng cho ghế hoặc combo. Hiện nhãn bản lưu, mốc xác nhận gần nhất và chỉ dẫn kiểm online tại rạp. Bản lưu không xác nhận quyền hiện hành và không cấp chức năng giao combo ngoại tuyến. Bản thiếu, hỏng/không đọc được hoặc hết hạn yêu cầu lấy lại online. (AC-10, AC-11, AC-13, AC-14, AC-17)
- **FR-010** — Khóa hoặc xóa bản lưu và dữ liệu riêng liên quan ngay khi đăng xuất, đổi tài khoản hoặc nhận xác nhận thu hồi phiên hay mất quyền đọc. Chỉ lấy lại sau khi xác thực online và kiểm lại đúng chủ, đúng quyền. Phiên online của khách hết sau 30 phút không hoạt động hợp lệ hoặc tối đa 24 giờ từ lần xác thực/xác thực lại gần nhất. Hết phiên thông thường chỉ yêu cầu xác thực lại cho lượt đọc trực tuyến mới, đồng thời giữ quy tắc mở bản lưu ở FR-009. Khi kết nối lại và kiểm quyền hiện hành thành công, cập nhật hoặc vô hiệu bản lưu theo kết quả Core, gồm thay đổi do đổi ghế, soát, hủy và mất quyền nhận combo. Một lỗi kết nối hoặc thiếu căn cứ xác minh không tự xác nhận thu hồi, không làm mới bản lưu. (AC-11, AC-12, AC-13, AC-15, AC-16, AC-17)
- **FR-011** — Giữ luồng trực tiếp độc lập với tình trạng Buaa. Thông tin ghế, độ mới và lỗi có nhãn chữ, trạng thái có thể nhận biết bằng trình đọc màn hình, điều hướng được bằng bàn phím trên Web và điều khiển trợ năng trên Mobile; tôn trọng giảm chuyển động. (AC-04, AC-07, AC-09, SC-005, SC-008)
- **FR-012** — Đọc quyền ghế hiện hành sau đổi một phần hoặc toàn bộ khi Core xác nhận thành công theo BR-19. Giữ quyền của ghế ngoài tập đổi và dữ liệu đã chốt về tiền, ưu đãi, combo và điểm. Hiển thị đổi ghế riêng với hủy và hoàn. Kết quả đổi thất bại giữ quyền cũ. Kết quả chưa rõ được ghi là chưa xác nhận cho tới khi tra cứu lại. B-07 chỉ đọc kết quả B-09. Quy tắc chuyển quyền và xử lý QR của lần đổi thuộc OPEN-05. (AC-15)
- **FR-013** — Trình bày QR đúng hình dạng và đủ tương phản để máy quét rạp đọc được theo S16 trên Web và Mobile, gồm bản vé lưu Mobile khi điện thoại mất mạng. (AC-18)

### Key Entities

- **Đơn** — Đơn Core ghi nhận cho một chủ thể, gồm tham chiếu, thời điểm tạo, suất, phiên bản và số tiền tương ứng. Lịch sử là tập đơn hiện còn trong quyền xem.
- **Kết quả mua/phát hành** — Tình trạng hold, chờ tiền hoặc xác nhận 0đ và bằng chứng Core phát hành. Mỗi trạng thái có ý nghĩa riêng.
- **Quyền theo ghế** — Ghế hiện hành gắn với suất và lượt đặt, cùng lịch sử soát/vô hiệu. Khi Core xác nhận đổi, liên kết quyền ghế được thay và quyền ở ghế mới. Một trạng thái đổi ghế không mang nghĩa hủy vé.
- **Quyền nhận combo** — Quyền của đơn theo ca phục vụ gắn với ngày chiếu, có thể qua 0 giờ. Core xác định phần còn quyền và kết quả giao riêng với quyền ghế.
- **QR xuất trình** — Bằng chứng chung của lượt đặt. Nhân viên kiểm đúng quyền ghế hoặc quyền nhận combo với Core trước khi ghi nhận. Người cầm QR vẫn cần quyền chủ đơn để đọc dữ liệu tài khoản.
- **Thông tin hủy–hoàn** — Tóm tắt phần bị ảnh hưởng, trạng thái và khoản tiền từ Core/R-04 trong phạm vi chủ đơn được đọc.
- **Bản vé lưu** — Dữ liệu dẫn xuất tối thiểu của một vé đã phát hành, gắn đúng tài khoản, mốc xác nhận cuối và điều kiện cho phép mở cục bộ.

## Success Criteria

### Measurable Outcomes

- **SC-001** — Hai tài khoản và tập lịch sử nhiều đợt chứng minh mỗi chủ xem được 100% đơn thuộc quyền trong tập đối chứng, không trùng/bỏ sót, gồm trường hợp chờ đóng. 0 phản hồi lộ nội dung hoặc xác nhận sự tồn tại của đơn sai chủ. (AC-01–AC-04)
- **SC-002** — 100% ca chờ thanh toán, chưa rõ, hết hold, đã phát hành, soát/hủy một phần, hoàn đang xử lý và đổi ghế khớp dữ liệu Core theo đơn, ghế, combo và tiền. Cả năm ca quyền xuất trình ở AC-14 có mục đích QR đúng với Core. 0 QR xuất hiện khi thiếu căn cứ phát hành hoặc khi Core đã xác nhận không còn quyền xuất trình nào. (AC-05–AC-08, AC-14, AC-15)
- **SC-003** — Trong mọi ca gián đoạn Core, kết quả cũ có nhãn và mốc xác nhận hoặc màn hình báo chưa cập nhật được. Khi kết nối phục hồi, một lần đọc lại thành công hiển thị trạng thái mới. 0 vé mẫu xuất hiện thay cho kết quả. Trong các ca phản hồi sai thứ tự, 0 trạng thái hoặc bản lưu mới bị ghi đè và 0 QR đã vô hiệu xuất hiện lại. (AC-04, AC-09, AC-13, AC-16)
- **SC-004** — Trên iOS và Android, khách mở được bản vé đủ điều kiện sau khi khởi động lại app ở chế độ máy bay, gồm ca hết phiên online thông thường và QR chỉ còn mục đích trình tại quầy. 0 dữ liệu riêng sai tài khoản xuất hiện qua Back, đổi tài khoản, đăng xuất, mở lại hoặc phản hồi đến muộn. 0 bản lưu không đủ điều kiện được mở. Trong ma trận kiểm online, Core vẫn từ chối ghế đã dùng/hủy và quyền combo đã dùng/hết hiệu lực, kể cả khi điện thoại còn bản lưu cũ. (AC-10–AC-14, AC-17)
- **SC-005** — Đạt [NFR-ACC-01](../nfr/accessibility.md), gồm WCAG 2.2 AA cho Web và tiêu chí native áp dụng cho iOS/Android. Thiết kế kiểm reflow Web ở 320 CSS px/200% chữ, bàn phím, VoiceOver, TalkBack và các thông báo trạng thái. 0 tác vụ bị chặn trong ma trận được nghiệm thu.
- **SC-006** — Benchmark API Cinema Core cho các thao tác đọc lịch sử và chi tiết theo [NFR-COR-01 §9.15](../nfr/recovery-and-correctness.md#915-nfr-cor-01---tính-đúng-đắn-giao-dịch-khi-tranh-chấp-và-xử-lý-lặp). Đo từ gửi yêu cầu tới nhận đủ và kiểm kết quả API. Thời gian giao diện hiển thị nằm ngoài phép đo này. Ba đợt tải hỗn hợp độc lập đều phải đạt p95 nearest rank ≤ 1 giây, với tối thiểu 100 phản hồi thành công đúng nghiệp vụ trong pha ổn định cho mỗi thao tác mỗi đợt. Lỗi hệ thống < 1% cho từng thao tác và toàn bài theo từng đợt. Báo riêng từ chối đúng và lỗi. Giữ riêng mẫu và kết quả từng đợt và đối chiếu quyền cùng tính đúng đắn. Ánh xạ thao tác vào tải đo thuộc Plan. (AC-01, AC-02, AC-04)
- **SC-007** — 100% tổ hợp Web, Mobile iOS/Android online và bản lưu Mobile iOS/Android trong ma trận AC-18 được máy quét đọc đúng nội dung QR. Kết quả kiểm quyền của Core được ghi riêng. (AC-18)
- **SC-008** — Theo [NFR-REL-01](../nfr/ai-agent.md#95-nfr-rel-01---cô-lập-sự-cố-ai-khỏi-luồng-đặt-vé-trực-tiếp), 0 ca tra cứu trực tiếp bị chặn chỉ do Buaa lỗi khi Core và đường quyền khỏe. (FR-011)

## Assumptions

- **Lịch sử.** Dùng thời điểm Core ghi tạo đơn để sắp xếp dòng thời gian. Kích thước mỗi đợt và cách bảo toàn vị trí duyệt được chốt ở Plan. Khoảng lịch sử phụ thuộc dữ liệu Core còn giữ hợp lệ theo BR-38/OPEN-10.
- **Bản lưu.** Giữ đề xuất lưu chủ động. Chủ sản phẩm đã chọn điều kiện mở cục bộ theo FR-009. Giá trị hạn lưu, lựa chọn sinh trắc học và chi tiết triển khai mã hóa, lưu trữ, mở kho và quản lý khóa theo ADR-0023 còn để ngỏ. Mọi giá trị làm thay đổi quyền mở offline cần chủ sản phẩm duyệt trước áp dụng. Bản lưu không mở quyền ngoài QR đã phát hành hoặc thay đổi ca phục vụ, hạn phiên hay quyền vào rạp.
- **Vòng đời phiên.** [NFR-SEC-01 §9.14.1](../nfr/security.md#9141-phạm-vi-đăng-xuất-và-vô-hiệu-phiên) điều chỉnh đăng xuất chủ động và khóa/xóa dữ liệu phiên. [§9.14.8](../nfr/security.md#9148-nguyên-tắc-tự-hết-hạn-phiên-đăng-nhập) phân biệt hạn phiên với quyền xuất trình QR đã lưu. [§9.14.14](../nfr/security.md#91414-quyền-khách-hàng-khi-không-xác-minh-được-phiên-hiện-hành) chặn lượt đọc trực tuyến mới khi không xác minh được phiên hiện hành. App phân biệt hết phiên thông thường, thu hồi đã xác nhận và thiếu kết nối.
- **Bằng chứng hiện có.** [S20 Web](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/apps/customer-web/src/app/%28cinema%29/my-tickets/page.tsx#L11) đang truyền danh sách rỗng và [chi tiết vé Web](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/apps/customer-web/src/app/%28cinema%29/tickets/%5BticketId%5D/page.tsx#L31) còn dùng dữ liệu mẫu. [ADR-0023](../../06-decisions/0023-encrypted-mmkv-for-offline-mobile-tickets.md) xác nhận hướng lưu vé Mobile. Bằng chứng nghiệm thu cần lượt đọc có thẩm quyền của Core và kiểm thiết bị iOS/Android.

### Dependencies

| Nguồn sở hữu | Phần dùng lại và phần cần B-07 |
| --- | --- |
| [B-01 / 010](../010-booking-order/contracts/booking.md) | Dùng đọc đơn đúng chủ, bản đơn/suất/ghế/giá, hold và đọc kết quả mua chưa rõ. B-07 cần bổ sung danh sách lịch sử, chi tiết sau phát hành, từng quyền ghế, khả năng xem QR và liên kết hủy–hoàn. Kiểm tương thích bề mặt đọc dùng chung ở Plan. |
| [B-05](../../03-product/use-case-descriptions.md#b-05--thanh-toán-đơn) và [B-06](../../03-product/use-case-descriptions.md#b-06--xử-lý-kết-quả-thanh-toán-và-phát-hành-vé) | Đọc kết quả mua, đối soát và vé phát hành đúng một lần, gồm nhánh 0đ. B-06 cung cấp bằng chứng Core và quyền ban đầu theo ghế. B-07 không khởi tạo giao dịch hay tái phát hành. |
| [O-01](../../03-product/use-case-descriptions.md#o-01--soát-vé-theo-từng-ghế) / [O-05](../../03-product/use-case-descriptions.md#o-05--kiểm-tra-quyền-vào-rạp-của-các-ghế) | Đọc kết quả quyền/soát Core đã ghi theo từng ghế, đối chiếu QR chung và chống dùng lại. Organizer vẫn cần Core online. |
| [O-04](../../03-product/use-case-descriptions.md#o-04--xác-nhận-giao-combo) và [BR-13, BR-23, Q56](../../03-product/use-cases.md) | Đọc quyền nhận combo và trạng thái giao do Core quản lý theo ca. Quầy kiểm và ghi nhận online, giao toàn bộ combo một lần. B-07 đọc quyền và trình QR. |
| [B-09](../../03-product/use-case-descriptions.md#b-09--đổi-ghế-trong-cùng-suất) và [BR-19, OPEN-05](../../03-product/use-cases.md) | Đọc kết quả đổi và quyền ghế hiện hành từ Core. Giữ dữ liệu đã chốt của đơn và quyền của ghế không đổi. Cơ chế chuyển quyền, xoay QR và hợp đồng thuộc OPEN-05. |
| [R-04](../../03-product/use-case-descriptions.md#r-04--theo-dõi-yêu-cầu-hủy-và-hoàn-tiền) | Đọc tóm tắt được phép cho đúng chủ. R-04 sở hữu chi tiết theo dõi, phân biệt hồ sơ, phê duyệt, phần vô hiệu và tiến độ/kết quả hoàn. |
| [BR-38](../../03-product/use-cases.md) và [NFR-SEC-01](../nfr/security.md) | Giữ khả năng xem đơn cũ khi chờ đóng với phiên đúng quyền. Nguồn danh tính/thu hồi cần sẵn sàng trước kiểm chứng online, bao gồm từ chối khi thiếu căn cứ. |
