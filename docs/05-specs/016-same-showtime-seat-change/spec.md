# Đặc tả tính năng B-09 — Đổi ghế trong cùng suất

- **Nhánh** `docs/same-showtime-seat-change`
- **Ngày tạo** 2026-12-03
- **Phiên bản** 0.2 · **Trạng thái** Bản thảo chờ duyệt
- **Nguồn yêu cầu** Phạm vi do chủ sản phẩm giao, [BR-19, Q34–Q44, Q46 và OPEN-05](../../03-product/use-cases.md) cùng [mô tả B-09](../../03-product/use-case-descriptions.md#b-09--đổi-ghế-trong-cùng-suất).
- **Phạm vi áp dụng** Customer Web, Customer Mobile và chat Buaa. Cinema Core quyết định quyền và kết quả. Organizer tham gia tại các điểm giao với soát vé và hủy theo thẩm quyền hiện có.

Khách đã mua vé có thể chuyển chỗ ngồi trong cùng suất mà vẫn giữ đơn và quyền lợi đã mua. Phạm vi loại trừ đổi suất, đổi số lượng hoặc loại ghế, mua lại, tính lại tiền, rút yêu cầu hủy và tự chuyển ghế cho khách.

## Làm rõ yêu cầu

### Phiên 2026-12-03

- Q: Core có dành riêng ghế đích khi khách đang xem đề xuất không? → A: Chỉ giành quyền ghế đích khi xác nhận. B-09 không tạo hold ghế đích và không có TTL giữ ghế.
- Q: Sau khi đổi ghế thành công, mã QR chung đã lưu hoặc chia sẻ trước đó có tiếp tục dùng được không? → A: Giữ mã QR chung. Khi xuất trình, Core kiểm quyền hiện hành theo từng ghế và các điều kiện soát hiện hành.

## Kịch bản người dùng và kiểm thử

### US1 — Chọn và xác nhận ghế cần đổi (P1)

Khách đăng nhập bằng tài khoản sở hữu vé, mở đơn và chọn một phần hoặc toàn bộ ghế đủ điều kiện. Khách chọn ghế đích, xem từng cặp ghế cũ → ghế mới và xác nhận phần đã xem.

**Giá trị ưu tiên** Khách đổi được đúng ghế mong muốn và bảo toàn các quyền đã mua.

**Kiểm tra độc lập** Dùng đơn có cả ghế muốn đổi và ghế muốn giữ, một đơn khác có Sweetbox, rồi đối chiếu trạng thái quyền ghế và tiền trước/sau.

1. **AC-01** — Với một đơn đủ điều kiện, khi khách xác nhận một phần, Core đổi đúng phần đó. Phần ngoài tập chọn giữ nguyên vị trí, quyền, trạng thái soát/hủy, lượt đổi và phân bổ đã mua. Khi chọn toàn bộ ghế đủ điều kiện, toàn bộ tập đã xác nhận được đổi.
2. **AC-02** — Với Standard/VIP hoặc Sweetbox, khi số lượng hoặc loại ghế sai, khác suất, trùng ghế đích, hoặc thiếu một nửa cặp nguồn/đích Sweetbox, Core từ chối toàn bộ. Khi hai cặp Sweetbox nguồn/đích đều đầy đủ và đủ điều kiện, cả cặp chuyển cùng nhau và dùng chung một lượt đổi thành công.
3. **AC-03** — Khi khách chỉ chọn hoặc xem đề xuất, Core không giữ riêng ghế đích và không chuyển quyền. Các giao dịch khác vẫn có thể lấy ghế đích theo chính sách của chúng. Khi nội dung đổi thay đổi sau khi khách xem, Core chưa chuyển quyền theo nội dung mới. Khách phải thấy và xác nhận lại đúng ánh xạ mới. Sau thành công, khách thấy kết quả Core và các ghế hiện hành. Luồng đủ điều kiện được xử lý tự động.
4. **AC-04** — Với đơn có hoặc không có ưu đãi, kể cả vé 0đ, khi đổi thành công, tiền đã trả và phân bổ theo phần vé, combo/quyền nhận, quyền lợi điểm và căn cứ tính điểm khi soát đều giữ như trước. Phí, thu thêm, hoàn tiền và thay đổi điểm do B-09 đều bằng 0.

### US2 — Giữ đúng quyền khi điều kiện thay đổi (P1)

Khách cần biết vì sao tập ghế bị từ chối và phần vé nào vẫn hiện hành. Quyền khi xem vé, soát hoặc hủy phải theo kết quả đã được Core ghi nhận.

**Giá trị ưu tiên** Tránh mất vé, cấp quyền trùng hoặc tiếp nhận thao tác dựa trên thông tin cũ.

**Kiểm tra độc lập** Đổi một tập nhiều ghế trong khi thay đổi trạng thái một vé hoặc suất, hoặc giành một ghế đích. Đối chiếu cả kết quả và toàn bộ quyền sau xử lý.

1. **AC-05** — Khi xác nhận bằng phiên không hợp lệ, bằng tài khoản khác, hoặc có ít nhất một vé đã soát, hết hiệu lực, bị hủy hay hết lượt, Core từ chối cả tập. Khách ngoài quyền không nhận dữ liệu riêng của đơn hoặc thao tác.
2. **AC-06** — Với mọi điều kiện khác đạt, tại lần kiểm quyết định của Core còn hơn hoặc đúng 30 phút thì được đổi, còn ít hơn 30 phút thì từ chối. Nếu xem trước hoặc gửi xác nhận trước mốc nhưng việc kiểm quyết định diễn ra sau mốc do chờ tranh chấp, áp dụng thời điểm kiểm của Core.
3. **AC-07** — Vé đang chờ R-02 hoặc suất đang chờ R-06 làm lần đổi bị từ chối. Sau quyết định từ chối hủy, một lần xác nhận mới đánh giá lại theo quyền, trạng thái, ghế đích và giờ hiện hành. Nếu đã qua T−30, vé hoặc suất đã bị hủy, hoặc còn điều kiện chặn khác, lần đổi vẫn bị từ chối.
4. **AC-08** — Nếu B-02, B-06 hoặc một lượt đổi khác đã chiếm hợp lệ một ghế đích tại lần kiểm quyết định, hoặc giao dịch đổi lỗi giữa chừng, B-09 giữ toàn bộ quyền vé cũ và lượt đổi, không để lại vé thay thế, quyền đích dở dang hay thông báo thành công. Nếu một ghế đích đã bị lấy trong lúc khách xem đề xuất, khách nhận lý do và có thể chọn ghế khác rồi xác nhận lại. Nếu B-09 chiếm đích trước, giao dịch tranh chấp không nhận thêm quyền trên cùng ghế đó.
5. **AC-09** — Hai lần xác nhận độc lập trùng vé gốc có tối đa một lần thành công trên vé đó, kể cả khi dùng mã thao tác khác nhau. Ngay cả khi gửi đổi bằng vé thay thế, lượt đã dùng của vé gốc vẫn ngăn lần đổi tiếp theo. Tập thua tranh chấp giữ nguyên các quyền chưa thay đổi bởi thao tác thắng và không tiêu thêm lượt.
6. **AC-10** — Nếu soát hợp lệ ghi nhận trước trên vé nguồn, tập đổi chứa vé đó bị từ chối. Nếu đổi đã ghi nhận trước, yêu cầu soát nhắm quyền cũ bị từ chối, kể cả đã xem quyền đó trước khi đổi. Soát online có thể sử dụng quyền ghế hiện hành theo O-01/O-05. Với ca thời gian thực, kiểm riêng khung nhận khách của O-01 và hạn T−30 của B-09.
7. **AC-11** — R-01 được tiếp nhận trước trên vé trong tập làm lần đổi bị chặn ngay cả khi yêu cầu hủy còn chờ. Khi việc hủy có hiệu lực trước thì vé nguồn mất quyền đổi. Nếu B-09 ghi nhận trước, yêu cầu R-01 còn nhắm quyền nguồn không hợp lệ và phải dùng quyền hiện hành nếu còn đủ chính sách hủy. Phần ghế ngoài tập chọn vẫn theo chính sách hủy và soát riêng.
8. **AC-12** — Nếu R-05 có hiệu lực trước, lần đổi bị chặn. Nếu đổi ghi nhận trước R-05, phần quyền hiện hành là các ghế đích. Khi R-06 duyệt, R-07 vô hiệu các quyền bị ảnh hưởng, kể cả quyền ghế mới, và giữ lịch sử soát theo chính sách. Tra cứu lại kết quả đổi lịch sử không làm sống lại quyền vào.
9. **AC-13** — Trước khi đổi thành công, quyền nguồn và quyền ngoài tập chọn theo trạng thái Core. Sau thành công, quyền nguồn đã thay không thể được sử dụng, quyền đích thuộc đơn hiện hành, phần ngoài tập giữ quyền theo trạng thái của từng ghế. Đọc đơn và kiểm tra tại cửa phản ánh cùng kết quả Core. Với đơn đổi một phần, khi nhân viên quét online mã QR đã lưu hoặc chia sẻ trước đổi, Core từ chối quyền nguồn đã thay và ghế đã soát hoặc hủy. Core cho soát ghế đích và ghế ngoài tập còn quyền nếu đủ điều kiện O-01/O-05. Khách không cần tải lại mã vì lần đổi. Nếu thông tin ghế trong bản lưu còn cũ, đó là ảnh chụp của lần xác nhận trước, và dữ liệu ghế hiển thị cập nhật khi B-07 đọc được trạng thái mới.

### US3 — Tra cứu và tiếp tục sau gián đoạn (P1)

Khách bấm lại, mất phản hồi hoặc chuyển giữa màn hình trực tiếp và Buaa có thể biết điều gì đã xảy ra với lần đổi đã xác nhận.

**Giá trị ưu tiên** Khách tránh lặp thao tác và nhận đúng kết quả ngay cả sau khi mạng hoặc tiến trình ứng dụng gặp lỗi.

**Kiểm tra độc lập** Gửi lặp rồi cắt phản hồi ở cả hai phía của thời điểm ghi nhận. Khôi phục phiên hợp lệ, tra cứu bằng mã thao tác cũ và đối chiếu quyền ghế, lượt đổi và thông báo.

1. **AC-14** — Khi cùng mã và cùng nội dung được gửi lặp, Core trả kết quả đã ghi nhận hoặc trạng thái đang xử lý, với tối đa một lần áp dụng. Cùng mã nhưng nội dung khác bị từ chối. Tra mã dù biết mã vẫn yêu cầu đúng quyền.
2. **AC-15** — Khi mất phản hồi sau ghi nhận, tra thao tác cũ trả đúng kết quả đã ghi, kể cả đã qua T−30. Quyền vào hiện tại vẫn được đọc riêng theo B-07 và có thể đã thay đổi vì soát/hủy về sau. Khách không bị tiêu lượt lần nữa.
3. **AC-16** — Khi gián đoạn trước ghi nhận và kết quả chưa rõ, kênh hiển thị đang xác minh, tra lại thao tác cũ trước khi thử lại. Nếu còn đang xử lý hoặc chưa thể xác định, giữ trạng thái chưa rõ. Nếu có căn cứ thử lại cùng lần xác nhận thì dùng lại mã/nội dung và Core kiểm điều kiện hiện hành trước thay đổi quyền. Chọn ghế khác cần kết quả dứt điểm của lần trước và xác nhận mới.
4. **AC-17** — Với cùng đơn và điều kiện, Customer Web/Mobile và Buaa áp dụng cùng chính sách. Trong chat, Buaa đề xuất, khách xác nhận đúng nội dung đã được Core kiểm tra, ứng dụng/BFF tiếp nhận lệnh dưới quyền khách và chỉ hiển thị quyền vé/kết quả thành công sau xác minh phản hồi hoặc chữ ký Core. Khi Buaa gián đoạn, khách có thể sang màn hình trực tiếp và tiếp tục tra lần cũ. QR, thông tin xác thực và hồ sơ đơn đầy đủ không vào mô hình AI.
5. **AC-18** — Sau đổi thành công, N-01 nhận căn cứ để cập nhật hộp thông báo và gửi email đúng người. Gửi lặp hoặc lỗi chuyển phát không sinh lần đổi hay vé mới, không đảo kết quả và không trình bày vé cũ đã mất quyền như vé hiện hành.
6. **AC-19** — Khi tiến trình ứng dụng dừng đột ngột trước hoặc sau Core ghi nhận, với dữ liệu Core còn nguyên, việc tra cứu sau phục hồi cho thấy hoặc trạng thái trước lượt đổi, hoặc toàn bộ kết quả đã ghi nhận. Quyền, lượt đổi, căn cứ thông báo và khả năng chống lặp phải khớp kết quả. Nếu thử bài mất DB riêng theo NFR-DR-01, đối chiếu trạng thái theo điểm dữ liệu khôi phục đã xác minh.

### Trường hợp biên

- Đề xuất lấy từ sơ đồ ghế hoặc bản lưu vé có thể cũ. Ghế đích phải còn khả dụng tại lần kiểm quyết định. Core trả lý do theo kết quả của lần đổi và không tự chọn ghế khác.
- Tập nhiều ghế có thể ghép Standard, VIP và Sweetbox. Đối chiếu từng cặp nguồn → đích và cả tập. Một lỗi làm toàn bộ lần đổi thất bại, kể cả khi các ghế còn lại hợp lệ.
- Yêu cầu soát nhắm phần ghế ngoài tập đổi có thể tiến hành theo quyền riêng của ghế đó và điều kiện O-01. Quyền đã soát hoặc đã hủy trước đó không được khôi phục do đổi một phần.
- Vé nguồn Sweetbox có một ghế đã soát không đủ điều kiện đổi cả cặp, dù O-01 hỗ trợ ghi sử dụng từng ghế.

## Yêu cầu

### Yêu cầu chức năng

| Mã | Yêu cầu | Nghiệm thu |
| --- | --- | --- |
| FR-001 | Khách sở hữu đơn được đổi một phần hoặc toàn bộ ghế đã mua trong cùng suất. Tập đích giữ số lượng và loại ghế của tập nguồn. Sweetbox chuyển cả cặp nguồn sang cả cặp đích. | AC-01, AC-02 |
| FR-002 | Khách xem ánh xạ cũ → mới, suất và phí 0đ rồi xác nhận đúng nội dung được Core kiểm tra. Chọn hoặc xem đề xuất không giữ riêng ghế đích, vì vậy B-09 không có TTL giữ ghế. Quyền ghế đích chỉ được giành khi xác nhận. Nội dung quan trọng thay đổi phải được hiển thị và xác nhận lại. | AC-03, AC-08, AC-17 |
| FR-003 | Tại xác nhận, Core kiểm danh tính/quyền sở hữu, quyền vé còn hiệu lực, chưa soát, còn lượt, tình trạng hủy của vé/suất, ghế đích và mốc T−30 bao gồm thời điểm đúng 30 phút. | AC-05–AC-08 |
| FR-004 | Mỗi vé gốc chỉ đổi thành công một lần xuyên vé thay thế. Cặp Sweetbox dùng chung một lượt. Lượt chỉ được ghi nhận khi toàn bộ lần đổi thành công. | AC-02, AC-08, AC-09 |
| FR-005 | Core chuyển toàn bộ quyền nguồn → đích đã xác nhận trong một giao dịch và chỉ báo thành công khi đã ghi nhận. Khi lỗi hoặc tranh chấp, không có thay đổi từng phần do B-09. | AC-01, AC-08–AC-12, AC-19 |
| FR-006 | Đổi miễn phí. Giữ số tiền thực trả, phân bổ ưu đãi, combo và quyền lợi điểm đã chốt, kể cả khi lần mua có giá 0đ. | AC-04 |
| FR-007 | R-01/R-02 và R-05…R-07 áp dụng theo thứ tự Core ghi nhận. Khi yêu cầu hủy bị từ chối, xét lại theo trạng thái và thời gian lúc xác nhận mới, không kéo dài hạn. | AC-07, AC-11, AC-12 |
| FR-008 | B-07 và O-01/O-05 dựa vào quyền hiện hành theo từng ghế. Ghế đã thay mất quyền cũ, ghế đích có quyền tương ứng, ghế ngoài tập giữ quyền và trạng thái riêng. Giữ mã QR chung đã phát hành, kể cả bản lưu hoặc đã chia sẻ. B-09 không làm mất hiệu lực mã đã phát hành. Việc soát vẫn cần kết nối Core và đáp ứng chính sách hiện hành. | AC-10, AC-13, AC-15 |
| FR-009 | Mỗi lần xác nhận có mã thao tác ổn định và kết quả có thẩm quyền để chống lặp, giới hạn theo quyền và tra cứu trước khi thử lại nếu chưa rõ. | AC-14–AC-16, AC-19 |
| FR-010 | Màn hình trực tiếp Web/Mobile và chat Buaa dùng cùng chính sách và kết quả Core. Buaa đề xuất và hỗ trợ tra cứu đúng quyền. Ứng dụng/BFF thực thi theo xác nhận của khách. | AC-03, AC-17 |
| FR-011 | Core cung cấp căn cứ đổi đã ghi nhận cho N-01. Hộp thông báo và email hướng khách tới dữ liệu hiện hành, chịu được gửi lặp hoặc lỗi chuyển phát. | AC-08, AC-18, AC-19 |

### Thực thể nghiệp vụ

- **Đơn đặt vé và suất chiếu** — Gom quyền ghế và quyền lợi đã mua, cung cấp phạm vi không đổi của lần chuyển.
- **Vé theo ghế, vé gốc và vé thay thế** — Quyền vào theo ghế, liên hệ với vé gốc để kiểm một lượt xuyên các lần phát hành. Sweetbox có hai quyền soát riêng và một lượt đổi chung cho cặp.
- **Lần đổi ghế** — Nội dung cũ → mới khách xác nhận, chủ thể, mã thao tác ổn định và kết quả của Core. Kết quả lịch sử có thể khác quyền đang còn hiệu lực.
- **QR chung của lượt đặt** — Bằng chứng xuất trình để Core kiểm tra quyền hiện hành từng ghế. Khách có thể lưu QR ngoại tuyến theo B-07. Thiết bị nhân viên soát online theo O-01/O-05.

### Đối chiếu hợp đồng nghiệp vụ

| Use case | Điểm nối với B-09 |
| --- | --- |
| [B-02](../../03-product/use-case-descriptions.md#b-02--giữ-ghế-nguyên-tử), [B-06](../../03-product/use-case-descriptions.md#b-06--xử-lý-kết-quả-thanh-toán-và-phát-hành-vé) | Cùng xét quyền ghế tại Core. Hold/đơn đang mua giữ chính sách riêng. B-09 chỉ chuyển quyền đã phát hành, kể cả từ đơn 0đ, và không chạy lại thanh toán/phát hành đơn mới. |
| [B-07](../../03-product/use-case-descriptions.md#b-07--xem-đơn-và-vé) | Xem đúng ghế hiện hành, trạng thái và quyền riêng của ghế ngoài tập đổi. Bản QR đã lưu còn xuất trình được nếu đáp ứng điều kiện hiện hành. Thông tin ghế trong bản lưu và kết quả thao tác lịch sử có thể cũ. |
| [O-01](../../03-product/use-case-descriptions.md#o-01--soát-vé-theo-từng-ghế), [O-05](../../03-product/use-case-descriptions.md#o-05--kiểm-tra-quyền-vào-rạp-của-các-ghế) | Core kiểm cả bằng chứng QR lẫn quyền từng ghế trước ghi soát. Vé nguồn đã bị thay mất quyền. Mã QR chung đã lưu hoặc chia sẻ vẫn trỏ tới các quyền hiện hành. Core từ chối quyền ghế đã dùng, hủy hoặc thay. |
| [R-01](../../03-product/use-case-descriptions.md#r-01--gửi-yêu-cầu-hủy-vé-đã-mua), [R-02](../../03-product/use-case-descriptions.md#r-02--xét-duyệt-yêu-cầu-hủy) | Tình trạng chờ chặn đổi phần liên quan, còn duyệt hủy vô hiệu đúng phần. Hủy theo căn cứ thực trả đã bảo toàn, giữ điều kiện và giới hạn rạp/vai trò của luồng hủy. |
| [R-05…R-07](../../03-product/use-case-descriptions.md#r-05--đề-nghị-hủy-suất-đã-bán-vé) | Chờ duyệt chặn đổi, duyệt hủy chặn quyền ở cấp suất khi có hiệu lực, dù xử lý từng đơn còn tiếp tục. Từ chối mở lại theo điều kiện thường. |
| [N-01](../../03-product/use-case-descriptions.md#n-01--gửi-và-gửi-lại-thông-báo-dịch-vụ) | Thông báo dựa vào giao dịch đã ghi nhận, dùng đúng người nhận và thông tin hiện hành khi gửi lại. |

## Tiêu chí thành công

- **SC-001** — 100% ca hợp lệ đổi đúng toàn bộ ánh xạ đã xác nhận. Phần ngoài tập đổi và các giá trị tiền/ưu đãi/combo/điểm khớp trước và sau.
- **SC-002** — 0 quyền trùng cùng ghế/suất, 0 lần đổi một phần ngoài xác nhận và 0 lượt mất do B-09 thất bại trong bộ ca tranh chấp, lỗi giữa chừng và gửi lặp. Bộ ca có cả lần thành công hợp lệ và lần từ chối đúng.
- **SC-003** — 100% ca kiểm mốc trước, đúng và sau T−30, kể cả chờ tranh chấp, khớp thời điểm quyết định của Core. 100% ca kiểm sau từ chối hủy xét lại theo điều kiện hiện hành.
- **SC-004** — 100% ca mất phản hồi sau ghi nhận còn tra được cùng kết quả bằng thao tác cũ trong bộ ca nghiệm thu. 0 lần chuyển quyền, tiêu lượt hoặc xác nhận thành công lặp trái quy tắc.
- **SC-005** — 0 quyền nguồn đã bị thay được soát thành công và 0 quyền ngoài tập đổi mất do B-09. Áp dụng cùng chính sách trên các kênh và bao phủ đơn đổi một phần có ghế từng soát hoặc hủy.

## Giả định và phụ thuộc

- B-09 cần quyền vé theo từng ghế có thẩm quyền, điểm giao với đặt/soát/hủy đúng phạm vi và xác nhận Core. Các hợp đồng nghiệp vụ trên là yêu cầu mục tiêu. Cần đối chiếu hiện trạng khi thiết kế kế hoạch.
- Áp dụng [NFR-COR-01, NFR-DUR-01 và NFR-DR-01](../nfr/recovery-and-correctness.md). Bộ ca B-09 dùng dữ liệu cô lập, có ít nhất hai khách và hai rạp theo NFR, đối chiếu quyền, tác dụng phụ và lần ghi nhận trước/sau. Giữ mốc restart ứng dụng ≤ 5 phút của NFR-DUR-01 cho bài đủ điều kiện. Bài mất Core DB và ngưỡng RTO/RPO thuộc NFR-DR-01. Ngưỡng benchmark đang được duyệt cho đọc/hold/lập đơn không đặt thêm SLA B-09.
- Tuân thủ [Constitution](../../../.specify/memory/constitution.md), [ranh giới giao dịch và xác nhận Core](../004-service-decomposition/decisions.md), [thiết kế dữ liệu Core](../005-data-design/databases/cinema-core.md) và [TX-05](../005-data-design/transactions.md#tx-05-đổi-vị-trí-ghế-trong-cùng-suất-chiếu-seat-change). Ví dụ TX-05 cho từng vé là đầu vào thiết kế. Yêu cầu nguyên tử áp dụng cho toàn bộ tập xác nhận, và phải tra thao tác cũ trước khi thử lại.

### Quyết định còn mở

| Mã | Nội dung cần duyệt | Phần đã có căn cứ |
| --- | --- | --- |
| OPEN-05/API | Còn đặc tả hợp đồng chuẩn bị/xác nhận/tra cứu, định danh và vòng đời bản ghi, cách chuyển kết quả giữa các kênh và cách xử lý kết quả chưa rõ. Đưa đề xuất vào gate Plan để chủ sản phẩm duyệt trước khi chốt. | Quyền khách, xác nhận đúng nội dung, mã ổn định, cùng mã khác nội dung bị từ chối, tra thao tác cũ trước khi thử lại đã có căn cứ. |
