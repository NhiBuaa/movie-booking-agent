# Feature Specification: B-07 — Xem đơn và vé

**Feature Branch** `docs/view-orders-and-tickets`

**Mã và phiên bản** B-07 · v0.1 · 2026-12-02

**Status** Draft

**Nguồn sở hữu** [Mô hình sản phẩm](../../03-product/use-cases.md), [mô tả B-07](../../03-product/use-case-descriptions.md#b-07--xem-đơn-và-vé) và [thuật ngữ](../../../GLOSSARY.md). Cinema Core sở hữu quyết định về đơn, vé, quyền từng ghế và kết quả tiền.

**Input** Khách xem lịch sử, chi tiết đơn và vé đúng quyền trên Customer Web và Customer Mobile, kể cả khi kết quả mua chưa rõ hoặc quyền của từng ghế đã thay đổi. Customer Mobile hỗ trợ lưu vé đã phát hành để xuất trình khi điện thoại mất mạng.

**Phạm vi áp dụng.** S20 là điểm vào lịch sử và chi tiết đơn trên Web, với S16 là mặt xuất trình vé. Mobile cung cấp tác vụ tương đương bằng điều hướng phù hợp iOS và Android, gồm bản vé đã lưu để xuất trình. [DESIGN.md](../../../DESIGN.md#8-ma-trận-dữ-kiện-màn-hình-nghiệp-vụ-screen-by-screen-blueprint) và [chuẩn chuyển động](../../04-standards/motion-design.md) định hướng S20/S16. Ba nhóm vé S20 “Sắp xem”, “Đã xem”, “Đã hủy” phục vụ duyệt vé đã mua. Đơn chờ và kết quả chưa rõ có nhãn riêng, còn đơn có kết quả khác nhau giữa các ghế luôn thể hiện phần cụ thể. Khách có thể nhận biết trạng thái bằng chữ.

B-07 là luồng tra cứu và xuất trình. Các thao tác mua, đổi/hủy ghế, soát vé, duyệt hủy, hoàn tiền và đóng tài khoản thuộc các use case sở hữu tương ứng. Đơn/chi tiết trên Web cần kết nối để đọc từ Core. Quyền ngoại tuyến chỉ áp dụng cho bản vé trên Customer Mobile. Tra cứu đơn/vé qua Buaa thuộc đợt riêng. Khi đặc tả đợt đó, áp dụng kiểm phiên và quyền chủ đơn từ Core, chỉ gửi kết quả tối thiểu đúng quyền theo BR-34, giữ QR, chữ ký và hồ sơ đầy đủ ngoài dữ liệu gửi tới mô hình. Khách xem chi tiết và QR trên màn hình trực tiếp có kiểm quyền. Xem [đặc tả luồng hội thoại](../conversational-booking.md).

## Clarifications

### Session 2026-12-02

- Q: Tra cứu Buaa thuộc cùng đợt triển khai B-07 hay đợt riêng? → A: Đợt này gồm Customer Web và Customer Mobile trực tiếp. Tra cứu qua Buaa sang đợt riêng.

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
2. **AC-06** — Với đơn có tiền hoặc 0đ đã phát hành, khi nhận được bằng chứng Core hợp lệ đúng đơn, khách thấy vé và có thể mở QR chung nếu còn quyền ghế được Core cho phép xuất trình. Nếu chỉ có xác nhận tiền, bằng chứng thiếu/không hợp lệ/sai đơn, hoặc đơn thu muộn đã mất quyền ghế, khách không nhận QR. Khoản đã thu nhưng cần hoàn vẫn theo dõi riêng.
3. **AC-07** — Với đơn ba ghế đã phát hành, Core ghi A đã soát, B đã hủy và C còn quyền. Chi tiết phân biệt đủ ba ghế. QR chung chỉ đưa nhóm tới bước kiểm quyền tại rạp. Khi nhân viên online, Core từ chối A/B và chỉ chấp nhận C nếu đáp ứng O-01/O-05. Sau khi Core xác nhận không còn ghế có thể xuất trình, lịch sử vẫn truy cập được và không còn nút xuất trình QR. Một lượt soát đã ghi vẫn xuất hiện trong lịch sử nếu suất bị hủy sau đó.
4. **AC-08** — Với phần hủy được ghi nhận nhưng hoàn còn xử lý, khách thấy riêng phần bị ảnh hưởng, số tiền thực trả, số tiền hoàn và tiến độ đúng dữ liệu R-04, kể cả khi khoản hoàn là 0đ hoặc chưa có số tiền xác nhận. Chỉ khi Core xác nhận kết quả thì hiện đã hoàn. Phần giữ lại vẫn thể hiện đúng quyền và số tiền đã chốt. Hồ sơ chưa có ngày nhận tiền hiển thị “Chưa xác định”.
5. **AC-09** — Khi Core đọc lỗi sau một lần đọc thành công và phiên vẫn đủ điều kiện, nếu trình bày dữ liệu đã có thì hiện rõ thời điểm xác nhận lần cuối và tình trạng chưa cập nhật. Web không xuất trình QR từ dữ liệu cũ. Nếu chưa từng có dữ liệu thì báo gián đoạn và cho thử lại, không dùng đơn hoặc vé mẫu. Sau khi Core trả kết quả mới đúng quyền, màn hình hiển thị kết quả mới và bỏ nhãn dữ liệu cũ.

### User Story 3 - Mở bản vé đã lưu khi điện thoại mất mạng (Priority: P2)

Khách muốn lưu vé trên Customer Mobile khi còn mạng và mở lại trong rạp khi điện thoại không kết nối, với thông tin rõ về lần xác nhận gần nhất.

**Why this priority**. Khách vẫn cần xuất trình được vé, trong khi điều kiện vào rạp tiếp tục được kiểm online theo từng ghế.

**Independent Test**. Lưu vé hợp lệ trên iOS và Android, đóng app rồi mở ở chế độ máy bay. So sánh với trường hợp không lưu sẵn, mất khóa, đăng xuất và đổi sang tài khoản khác.

**Acceptance Scenarios**

1. **AC-10** — Chủ đơn có phiên hợp lệ chủ động lưu vé đã được Core xác nhận phát hành và cho xuất trình. Khi mở lại app lúc mất mạng trong thời hạn lưu và ngữ cảnh tài khoản cục bộ còn hợp lệ, khách thấy QR, thông tin suất/rạp/phòng/ghế cần thiết, nhãn “Vé đã lưu” và thời điểm Core xác nhận gần nhất. Màn hình cho biết rạp cần kiểm online. Lịch sử đơn đầy đủ, dữ liệu thanh toán và hồ sơ hoàn không thuộc bản lưu.
2. **AC-11** — Khi vé chưa lưu, dữ liệu hỏng/mất khóa, bản lưu hết hạn hoặc app không còn xác định được đúng tài khoản cục bộ, không hiện QR. App hướng dẫn kết nối và xác thực lại để lấy bản mới. Không tự khôi phục qua cài lại/khôi phục thiết bị khi chưa xác minh lại được.
3. **AC-12** — Khách đăng xuất hoặc chuyển tài khoản, kể cả khi offline và còn thao tác đọc đang chạy. QR và dữ liệu tài khoản trước biến mất ngay khỏi màn hình, không xuất hiện khi Back, mở lại app hoặc khi dữ liệu cũ đến muộn. Đăng nhập lại đúng tài khoản vẫn xem được sau xác thực online. Với đăng xuất lúc offline, app báo đúng tình trạng thu hồi từ xa.
4. **AC-13** — Khi vé lưu của khách đã bị hủy hoặc soát trong lúc điện thoại mất mạng, nhân viên online vẫn từ chối quyền ghế đó. Khi điện thoại có lại kết nối, Core xác nhận trạng thái hiện hành và bản vé lưu được cập nhật hoặc vô hiệu tương ứng. Khi đã biết phiên bị thu hồi, nhầm chủ hoặc đơn/vé không còn truy cập được, khóa hoặc loại bỏ bản lưu tương ứng và chặn cả phản hồi cũ đến muộn.

### Edge Cases

- Core có thể trả riêng trạng thái đơn, hold, kết quả tiền, quyền từng ghế và tiến độ hoàn. Ví dụ hold đã hết nhưng tiền vẫn đang đối soát, hoặc hồ sơ hủy mới gửi trong khi ghế chưa bị vô hiệu. Không suy trạng thái của phần này từ phần khác.
- Sweetbox có thể là một dòng giá cho cặp ghế. Chi tiết vẫn tách kết quả soát theo từng ghế và không tự phân đôi tiền hoặc hoàn. Hủy suất có thể vô hiệu quyền và giữ lịch sử đã soát của cùng ghế.
- Khi có đơn mới trong lúc đang xem thêm, cập nhật danh sách có mốc rõ để không bỏ hoặc lặp đơn trong tập đang duyệt. Sau khi làm mới, khách thấy đơn mới theo đúng thứ tự.
- Trong lúc đang tải trang, đổi tài khoản, offline hoặc thiếu quyền, không chuyển nhầm sang trạng thái “chưa có đơn”. Khi lỗi kiểm phiên đã được xác định online, không dùng dữ liệu cũ để lách kiểm quyền. Bản lưu offline có sẵn chịu điều kiện riêng ở AC-10–AC-13.
- Khi app đi nền, quay lại từ link, mất mạng hoặc mở màn hình vé sau thay đổi quyền, độ mới hiển thị và khả năng xuất trình tuân thủ cùng quy tắc. Vé đã lưu không kéo dài hold hay quyền vào rạp.

## Requirements

### Functional Requirements

- **FR-001** — Kiểm phiên và dùng danh tính khách hiện hành. Core kiểm quyền chủ sở hữu ở mỗi lần đọc danh sách, trang tiếp theo, chi tiết hoặc vé. Mã đơn, địa chỉ email, QR, liên kết và phản hồi đã lưu không thay thế kiểm quyền. Khi không xác minh được phiên hiện hành, chặn yêu cầu trực tuyến mới cần quyền khách. (AC-01, AC-02, AC-04)
- **FR-002** — Trả cùng kết quả công khai cho mã sai chủ và mã không tồn tại, không lộ dữ liệu riêng. Duy trì quyền xem đơn cũ và quyền xuất trình đã có của khách chờ đóng tài khoản theo BR-38, với phiên hợp lệ và đúng chủ. (AC-02, AC-03)
- **FR-003** — Lịch sử hiển thị các đơn Core đã ghi nhận còn trong quyền xem của khách, mới trước, thứ tự ổn định khi cùng thời điểm, tải tiếp đến hết mà không bỏ/lặp đơn trong cùng tập lịch sử. Hỗ trợ đang tải, trống, lỗi, thử lại, hết kết quả và chưa đăng nhập/phiên đã hết. Không hiển thị QR trong danh sách lịch sử. (AC-01, AC-02, AC-04)
- **FR-004** — Tái sử dụng ngữ nghĩa đọc lại đơn đúng chủ của B-01. Chi tiết hiển thị mã đơn, phim/suất/rạp/phòng, ghế, dòng giá và tổng dựa trên dữ liệu Core, gồm combo/giảm giá nếu có. Số phải trả, số thực trả đã xác nhận và số tiền hoàn có nhãn riêng. Giữ cách biểu diễn Sweetbox và phần tiền đã chốt của Core. (AC-01, AC-05, AC-08)
- **FR-005** — Phân biệt chờ thanh toán, đang xử lý/chưa rõ, kết quả dứt khoát, đã xác nhận mua và phát hành. Tra cứu lại là thao tác đọc. Giờ thiết bị, redirect, lỗi hoặc hold hết hạn không tự kết luận trạng thái tiền, phát hành hay quyền ghế. (AC-05, AC-06)
- **FR-006** — Trước khi cho xuất trình QR, xác minh bằng chứng Core phát hành cho đúng đơn và còn phần ghế Core cho xuất trình trong lần đọc có thẩm quyền dùng để hiển thị/lưu. Dùng một QR chung của lượt đặt theo BR-07. Core kiểm và ghi soát từng ghế online theo O-01/O-05. (AC-06, AC-07, AC-10, AC-13)
- **FR-007** — Hiển thị từng ghế và phân biệt quyền còn lại, đã soát, đã hủy hoặc không còn quyền theo Core, kể cả kết quả hỗn hợp. Giữ lịch sử soát khi quyền sau đó bị vô hiệu. Tách trạng thái hồ sơ hủy, vô hiệu ghế và hoàn tiền. Hiển thị các phần ảnh hưởng và tiền/tiến độ R-04 đã xác nhận. Không suy hoàn thành, số tiền hoặc ngày nhận tiền. (AC-07, AC-08)
- **FR-008** — Phân biệt trạng thái Core vừa đọc, dữ liệu cũ có mốc xác nhận và chưa có kết quả. Khi Core gián đoạn, chỉ giữ trên màn hình dữ liệu đã đọc trong cùng ngữ cảnh còn quyền, gắn nhãn cũ, cho thử lại. Riêng QR chỉ dùng theo FR-006 và ngoại lệ Mobile FR-009. Khi nhận thấy phiên không còn hợp lệ, quyền bị từ chối, hoặc tài khoản thay đổi, ẩn dữ liệu ngay và loại bỏ kết quả đến muộn. Dữ liệu mẫu không thay thế dữ liệu riêng. (AC-02, AC-04, AC-09, AC-12, AC-13)
- **FR-009** — Customer Mobile cho chủ đơn chủ động lưu bản vé tối thiểu đã qua kiểm quyền và bằng chứng phát hành, được bảo vệ khi lưu và cách ly theo tài khoản theo ADR-0023. Chỉ mở bản còn trong thời hạn lưu với ngữ cảnh cục bộ của cùng tài khoản còn đủ điều kiện. Hiện nhãn bản lưu, mốc xác nhận gần nhất và hướng dẫn kiểm soát tại rạp. Xử lý thiếu bản, mất khóa/hỏng/hết hạn bằng yêu cầu lấy lại online. (AC-10, AC-11)
- **FR-010** — Thu hồi ngay khả năng mở vé lưu và dữ liệu riêng của tài khoản cũ bằng cách khóa hoặc xóa bản lưu và khả năng dùng khóa bảo vệ khi đăng xuất, đổi tài khoản hoặc phát hiện mất quyền. Chỉ mở lại theo xác thực online đúng tài khoản. Sau khi kết nối lại, ưu tiên kiểm phiên và cập nhật bản lưu từ Core; nếu Core xác nhận không còn quyền thì chặn QR cũ. (AC-12, AC-13)
- **FR-011** — Giữ luồng trực tiếp độc lập với tình trạng Buaa. Thông tin ghế, độ mới và lỗi có nhãn chữ, trạng thái có thể nhận biết bằng trình đọc màn hình, điều hướng được bằng bàn phím trên Web và điều khiển trợ năng trên Mobile; tôn trọng giảm chuyển động. (AC-04, AC-07, AC-09, SC-005)

### Key Entities

- **Đơn** — Đơn Core ghi nhận cho một chủ thể, gồm tham chiếu, thời điểm tạo, suất, phiên bản và số tiền tương ứng. Lịch sử là tập đơn hiện còn trong quyền xem.
- **Kết quả mua/phát hành** — Tình trạng hold, chờ tiền hoặc xác nhận 0đ và bằng chứng Core phát hành. Mỗi trạng thái có ý nghĩa riêng.
- **Quyền theo ghế** — Ghế gắn với suất và lượt đặt, có quyền sử dụng và lịch sử soát/vô hiệu. QR là bằng chứng xuất trình của lượt đặt. Một QR được nhóm sử dụng qua nhiều lượt kiểm quyền ghế tại rạp.
- **Thông tin hủy–hoàn** — Tóm tắt phần bị ảnh hưởng, trạng thái và khoản tiền từ Core/R-04 trong phạm vi chủ đơn được đọc.
- **Bản vé lưu** — Dữ liệu dẫn xuất tối thiểu của một vé đã phát hành, gắn đúng tài khoản, mốc xác nhận cuối và điều kiện cho phép mở cục bộ.

## Success Criteria

### Measurable Outcomes

- **SC-001** — Hai tài khoản và tập lịch sử nhiều đợt chứng minh mỗi chủ xem được 100% đơn thuộc quyền trong tập đối chứng, không trùng/bỏ sót, gồm trường hợp chờ đóng. 0 phản hồi lộ nội dung hoặc xác nhận sự tồn tại của đơn sai chủ. (AC-01–AC-04)
- **SC-002** — 100% ca chờ thanh toán, chưa rõ, hết hold, đã phát hành, soát/hủy một phần và hoàn đang xử lý hiển thị đúng kết quả đối chiếu Core theo đơn, từng ghế và tiền. 0 QR xuất hiện khi thiếu căn cứ phát hành hoặc với trường hợp đã xác nhận không còn quyền xuất trình. (AC-05–AC-08)
- **SC-003** — Trong mọi ca gián đoạn Core, kết quả cũ có nhãn và mốc xác nhận hoặc màn hình báo chưa cập nhật được. Khi kết nối phục hồi, một lần đọc lại thành công hiển thị trạng thái mới. 0 vé mẫu xuất hiện thay cho kết quả. (AC-04, AC-09, AC-13)
- **SC-004** — Trên cả iOS và Android, khách mở được bản vé hợp lệ đã lưu sau khi khởi động lại app ở chế độ máy bay trong điều kiện AC-10. 0 lần hiện QR hoặc dữ liệu riêng sai tài khoản qua Back, đổi tài khoản, đăng xuất, mở lại hoặc kết quả đến muộn. Tất cả ghế đã dùng/hủy bị rạp từ chối trong ma trận kiểm online, kể cả khi QR cũ còn trên điện thoại. (AC-10–AC-13)
- **SC-005** — Đạt [NFR-ACC-01](../nfr/accessibility.md), gồm WCAG 2.2 AA cho Web và tiêu chí native áp dụng cho iOS/Android. Thiết kế kiểm reflow Web ở 320 CSS px/200% chữ, bàn phím, VoiceOver, TalkBack và các thông báo trạng thái. 0 tác vụ bị chặn trong ma trận được nghiệm thu.
- **SC-006** — Theo [NFR-COR-01](../nfr/recovery-and-correctness.md#915-nfr-cor-01---tính-đúng-đắn-giao-dịch-khi-tranh-chấp-và-xử-lý-lặp), lượt đọc lịch sử và chi tiết đạt p95 ≤ 1 giây dưới tải hỗn hợp đã duyệt, lỗi hệ thống < 1% từng loại đọc và toàn bài, tối thiểu 100 thành công đúng cho mỗi loại mỗi đợt. Đối chiếu quyền và độ đúng của phản hồi trong bài đo. Theo [NFR-REL-01](../nfr/ai-agent.md#95-nfr-rel-01---cô-lập-sự-cố-ai-khỏi-luồng-đặt-vé-trực-tiếp), 0 ca tra cứu trực tiếp bị chặn chỉ do Buaa lỗi khi Core và đường quyền khỏe.

## Assumptions

- **Lịch sử.** Dùng thời điểm Core ghi tạo đơn để sắp xếp dòng thời gian. Kích thước mỗi đợt và cách bảo toàn vị trí duyệt được chốt ở Plan. Khoảng lịch sử phụ thuộc dữ liệu Core còn giữ hợp lệ theo BR-38/OPEN-10.
- **Bản lưu.** Đề xuất lưu chủ động trên thiết bị. Plan cần chốt điều kiện và mốc hết hạn lưu cục bộ, cách khóa/xóa, xác thực lại và hành vi sau reinstall/restore theo ADR-0023. Cần chủ sản phẩm duyệt các giá trị làm thay đổi quyền mở offline. Không có giá trị tự đặt để kéo dài quyền vào rạp hoặc ghi đè hạn phiên. Khi thiếu mốc hay điều kiện hợp lệ, app hướng khách kết nối lại.
- **Vòng đời phiên.** [NFR-SEC-01](../nfr/security.md#914-nfr-sec-01---kiểm-soát-danh-tính-quyền-và-phạm-vi-dữ-liệu) áp dụng cho đăng xuất, dữ liệu riêng sau đổi tài khoản và từ chối yêu cầu mới khi không xác minh được phiên. Bản vé đã lưu có thể được xuất trình theo điều kiện cục bộ, còn thu hồi/quyền ghế mới chỉ có căn cứ khi hệ thống kiểm online.
- **Bằng chứng hiện có.** [S20 Web](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/apps/customer-web/src/app/%28cinema%29/my-tickets/page.tsx#L11) đang truyền danh sách rỗng và [chi tiết vé Web](https://github.com/NhiBuaa/movie-booking-agent/blob/c45b6b588f6e1615383afa5d72cb3408b92df2ad/apps/customer-web/src/app/%28cinema%29/tickets/%5BticketId%5D/page.tsx#L31) còn dùng dữ liệu mẫu. [ADR-0023](../../06-decisions/0023-encrypted-mmkv-for-offline-mobile-tickets.md) xác nhận hướng lưu vé Mobile. Bằng chứng nghiệm thu cần lượt đọc có thẩm quyền của Core và kiểm thiết bị iOS/Android.

### Dependencies

| Nguồn sở hữu | Phần dùng lại và phần cần B-07 |
| --- | --- |
| [B-01 / 010](../010-booking-order/contracts/booking.md) | Dùng đọc đơn đúng chủ, bản đơn/suất/ghế/giá, hold và đọc kết quả mua chưa rõ. B-07 cần bổ sung danh sách lịch sử, chi tiết sau phát hành, từng quyền ghế, khả năng xem QR và liên kết hủy–hoàn. Kiểm tương thích bề mặt đọc dùng chung ở Plan. |
| [B-05](../../03-product/use-case-descriptions.md#b-05--thanh-toán-đơn) và [B-06](../../03-product/use-case-descriptions.md#b-06--xử-lý-kết-quả-thanh-toán-và-phát-hành-vé) | Đọc kết quả mua, đối soát và vé phát hành đúng một lần, gồm nhánh 0đ. B-06 cung cấp bằng chứng Core và quyền ban đầu theo ghế. B-07 không khởi tạo giao dịch hay tái phát hành. |
| [O-01](../../03-product/use-case-descriptions.md#o-01--soát-vé-theo-từng-ghế) / [O-05](../../03-product/use-case-descriptions.md#o-05--kiểm-tra-quyền-vào-rạp-của-các-ghế) | Đọc kết quả quyền/soát Core đã ghi theo từng ghế, đối chiếu QR chung và chống dùng lại. Organizer vẫn cần Core online. |
| [R-04](../../03-product/use-case-descriptions.md#r-04--theo-dõi-yêu-cầu-hủy-và-hoàn-tiền) | Đọc tóm tắt được phép cho đúng chủ. R-04 sở hữu chi tiết theo dõi, phân biệt hồ sơ, phê duyệt, phần vô hiệu và tiến độ/kết quả hoàn. |
| [BR-38](../../03-product/use-cases.md) và [NFR-SEC-01](../nfr/security.md) | Giữ khả năng xem đơn cũ khi chờ đóng với phiên đúng quyền. Nguồn danh tính/thu hồi cần sẵn sàng trước kiểm chứng online, bao gồm từ chối khi thiếu căn cứ. |
