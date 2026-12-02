# Feature Specification — B-05 Thanh toán đơn

- **Nhánh review** `docs/order-payment` · **Ngày** 2026-12-02 · **Phiên bản** 0.1.0 · **Trạng thái** Dự thảo
- **Đầu vào** Yêu cầu B-05 của chủ sản phẩm và [mô tả use case B-05](../../03-product/use-case-descriptions.md#b-05--thanh-toán-đơn).
- **Phạm vi** Cinema Core, Customer Web/Mobile trực tiếp và điểm xác nhận/tra cứu qua Buaa. Áp dụng cho đơn chờ mua từ B-01, gồm đơn có combo hoặc ưu đãi hợp lệ.

## User Scenarios & Testing

### US1 — Xác nhận và mở cổng cho đơn có tiền (P1)

Khách xem bản chốt Core, xác nhận tổng rồi chọn MoMo hoặc VNPAY có nguồn tiền hỗ trợ đúng số tiền. Khách đủ điều kiện có thể tiếp tục đến cổng hoặc biết rõ cách xử lý nếu chưa thể thu.

**Kiểm độc lập** dùng đơn chờ khoản dương cho từng cổng. Ghi nhận bản đơn, số tiền, kênh, hạn gốc, thao tác Core, yêu cầu tại biên cổng và đầu ra sang B-06.

| Ca | Điều kiện và thao tác | Kết quả quan sát được |
| --- | --- | --- |
| AC-01 | Đúng chủ, đủ quyền, đơn hiện hành có tổng dương và còn hold. Xác nhận tổng, chọn kênh/nguồn đã xác minh hỗ trợ đúng số tiền. Thử riêng MoMo và VNPAY. | Core ghi một lần bắt đầu đúng đơn, bản đã xác nhận, phân bổ, số VND và lựa chọn. Khách nhận chỉ dẫn do Core cung cấp để tiếp tục. B-06 có căn cứ nhận diện yêu cầu. Chưa có kết luận thu thành công, vé hay ghi dùng voucher từ B-05. |
| AC-02 | Thử một kênh không hỗ trợ số tiền và một kênh hỗ trợ, cả hai không hỗ trợ, hoặc khả năng hỗ trợ đúng số tiền chưa xác minh. Dùng cả khoản dương rất nhỏ. | Chỉ mở lựa chọn đã xác minh cho đúng số tiền. Với lựa chọn không hợp lệ, phát sinh 0 yêu cầu thu. Nếu hết lựa chọn, báo lý do và cho khách quay về đơn, chọn phương án hợp lệ khi có, hoặc sửa/bỏ theo quyền B-01/B-08. Không làm tròn, đổi thành 0đ, tự đổi cổng, thu ngoài cổng hay gia hạn hold. |
| AC-03 | Thử chưa đăng nhập, email chưa xác minh, đã biết phiên bị thu hồi, chưa xác minh được phiên hiện hành, sai chủ, tài khoản chờ đóng hoặc chưa có xác nhận hợp lệ. Thử truy cập trạng thái từ tài khoản khác. | Core từ chối theo quyền hiện hành. 0 yêu cầu thu, 0 xác nhận 0đ và không lộ đơn, khả năng thanh toán riêng của đơn, trạng thái hay tham chiếu thuộc người khác. |
| AC-04 | Gửi mua với bản cũ kể cả tổng bằng nhau, số tiền khai khác bản chốt, combo đã ngừng cung cấp hoặc ưu đãi/quyền dành lượt đã hết hạn, bị thu hồi có hiệu lực hay mất điều kiện. Thử gửi 0đ cho đơn dương và chọn cổng cho đơn thực sự 0đ. | Core chặn thao tác hoặc nội dung sai. Giữ bản chốt hợp lệ và nêu bước xem lại, sửa hoặc xác nhận mới khi có quyền. Trong ca chỉ thay giá công bố mà bản chốt chưa sửa và các điều kiện B-01 còn hợp lệ, giữ giá/phân bổ đã chốt. 0 lần bắt đầu từ yêu cầu sai. |
| AC-05 | Xét điều kiện trước, đúng và sau hạn hold và giờ chiếu T. Thử suất chờ duyệt hủy, được mở lại, hoặc vẫn còn lý do dừng. Thử cả hai nhánh. | Chỉ nhận bắt đầu khi trước cả hạn hold và T, quyền ghế còn hiệu lực và suất cho phép mua. Hold đã lập vẫn có thể dùng trong khoảng T−5 đến trước T nếu đủ điều kiện. Dừng mua mới khi chờ hủy. Chỉ cho bắt đầu sau khi mở lại nếu vẫn đủ điều kiện, giữ hạn gốc. Khoản dương đã bắt đầu hợp lệ có đường xử lý kết quả theo Q47. |

### US2 — Xác nhận hoàn tất đơn 0đ (P1)

Khách thấy tổng 0đ do ưu đãi hợp lệ và xác nhận rõ việc mua đơn 0đ. Core tiếp nhận để B-06 xử lý nội bộ.

**Kiểm độc lập** dùng một đơn 0đ chỉ có ưu đãi tự động và một đơn 0đ có voucher thực sự áp dụng. Ghi riêng thời điểm B-05 tiếp nhận và B-06 quyết định.

| Ca | Điều kiện và thao tác | Kết quả quan sát được |
| --- | --- | --- |
| AC-06 | Bản hiện hành thật sự 0đ, đủ quyền và các điều kiện mua còn hiệu lực. Thử chỉ xem tổng, sau đó xác nhận riêng 0đ. | Xem tổng chưa tạo thao tác mua. Xác nhận riêng hợp lệ tạo một yêu cầu nội bộ gắn đúng đơn, phiên bản, ưu đãi và hold. B-05 báo đã tiếp nhận hoặc trả trạng thái Core hiện hành. 0 giao dịch thu, 0 liên hệ cổng, 0 đối soát khoản thu. Chỉ có ưu đãi tự động thì không có lượt voucher để dành/ghi dùng. |
| AC-07 | B-05 đã tiếp nhận 0đ. Khi B-06 quyết định ghi nhận, thử vẫn đủ điều kiện, đến đúng/sau hạn hold hoặc voucher, mất quyền ghế, hoặc có căn cứ ưu đãi đã mất hiệu lực. | B-06 kiểm lại ưu đãi, đúng hold, từng quyền ghế và lượt áp dụng. Đủ căn cứ thì B-06 có thể xác nhận mua đúng một lần. Nếu thiếu điều kiện, B-06 từ chối và không phát hành hoặc ghi dùng lượt. Ca hold hết hạn không mở lại mua. |
| AC-08 | Mất phản hồi sau khi gửi 0đ. Thử B-06 còn chờ, đã xác nhận, hoặc đã từ chối dứt khoát vì voucher hết hạn trong khi hold vẫn còn. Tra rồi gửi lại cùng mã và nội dung. | Chỉ tra lịch sử và trạng thái nội bộ Core. Giữ một yêu cầu và kết quả đã ghi, kể cả khi khách đổi kênh. Không đưa ra thông báo mua thành công khi chưa có bằng chứng Core. Chỉ mở lại thao tác phù hợp khi đủ điều kiện ở FR-09, giữ hạn gốc. |

### US3 — Tiếp tục an toàn khi kết quả chưa rõ (P1)

Khách lấy lại trạng thái của lần thao tác đã gửi sau khi mất phản hồi, quay về từ cổng, đổi kênh hoặc gặp thay đổi đồng thời.

**Kiểm độc lập** dùng cùng một đơn qua hai kênh, quan sát thứ tự quyết định tại Core, số thao tác, tác dụng phụ, giá/phân bổ, quyền ghế và lượt voucher.

| Ca | Điều kiện và thao tác | Kết quả quan sát được |
| --- | --- | --- |
| AC-09 | Gửi lặp cùng mã và nội dung. Đổi nội dung nhưng giữ mã. Sau đó dùng hai mã cho cùng lần bắt đầu, kể cả hai cổng khác nhau hoặc hai xác nhận 0đ. Thử lần đầu đang xử lý, chưa rõ hoặc đã kết thúc trước khi yêu cầu thứ hai đến. | Lặp đúng trả thao tác và kết quả đã có theo quyền. Lặp khác nội dung bị chặn. Cùng lần bắt đầu mua chỉ có một thao tác có hiệu lực. Yêu cầu hợp lệ đến sau tra thao tác gốc, kể cả đã kết thúc. Không mở khoản thu khác hoặc gửi xác nhận 0đ thứ hai. |
| AC-10 | Trong nhánh dương, mô phỏng lỗi chắc chắn trước khi gửi, timeout sau khi có thể đã gửi, mất phản hồi cổng/Core, hoặc Core khởi động lại và tra lần đầu chưa thấy kết quả. Thử đổi cổng khi vẫn chưa rõ. | Khách tra thao tác gốc trước. Nếu Core chứng minh chưa gửi và vẫn cho tiếp tục cùng lần, giữ đúng nội dung và lựa chọn đã xác nhận. Nếu chưa loại trừ cổng đã nhận, giữ chưa rõ và tiếp tục tra cứu/đối soát cùng giao dịch theo B-06. Kết quả tra vắng mặt hoặc chưa kết luận không mở lần thu mới hay đổi cổng. Không lặp tác dụng phụ hoặc thay hạn gốc. |
| AC-11 | Quay về hoặc mở lại app/chat với tín hiệu thành công, thất bại, khách rời cổng, hoặc không có tín hiệu. Thử hold hết hạn, kể cả sau lần khởi tạo hợp lệ trước khi suất bị dừng. | Đọc Core dưới đúng chủ đơn. Khi Core chưa có kết luận, trình bày đang xử lý/chưa rõ riêng với trạng thái hết hold. Không báo mua thành công, thất bại dứt khoát hoặc hiện vé từ tín hiệu quay về. B-06 tiếp tục xác minh khoản dương đã bắt đầu. Nếu đã thu sau khi mất quyền ghế, B-06 chuyển khoản thu đã xác minh sang R-03, không tự cấp ghế khác. |
| AC-12 | Đảo thứ tự ghi nhận giữa sửa đơn, B-08 bỏ đơn và B-05 trên cùng bản. Thử cả nhánh dương và 0đ, giữa các kênh, gồm bản sửa có tổng bằng bản cũ. | Sửa ghi trước thì yêu cầu cũ phải xem và xác nhận lại. Bỏ ghi trước thì B-05 từ chối. B-05 ghi trước thì sửa/bỏ bị chặn khi đang xử lý/chưa rõ hoặc đã mua. Không áp lại lệnh thua, không trộn bản chốt, không giải phóng nhầm ghế/lượt hoặc đổi hạn gốc. |
| AC-13 | Core xác nhận lần thu cũ thất bại/hủy dứt khoát và không còn khả năng thu từ lần đó, hoặc xác nhận nội bộ 0đ bị từ chối dứt khoát. Thử có/không còn hold, đủ/thiếu quyền và điều kiện mua. Gửi lại yêu cầu cũ. | Đọc được kết quả cũ, không tự mở lần mới. Chỉ cho thao tác mới phù hợp khi khách chủ động và Core xác minh điều kiện hiện hành. Mua lại cần khách xem và xác nhận lần mới trên bản hợp lệ, kể cả khi tổng giữ nguyên. |
| AC-14 | Buaa lỗi hoặc ngắt sau khi app/BFF đã gửi lệnh. Tiếp tục từ Web/Mobile trực tiếp. Đối chiếu khi phiên mất quyền, khi Core trả chờ/lỗi và khi có kết quả mua do B-06 trả. | Đường trực tiếp còn hoạt động cho phép tra cùng thao tác. Buaa chỉ đọc/đề xuất, app/BFF gửi sau xác nhận dưới quyền khách. Các kênh phân biệt đã tiếp nhận, chưa rõ và kết luận Core. Buaa chỉ trình bày đơn xác nhận/vé khi đã kiểm bằng chứng Core theo Constitution II. |

### Edge Cases

- T là giờ chiếu. Mốc T−5 thuộc quy tắc tạo hold B-01/B-02. B-05 dùng giờ và hạn gốc do Core cung cấp. Tại đúng hạn hold hoặc đúng T, Core chặn bắt đầu mới.
- Lỗi của lần gửi, trạng thái giữ ghế và kết quả mua là ba thông tin cần phân biệt. Việc hết hold hoặc khách quay về có thể xảy ra khi lần thu vẫn chưa rõ.
- B-04 định nghĩa quyền dành lượt. Với khoản dương đã bắt đầu hợp lệ, Core bàn giao quyền đang dành qua giai đoạn chưa rõ dù mốc giữ ghế đã qua. Quyền bàn giao lượt không tạo thêm thời gian giữ hoặc quyền ghế. Với 0đ, việc ghi nhận tại B-06 vẫn chịu mốc hiệu lực gốc của hold và ưu đãi/lượt.

## Requirements

### Functional Requirements

| Mã | Yêu cầu | Nguồn và ca nghiệm thu |
| --- | --- | --- |
| FR-01 | Trước khi chấp nhận bắt đầu, Core xác minh phiên và quyền mua hiện hành, đúng chủ, email đã xác minh, tài khoản không chờ đóng, đơn chờ mua, đúng phiên bản và đúng lần bắt đầu khách đang xem. Kiểm lại quyền khi cung cấp trạng thái và tham chiếu khôi phục. | BR-02/17, B-05, B-01 FR-11, NFR-SEC-01 · AC-03/04/09/14 |
| FR-02 | Core đối chiếu xác nhận của khách với đúng bản chốt hiện hành, gồm tổng VND, phân bổ, điều kiện mua, nguồn cung combo nếu có và ưu đãi/quyền lượt còn hợp lệ. Giữ giá bản chốt chưa sửa theo B-01 trong hạn giữ. Khi nội dung thay đổi hoặc mất điều kiện, yêu cầu xem và xác nhận lại nội dung hợp lệ. Giá client khai không quyết định số thu. | B-01 FR-10/11/13–16, B-04, BR-06/21 · AC-01/04/06/12 |
| FR-03 | Core chỉ cho bắt đầu khi hold gốc còn hiệu lực trên đúng quyền ghế, trước T và suất đang cho phép bắt đầu mua. Dừng bắt đầu mới khi suất chờ duyệt hủy. Khôi phục khả năng mua chỉ theo điều kiện hiện hành. Mọi lần tra, gửi lại, chuyển kênh hoặc mất phản hồi giữ nguyên hạn gốc. | BR-05/12/18, Q45/Q48/Q49 · AC-05/07/10/11/12/13 |
| FR-04 | Với khoản dương, khách xác nhận tổng đúng bản rồi xác nhận lựa chọn MoMo hoặc VNPAY có hỗ trợ đúng số tiền theo kênh/nguồn đã xác minh. Core chỉ khởi tạo yêu cầu thu gắn bản và lựa chọn ấy. Khi kênh không phù hợp hoặc chưa xác minh, chỉ cho khách chọn trong các phương án hợp lệ và nêu đường tiếp tục nếu không còn lựa chọn. Giữ đúng số tiền. | BR-27, Q118, OPEN-03 · AC-01/02/04 |
| FR-05 | Với tổng đúng 0đ do ưu đãi hợp lệ, Core yêu cầu xác nhận mua 0đ riêng, tiếp nhận đúng bản và chuyển B-06 xử lý nội bộ. Nhánh này có 0 giao dịch thu, liên hệ cổng hoặc đối soát khoản thu. Sau mất phản hồi chỉ tra Core. B-06 kiểm lại ưu đãi, hold, từng quyền ghế và lượt tại lúc ghi nhận mua. | BR-06/21, Q77, B-01 AC-29/36 · AC-04/06/07/08 |
| FR-06 | Lặp cùng mã thao tác và cùng nội dung giữ nguyên lần bắt đầu và kết quả đã ghi. Dùng cùng mã cho nội dung khác bị từ chối. Các mã khác nhau cho cùng lần bắt đầu trên một đơn chỉ được dẫn tới một thao tác có hiệu lực, ngay cả khi khác thiết bị/kênh/cổng hoặc thao tác gốc đã kết thúc khi lệnh đến sau. | B-01 FR-11/16 và bàn giao, NFR-COR-01 · AC-08/09/10/13 |
| FR-07 | Sau lỗi hoặc mất phản hồi gây kết quả chưa rõ, tra Core theo thao tác gốc trước khi thử lại. Với khoản dương có thể đã đến cổng, giữ cùng định danh và chuyển căn cứ để B-06 tra cứu/đối soát. Không tạo lần thu thay thế khi chưa có kết luận đáng tin. Dấu hiệu quay về từ cổng chỉ dẫn đến tra trạng thái Core. | BR-05/06/27, Q15/Q49/Q118, ADR-0027 · AC-08/10/11/14 |
| FR-08 | Core quyết định nhất quán khi sửa, B-08 hoặc bắt đầu mua cạnh tranh. Lệnh đã ghi làm căn cứ xét lệnh còn lại. B-05 ghi trước thì chặn sửa/bỏ khi đang xử lý, chưa rõ hoặc đã mua. Khoản dương đã bắt đầu hợp lệ bàn giao lượt voucher còn dành trong khi chờ kết luận, B-06 chỉ ghi dùng khi xác nhận mua. Với 0đ, giữ mốc hiệu lực ban đầu khi B-06 kiểm lại. | B-01 FR-11/15/16, B-04 bàn giao, BR-05/06/21 · AC-06/07/08/09/12 |
| FR-09 | Sau thất bại/hủy dứt khoát của khoản dương hoặc từ chối dứt khoát 0đ, Core chỉ mở lại sửa/bỏ/mua theo quyền nếu chưa mua, không còn thao tác đang xử lý/chưa rõ, hold còn hạn và thao tác đích đủ điều kiện. Mua lại là ý định mới do khách xác nhận sau khi thấy kết luận cũ. Nếu có lượt voucher, Core xét quyền hiện hành và hạn gốc trước khi trả quyền về đơn chờ. | B-01 FR-11/15 và bàn giao, Q15/Q49 · AC-08/10/12/13 |
| FR-10 | B-05 bàn giao cho B-06 tham chiếu ổn định tới lần bắt đầu, đúng đơn, bản chốt, nhánh, xác nhận, tổng/phân bổ và quyền ghế/ưu đãi liên quan. Khoản dương có thêm lựa chọn thu và tham chiếu cần thiết để B-06 xác minh giao dịch, kể cả khi chưa rõ. B-06 sở hữu kết luận mua và phát hành, phối hợp R-03 khi đã thu nhưng mất quyền ghế. | BR-05/06/21, Q15/Q47/Q77, B-01/B-04 · AC-01/06/07/10/11 |
| FR-11 | Web/Mobile và app/BFF của Buaa chuyển xác nhận dưới danh tính khách. Buaa đọc và đề xuất với dữ liệu đã lọc. Các kênh trình bày trạng thái Core và bước tiếp theo. Buaa cần bằng chứng Core đã xác minh bằng mật mã hoặc chữ ký rõ ràng để báo đơn xác nhận/vé. | Constitution I/II, BR-17, đặc tả chat CB-05/06 · AC-03/11/14 |

### Non-functional Requirements

| Mã | Yêu cầu và điều kiện kiểm chứng |
| --- | --- |
| NFR-B05-01 | [NFR-COR-01 và NFR-DUR-01](../nfr/recovery-and-correctness.md). Dùng dữ liệu/DB thử cô lập. Đối chiếu bản ghi và tác dụng phụ qua cạnh tranh, ngắt tiến trình trước/sau khi ghi hoặc gửi, và đọc lại khi DB còn nguyên. Mục tiêu 0 vi phạm bất biến và áp dụng mốc khôi phục ≤ 5 phút cho bài restart toàn hành trình đã duyệt. Khoản cổng đang chờ giữ trạng thái trung thực, không gán mốc này cho thời gian đối tác chốt. |
| NFR-B05-02 | [NFR-SEC-01](../nfr/security.md) và [NFR-PRIV-01/NFR-SEC-02](../nfr/privacy-and-audit.md). Kiểm sai chủ và phiên mất quyền/không xác minh được. Dấu vết nghiệp vụ đủ đối chiếu bắt đầu, lặp, bàn giao và kết quả. Nhật ký chẩn đoán và dữ liệu cho client/Agent loại bỏ bí mật, credential, nội dung giao dịch thô và dữ liệu cá nhân không cần thiết. |
| NFR-B05-03 | [NFR-ACC-01](../nfr/accessibility.md) và [NFR-REL-01](../nfr/ai-agent.md), [NFR-PERF-01/02](../nfr/performance.md). Đánh giá thao tác xác nhận, thông báo chờ/lỗi và phục hồi sau khi rời cổng trên Web/Mobile. Tổng tiền, hạn giữ và trạng thái có cách đọc không phụ thuộc màu. Có đường trực tiếp để đọc lại trạng thái khi Buaa lỗi, nếu Core và các phụ thuộc của kênh trực tiếp còn hoạt động. Giữ ngưỡng Web/Mobile áp dụng cho phần ứng dụng và đo riêng chặng cổng. |

### Key Entities

- **Bản chốt đơn chờ**. Chủ đơn, phiên bản nội dung, suất, ghế, hold và hạn gốc, tổng VND, phân bổ và căn cứ ưu đãi/lượt. Có tham chiếu lần bắt đầu mua hiện hành để khách tra cứu.
- **Thao tác bắt đầu mua**. Xác nhận của khách gắn đúng bản chốt, lần mua và nhánh. Cho phép lấy lại lần đã gửi và kết quả mà Core đã ghi.
- **Yêu cầu thanh toán khoản dương**. Cổng và nguồn tiền đã chọn, số phải trả chính xác và tham chiếu liên kết để B-06 xác minh.
- **Yêu cầu hoàn tất đơn 0đ**. Xác nhận mua nội bộ gắn đúng bản và hold. B-06 quyết định trạng thái mua từ căn cứ Core.

## Success Criteria

### Measurable Outcomes

- **SC-01** · Mỗi ca hợp lệ của AC-01 mở được đúng một yêu cầu thu và bàn giao đúng đơn, tổng và lựa chọn. AC-02/03/04/05 có 0 lần bắt đầu sai quyền, sai phiên bản, sai số tiền, sai kênh hoặc quá hạn.
- **SC-02** · Mọi ca 0đ có 0 liên hệ cổng, 0 giao dịch tiền và 0 đối soát khoản thu. Mỗi xác nhận 0đ hợp lệ bàn giao tối đa một yêu cầu nội bộ. Chỉ ca B-06 ghi đủ căn cứ mới có kết quả mua xác nhận (AC-06/07/08/09).
- **SC-03** · Qua mọi biến thể lặp, timeout, quay về, khởi động lại và tranh chấp, 0 lần thu hoặc xác nhận trùng, 0 lần kéo dài hold, 0 lần mở khoản thu mới khi lần cũ chưa rõ. Thao tác hợp lệ vẫn tiến được và số lần xử lý, trạng thái lưu cùng hạn gốc được đối chiếu (AC-08–AC-13).
- **SC-04** · Qua các ca đổi kênh, sai quyền và quay về, 0 lần lộ trạng thái ngoài quyền và 0 lần thông báo mua/vé thiếu bằng chứng Core. Người dùng có thể xác định đang chờ, đã có kết luận hoặc cần thực hiện bước nào theo trạng thái đã biết (AC-03/10/11/14).

## Assumptions

| Nguồn, phiên bản và trạng thái | Áp dụng cho B-05 |
| --- | --- |
| [Mô hình sản phẩm](../../03-product/use-cases.md#4-quy-tắc-đã-thống-nhất) và [mô tả B-05/B-06](../../03-product/use-case-descriptions.md#b-05--thanh-toán-đơn) · BR-05/06/12/18/21/27, Q15/Q45/Q49/Q77/Q118, OPEN-03 | Nguồn quyết định nghiệp vụ cho phạm vi này. Q47 chi phối kết quả khoản dương đã bắt đầu hợp lệ trước khi suất dừng. |
| [B-01 Spec](../010-booking-order/spec.md), [Plan](../010-booking-order/plan.md), [hợp đồng bàn giao](../010-booking-order/contracts/booking.md#bàn-giao-b-05b-06) · bản có trên `main` tại `c45b6b588f6e1615383afa5d72cb3408b92df2ad` | B-01 cấp bản chốt và ranh giới mua/sửa/bỏ. Kế thừa hành vi kiểm phiên bản và lần bắt đầu đã quan sát. Xác nhận chi tiết hợp đồng ở Plan B-05. |
| B-04 · bản Draft tại `dc22a20976b5f8cc40662b53c51d515b958c8aa1` trong PR #32. [Spec](https://github.com/NhiBuaa/movie-booking-agent/blob/dc22a20976b5f8cc40662b53c51d515b958c8aa1/docs/05-specs/012-apply-order-voucher/spec.md) · [Plan](https://github.com/NhiBuaa/movie-booking-agent/blob/dc22a20976b5f8cc40662b53c51d515b958c8aa1/docs/05-specs/012-apply-order-voucher/plan.md) · [Hợp đồng](https://github.com/NhiBuaa/movie-booking-agent/blob/dc22a20976b5f8cc40662b53c51d515b958c8aa1/docs/05-specs/012-apply-order-voucher/contracts/voucher.md#bàn-giao-nội-bộ-core) | Dùng để đối chiếu quyền dành lượt, bàn giao đúng bản và điều kiện ghi dùng. Quyết định sản phẩm theo mô hình và B-01. Plan B-05 cần xác nhận lại điểm tích hợp theo phiên bản B-04 có hiệu lực. |
| [Mô tả B-06](../../03-product/use-case-descriptions.md#b-06--xử-lý-kết-quả-thanh-toán-và-phát-hành-vé) · chưa tìm thấy Spec Kit B-06 riêng trên main hay PR đang mở tại mốc đối chiếu | B-05 đặc tả thông tin cần bàn giao. Hợp đồng hậu xử lý sẽ đối chiếu với B-06 và B-01 ở Plan. B-06 sở hữu xác minh kết quả, xác nhận đơn, chuyển quyền ghế và phát hành vé. R-03 sở hữu thực hiện và theo dõi hoàn tiền. |
| [ADR-0027](../../06-decisions/0027-direct-http-and-node-crypto-for-payment-gateways.md) · đã duyệt cách tích hợp. [OPEN-03](../../03-product/use-cases.md#6-các-quyết-định-còn-mở) · còn điều kiện thực thi | MoMo/VNPAY là hai cổng đã chọn. Quyền merchant và nguồn tiền, hạn mức/khoản nhỏ, liên kết/QR nếu áp dụng, kết quả tra cứu/đối soát và điều kiện thử lại vẫn cần xác minh. Giữ yêu cầu đã duyệt về thu đúng tiền và nghĩa vụ hoàn khoản nhỏ. Plan sẽ định nghĩa cách thu thập bằng chứng sandbox riêng cho từng cổng. |

Giới hạn thiết kế B-05 gồm điểm xác nhận mua, khởi tạo và tra trạng thái qua Core. Việc tính lại ưu đãi, sửa đơn, bỏ hold, xác minh kết quả cuối, phát hành vé và thực hiện hoàn tiền thuộc các luồng sở hữu đã dẫn. Các trang/adapter mô phỏng hiện hữu chỉ dùng để nhận diện bề mặt cần tách khỏi luồng thật.
