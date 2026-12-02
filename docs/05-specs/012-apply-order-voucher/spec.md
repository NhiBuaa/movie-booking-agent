# Feature Specification — B-04 Áp dụng voucher vào đơn

- **Nhánh** · `docs/apply-order-voucher`
- **Ngày** · 2026-12-02
- **Trạng thái** · Dự thảo v0.1.2
- **Nguồn yêu cầu** · [B-04, BR-20…BR-22, BR-28…BR-29, Q171 và OPEN-02](sources.md#nguồn-quyết-định)

B-04 mở rộng B-01 tại **EP-VOUCHER**, sau khi biết suất, ghế và combo khách chọn nếu có, trước khi khách xác nhận nội dung và tổng tiền. Khách có thể tiếp tục B-01 mà không dùng mã. Cinema Core là nơi duy nhất quyết định giá, điều kiện, tiền giảm và quyền dùng voucher. Phạm vi là yêu cầu nghiệp vụ chung cho Customer Web, Customer Mobile và Buaa qua app/BFF.

## Clarifications

### 2026-12-02

- **B04-Q1 — Phương án đồng hạng.** Khi các phương án hợp lệ cùng tổng thực trả nhưng có phân bổ khác, Core chọn theo thứ tự cố định và hiển thị phân bổ đã chọn trước khi khách xác nhận. Đây là thứ tự chọn *giữa các phương án*, tách với thứ tự chia đồng lẻ trong B01-R5. Plan xác định khóa xếp thứ tự ổn định.
- **B04-Q2 — Khoản giảm voucher bằng 0đ.** Mã giảm 0đ không chiếm lượt. Với mã giảm trên 0đ, chỉ dòng thực sự được phân bổ trên 0đ từ mã là phần hưởng mã khi xét khôi phục, kể cả khi dòng khác từng đủ điều kiện.

### Session 2026-12-02

- Q: Nếu voucher có thể giảm cả vé và combo, nhưng ưu đãi tự động trên vé không cho chồng mã, Core có được giữ ưu đãi trên vé và chỉ áp voucher cho combo không? (B04-Q3) → A: Có. Xét xung đột theo từng dòng. Nếu điều kiện chương trình cho phép dùng voucher trên một phần đơn, Core có thể giữ ưu đãi tự động trên dòng xung đột và dùng voucher trên các dòng khác còn đủ điều kiện.

## User Scenarios & Testing

### US1 — Tiếp tục có hoặc không có voucher (P1)

Khách biết khoản ưu đãi sẽ áp dụng và được tự sửa lựa chọn trước khi xác nhận. Nghiệm thu riêng với một B-01 hợp lệ, ghế đã chọn và danh mục ưu đãi thử.

| Ca | Điều kiện và thao tác | Kết quả quan sát |
| --- | --- | --- |
| AC-01 | Bỏ qua EP-VOUCHER, thử với đơn chỉ vé và đơn có combo. | Core vẫn tính phương án tự động hợp lệ có lợi nhất cho toàn đơn. Khách có thể xác nhận và tiếp tục B-01. Không có lượt voucher được dành hoặc dùng. |
| AC-02 | Chọn mã hợp lệ rồi thử đưa thêm mã thường hoặc voucher đổi điểm. Sau đó khách chọn thay hoặc bỏ mã. | Báo giá có tối đa một mã. Core từ chối yêu cầu áp đồng thời hai mã, giữ lựa chọn/bản đang có hiệu lực. Khách xác nhận báo giá cho đúng lựa chọn thay hoặc bỏ. |
| AC-03 | Thử riêng mã sai, chưa hiệu lực, đến đúng hạn/hết hạn, đã dùng/hết lượt, bị thu hồi và voucher của tài khoản khác. | Core không dùng mã để giảm hay dành lượt, không sửa giá đã xác nhận. Khách được báo lý do theo quyền và có thể đổi hoặc bỏ. Mã sai và mã không được phép biết có phản hồi không phân biệt, không lộ chủ hoặc trạng thái riêng. Với mã được phép biết, phân biệt hết hạn, đã dùng/hết lượt và điều kiện chưa đạt. |
| AC-04 | Thử L-02 với voucher cấp đúng, phần đủ điều kiện 8.000đ, sau khi M-10 công bố điều kiện mới trong danh mục đổi điểm cho lượt cấp mới. Dùng đúng tài khoản để đặt cho người đi cùng. Sau xác nhận mua, thử lại cùng mã ở đơn khác. | Core kiểm theo điều kiện lúc cấp: 90 ngày, không tối thiểu, phạm vi toàn chuỗi cho phần đang mở bán hợp lệ và điều kiện kết hợp lúc cấp. Khách thấy giảm 8.000đ, dư 2.000đ không được giữ, không nhận tiền hay phải đổi điểm lại. Mã đã dùng không dùng cho đơn khác. |

### US2 — Xem phương án giá và phân bổ từng đồng trước khi xác nhận (P1)

Khách kiểm được giá niêm yết, ưu đãi tự động, giảm từ mã và thực trả từng dòng. Nghiệm thu với đơn gồm vé và combo có cả dòng đủ điều kiện và dòng ngoài phạm vi ưu đãi.

| Ca | Điều kiện và thao tác | Kết quả quan sát |
| --- | --- | --- |
| AC-05 | Vé 100.000đ và combo 50.000đ. Vé có hai ưu đãi tự động 10.000đ và 20.000đ cùng được phép kết hợp mã, combo có ưu đãi riêng 5.000đ. Mã giảm 25% chỉ trên vé, trần 15.000đ, đơn tối thiểu 125.000đ sau ưu đãi tự động. | Core chọn tự động 20.000đ trên vé và 5.000đ trên combo. Tổng trước mã đúng ngưỡng 125.000đ. Giảm từ mã trên cơ sở 80.000đ bị chặn ở 15.000đ. Thực trả vé/combo 65.000đ/45.000đ, tổng 110.000đ. Nâng ngưỡng lên 125.001đ thì phương án ban đầu không hợp lệ. Nếu không có ràng buộc khác, Core chọn giảm tự động 20.000đ trên vé, bỏ ưu đãi tự động combo để trước mã là 130.000đ và thực trả 115.000đ. Phương án chỉ giảm tự động 10.000đ trên vé và 5.000đ trên combo vẫn đạt ngưỡng nhưng thực trả 120.000đ. |
| AC-06 | Chỉ một vé 100.000đ, ưu đãi tự động 30.000đ và mã giảm 20.000đ xung đột trên vé. Thử lần hai với điều kiện mã mà mọi phương án có mã đều không đạt. | Lần đầu Core báo xung đột, trình phương án có mã với tổng 80.000đ và phương án bỏ mã có lợi hơn với tổng 70.000đ. Lần hai Core báo không có phương án dùng mã hợp lệ. Cả hai lần khách tự chọn và xác nhận, Core không tự bỏ hoặc thay mã. |
| AC-33 | Vé 100.000đ có ưu đãi tự động 30.000đ cấm chồng mã trên vé. Combo 50.000đ không có ưu đãi tự động. Mã giảm 20% áp được cho vé và combo, không có ràng buộc khác. Thử lần lượt chính sách cho dùng mã trên phần đủ điều kiện còn lại và chính sách yêu cầu mã áp cho cả hai dòng. | Khi được áp theo phần, Core giữ giảm tự động 30.000đ trên vé, cho vé nhận 0đ từ mã và giảm 10.000đ từ mã trên combo. Thực trả vé/combo 70.000đ/40.000đ, tổng 110.000đ. Khi mã bắt buộc áp cho cả hai dòng, phương án trên không hợp lệ. Core chọn bỏ ưu đãi tự động trên vé để mã giảm 20.000đ/10.000đ, thực trả 80.000đ/40.000đ, tổng 120.000đ. Cả hai ca hiển thị phân bổ trước khi khách xác nhận. |
| AC-07 | Vé 100.000đ và combo 50.000đ. Tự động A giảm chung 20.000đ và bắt buộc cả hai dòng cùng hưởng. Tự động B chỉ giảm 20.000đ trên vé. Cả hai phương án hợp lệ có cùng tổng 130.000đ. Lặp cùng chính sách với thứ tự đầu vào đảo. | Core luôn chọn cùng một phương án theo thứ tự cố định, trình đúng phân bổ trước xác nhận. Tiền thực trả của vé là 86.667đ nếu chọn A hoặc 80.000đ nếu chọn B, theo thứ tự quy định. Sau mua, R-02 dùng đúng số đã xác nhận của vé khi hủy. |
| AC-08 | Ba dòng bằng giá 100.000đ gồm hai dòng vé và một combo, đều đủ điều kiện chia 10.000đ. Thêm combo ngoài phạm vi 20.000đ. Vé đầu theo thứ tự B-01 có thể là cả cặp Sweetbox giá 100.000đ. Đảo thứ tự gửi. | Phân bổ theo thứ tự chuẩn là 3.334đ/3.333đ/3.333đ/0đ. Thực trả lần lượt 96.666đ/96.667đ/96.667đ/20.000đ, tổng 310.000đ. Cặp Sweetbox là một dòng tiền và vẫn chiếm hai vị trí ghế. |
| AC-09 | Hai vé 100.000đ và 50.000đ. Vé đầu giảm tự động 50.000đ và chương trình cho chồng mã. Mã cố định giảm chung 30.001đ. Thử riêng mã 10% trên một dòng giá sau tự động 101đ với trần 9đ và với trần 20đ. | Hai cơ sở sau tự động là 50.000đ/50.000đ. Chia mã 15.001đ/15.000đ, hai dòng trả 34.999đ/35.000đ. Mã 10% giảm lần lượt 9đ và 10đ trong hai ca trần. Một mã cố định lớn hơn tổng phần hợp lệ chỉ giảm đến tổng đó. |
| AC-10 | Mã hợp lệ về chủ, hạn và điều kiện chương trình, nhưng toàn phần áp được đã giảm tự động về 0đ hoặc khoản mã tính ra nhỏ hơn 1đ. | Core báo mã không tạo khoản giảm trên phương án đó. Không ghi là mã đã áp dụng, không dành hay tiêu lượt. Nếu còn phương án hợp lệ thực sự dùng mã thì xử lý theo FR-04. Nếu không, khách tự chọn tiếp tục không mã hoặc đổi mã và xác nhận. |

### US3 — Xác nhận đúng phiên bản, giữ lượt và bàn giao mua (P1)

Khách có thể duyệt giá mới hoặc thử lại mà không mất lượt đang giữ hợp lệ và không khởi tạo lần mua trùng. Nghiệm thu trên B-01 có voucher hữu hạn, có đối chứng với khoản dương và 0đ.

| Ca | Điều kiện và thao tác | Kết quả quan sát |
| --- | --- | --- |
| AC-11 | Giá, chính sách, tập dòng, mức giảm hoặc phân bổ thay đổi sau báo giá, trước lập đơn. Thử cùng tổng nhưng phân bổ khác. | Core từ chối xác nhận bản cũ, không tạo đơn, hold hoặc dành lượt từ bản cũ. Khách xem thay đổi và xác nhận lại đúng nội dung hiện hành. |
| AC-12 | Đơn chờ còn hạn hold. Đổi giá niêm yết hoặc chính sách tự động khi khách chưa sửa. Sau đó khách sửa voucher hoặc bỏ/thay combo bị tắt, làm thay đổi ngưỡng voucher. | Khi chưa sửa, Core giữ giá và phân bổ đã chốt. Combo bị tắt hoặc voucher mất quyền có thể chặn mua bản cũ dù đang giữ giá. Khi khách sửa, Core báo lại toàn đơn theo chính sách hiện hành. Nếu không còn phương án có mã hợp lệ, báo để khách chọn bỏ/đổi. Khi xác nhận sửa thành công, giữ nguyên đơn, suất, ghế, hold và hạn gốc. |
| AC-13 | Hai đơn khác ghế xem cùng một lượt cuối rồi xác nhận lập đơn đồng thời. Phát lại thao tác thắng sau mất phản hồi hoặc tiến trình Core khởi động lại. | Báo giá không giữ lượt. Chỉ một đơn dành lượt và có hold. Đơn thua không có đơn, hold hay lượt mới. Thử lại trả kết quả gốc, không tăng lượt hoặc đổi hạn. |
| AC-14 | Đơn chờ có mã A và phân bổ cũ. Khách xác nhận đổi sang mã B. Thử B còn lượt, B bị tranh mất lượt và B hết hạn trước lúc ghi. Thử riêng trường hợp bỏ mã/B-08 và hết hạn khi tác vụ nền chưa chạy. | Sửa thành công đồng thời chốt toàn bộ phiên bản mới, dành B và trả A đúng một lần. Khi không thể dành B, toàn bộ bản sửa bị từ chối, giữ A nếu A vẫn hợp lệ và giữ nguyên bản giá cũ. Bỏ mã/B-08 hợp lệ trả đúng lượt. Quyền dành kết thúc tại hạn sớm hơn giữa hold và voucher hoặc lúc thu hồi có hiệu lực, kể cả tác vụ nền chưa chạy. |
| AC-15 | Sửa hoặc bỏ cạnh tranh với bắt đầu mua, hoặc hai lần bắt đầu mua cùng đơn; đảo thứ tự Core ghi nhận và thử giữa các kênh. Với khoản dương, thử hết hold khi kết quả thu chưa rõ rồi kết quả dứt khoát. | Chỉ kết quả hợp lệ ghi trước có hiệu lực. Sau sửa, bản cũ không mua được. Bắt đầu mua trước khóa sửa/bỏ, lần mua cạnh tranh tra thao tác đã ghi. Core giữ lượt đã bàn giao khi khoản thu chưa rõ và chỉ tiêu lượt khi xác nhận mua. Khi thất bại/hủy dứt khoát, mở lại theo quyền, điều kiện và hạn gốc B-01. Không tự phát vé khi khoản thu thành công nhưng mất quyền ghế. |
| AC-16 | Đơn 0đ do voucher hợp lệ, khách xác nhận riêng và Core ghi nhận B-06 khi hold, quyền ghế và lượt còn hiệu lực. Làm mất phản hồi sau ghi rồi gửi lại cùng thao tác. Đối chứng bằng đơn 0đ chỉ do ưu đãi tự động. | Core xác nhận mua và phát quyền đúng một lần. Lượt chỉ được ghi đã dùng khi voucher thực sự tham gia và Core xác nhận mua. Thử lại trả kết quả đã ghi. Đơn chỉ dùng ưu đãi tự động không ghi lượt voucher. |
| AC-23 | Đơn 0đ chờ mua, còn hold và đang dành lượt. Voucher phát sinh từ điểm ghi sai, chưa dùng và Core xác minh chưa có giao dịch mua đang xử lý hoặc chưa rõ. Quản lý đúng rạp đề nghị L-09, quản trị viên toàn chuỗi xác minh và duyệt tại L-10 theo Q104/Q107. Core ghi thu hồi trước khi khách bắt đầu mua. | Đề nghị L-09 tự nó không đổi quyền. Khi thu hồi có hiệu lực, quyền dành chấm dứt và Core chặn bắt đầu mua bản dùng mã đó, không phát quyền, không ghi lượt đã dùng. Khi còn hold và đủ quyền, khách có thể chọn sửa hoặc bỏ theo B-01. |
| AC-24 | Khách xác nhận riêng đơn 0đ và bắt đầu mua hợp lệ trước hạn. Thử hai biến thể khi B-06 chưa ghi: đến đúng hoặc sau hạn hold trong khi voucher còn hạn, và đến đúng hoặc sau hạn voucher trong khi hold còn hạn. | Core từ chối ghi nhận mua, không phát quyền hoặc tiêu lượt, không kéo dài hold/lượt. Nếu chỉ voucher hết hạn và kết quả đã bị từ chối dứt khoát, khách có thể sửa hoặc bỏ theo B-01 khi còn hold và đủ quyền. Hold đã hết hạn thì không mở lại sửa/mua. |
| AC-25 | Với voucher từ điểm ghi sai, yêu cầu thu hồi đã có quyết định sửa sai theo Q104 nhưng cạnh tranh sau khi Core đã ghi nhận bắt đầu mua hợp lệ. Thử lúc đang xử lý và lúc kết quả chưa rõ với cả xác nhận nội bộ 0đ và khoản dương. | Core tra cứu kết quả thao tác, chưa thực thi thu hồi theo Q107 và không làm mất quyền do yêu cầu thu hồi đang chờ. Ở nhánh 0đ, hold và lượt vẫn phải còn hợp lệ tại lúc ghi theo AC-24. Việc chờ xác minh không kéo dài thời hạn 0đ. |
| AC-26 | Sau AC-25, Core xác minh kết quả cuối. Thử mua thành công và thất bại/hủy hoặc bị từ chối dứt khoát khi voucher chưa dùng và không còn giao dịch khác đang xử lý hoặc chưa rõ. | Mua thành công ghi lượt đã dùng, không thu hồi lượt đã dùng theo Q107. L-10 xử lý sửa sai theo Q105 nếu voucher đã dùng không thể thu hồi. Khi mua thất bại/hủy/từ chối dứt khoát, L-10 chỉ thực thi thu hồi nếu Core kiểm lại đủ Q107. Core áp dụng Q108 cho phần điểm đúng nếu có và xử lý phần điểm sai đúng một lần. Nếu thu hồi có hiệu lực, quyền dùng mã kết thúc, bản đơn chờ đủ điều kiện sửa/bỏ theo B-01 nhưng không tiếp tục mua bằng mã đó. |

Trong mọi biến thể 0đ của AC-16 và AC-23…AC-26, Core xử lý xác nhận và tra cứu nội bộ. Không gọi cổng thanh toán, ghi khoản thu giả hoặc mở đối soát khoản thu muộn.

### US4 — Giữ căn cứ thực trả và quyền ưu đãi khi hủy (P2)

Core cung cấp cho R-02/R-07 cùng phân bổ đã chốt để hoàn đúng phần mua bị hủy và xử lý đúng lượt. Nghiệm thu bằng các đơn đã mua có phân bổ theo Q171 và lịch sử sử dụng khác nhau.

| Ca | Điều kiện và thao tác | Kết quả quan sát |
| --- | --- | --- |
| AC-17 | Từ AC-08 hủy vé thứ hai đủ điều kiện, các phần còn lại tiếp tục hưởng mã dù dưới ngưỡng trước đây. Thử riêng hủy một phần có thực trả 0đ. | Nghĩa vụ hoàn của vé thứ hai là 96.667đ, phân bổ gốc các phần giữ nguyên, không trả lượt. Phần thực trả 0đ có quyền được xét hủy, không ghi nghĩa vụ hoàn tiền 0đ. |
| AC-18 | Ba dòng đủ điều kiện có phân bổ voucher 2đ/1đ/0đ. Hủy đúng chính sách và vô hiệu hai dòng đầu chưa dùng, giữ dòng 0đ. Thử biến thể giữ một dòng hưởng 1đ và lặp lệnh hủy. | Chỉ hai dòng phân bổ dương là phần hưởng. Với mã còn hạn, trả đúng một lượt ngay khi đủ điều kiện và Core xác nhận hủy, không đợi tiền về. Giữ dòng hưởng 1đ thì không trả lượt. Lặp không khôi phục/cấp bù lần hai. |
| AC-19 | Tự hủy được xử lý đúng hạn. Tất cả dòng hưởng voucher đều chưa soát/giao, đã được duyệt hủy và bị vô hiệu quyền, nhưng voucher đã hết hạn tại lúc xét khôi phục. | Giữ hạn gốc. Không khôi phục thành lượt còn dùng được, không gia hạn hoặc cấp bù. |
| AC-27 | Tại lúc Core xác nhận hủy và vô hiệu toàn bộ phần hưởng mã, tất cả đều chưa soát/giao và mã vẫn còn hạn. Thử riêng tự hủy hợp lệ R-02 và rạp hủy suất trước giờ chiếu R-07. Gửi lại xử lý hủy sau khi mã đã hết hạn. | Khôi phục đúng một lượt của mã gốc, giữ hạn, giá trị và điều kiện gốc, ngay sau xác nhận hủy kể cả khi hoàn tiền còn chờ. Lặp sau khi mã hết hạn không tạo voucher bù cho lượt đã khôi phục. |
| AC-28 | Tất cả phần hưởng mã đều chưa soát/giao, đã được hủy và vô hiệu quyền. Thử riêng rạp hủy trước giờ chiếu khi mã đã hết hạn tại lúc xét khôi phục, và tự hủy với yêu cầu gửi khi mã còn hạn nhưng rạp xử lý trễ làm mất hạn. Đối chứng ca tự hủy xử lý trễ nhưng mã đã hết hạn trước khi khách gửi. | Hai ca đủ Q82 cấp một voucher bù có hạn 14 ngày từ lúc Core cấp thành công, giữ loại, mức, trần và điều kiện gốc còn khả dụng. Ca đối chứng không được cấp bù theo căn cứ trễ. Mã gốc không đổi hạn. |
| AC-29 | Rạp hủy suất do sự cố đang chiếu, có vé hưởng mã đã soát. Tất cả phần hưởng được xử lý hủy/hoàn, không còn phần hưởng giữ lại. Mã còn hạn tại lúc xét. | Theo Q83, khôi phục đúng lượt gốc, giữ nguyên hạn và lịch sử soát, không cấp thêm voucher. |
| AC-30 | Cùng tình huống sự cố và toàn bộ phần hưởng được xử lý như AC-29, nhưng mã đã hết hạn tại lúc xét. Dùng mã gốc giảm 20%, trần 50.000đ, đơn cũ chỉ được giảm 20.000đ. Gửi lại xử lý cùng lượt gốc. | Theo Q86, cấp bù đúng một lần. Voucher bù vẫn giảm 20%, trần 50.000đ, có hạn 14 ngày từ lúc cấp thành công. Lịch sử soát được giữ. Không cấp thêm voucher hoặc hoàn điểm cùng lượt. |
| AC-31 | Sự cố đang chiếu như AC-29/30 nhưng combo đã giao đúng, hưởng giảm dương từ cùng lượt và được giữ lại. Thử cả mã còn hạn và hết hạn. | Giữ lịch sử soát và phân bổ gốc cho phần còn lại. Không trả lượt gốc hoặc cấp bù khi combo còn hưởng mã. |
| AC-32 | Một ca đủ điều kiện cấp bù theo AC-28 hoặc AC-30 có điều kiện gốc chỉ áp dụng cho phim đã ngừng chiếu. Thử sửa khi chưa có quyết định L-10, rồi thử khi quản trị viên toàn chuỗi duyệt chỉnh đúng điều kiện không còn khả dụng và ghi lý do. | Không tự nới điều kiện trước khi L-10 duyệt. Core dùng và hiển thị rõ điều kiện đã điều chỉnh hợp lệ, giữ các điều kiện còn khả dụng, loại/mức/trần và hạn 14 ngày của voucher cấp bù. B-04 kiểm và tính giá theo điều kiện có hiệu lực. |

### Edge Cases

- Với gián đoạn tra cứu hoặc tính giá, Core không kết luận mã sai hoặc trả báo giá bỏ mã như một kết quả đã kiểm chứng. Khách có thể thử lại hoặc chủ động chọn bỏ mã để Core báo giá lại.
- Bỏ qua bước voucher ở bản nháp không tác động lượt đang dành cho một phiên bản đơn chờ. Bỏ mã trên đơn chờ cần xác nhận sửa còn đủ điều kiện, hoặc giải phóng theo B-08/hết hạn.
- Phân biệt tổng bằng 0đ với khoản dương nhỏ. Khoản dương vẫn thuộc B-05 và OPEN-03, giữ nguyên số tiền nếu chưa có kênh thu hỗ trợ chính xác.
- Cùng tổng tiền không cho phép thay mã, đổi phân bổ, ghế/giá/điều kiện, hoặc thay nội dung combo đã xác nhận. B-03 sở hữu kiểm tra cung cấp và chi tiết combo, gồm điểm còn mở sau lập đơn trong [nguồn đối chiếu](sources.md#ranh-giới-với-b-01-và-b-03).

### Nghiệm thu lỗi tạm thời và yêu cầu phi chức năng

| Ca | Điều kiện và thao tác | Kết quả quan sát |
| --- | --- | --- |
| AC-20 | Thử lệnh sau thu hồi quyền, mất phản hồi và khởi động lại Core với dữ liệu còn nguyên. Thử riêng đích audit gián đoạn và Core không thể ghi bền sự kiện bắt buộc. | Core từ chối lệnh thiếu quyền. Tra cứu hoặc thử lại giữ kết quả, lượt và hạn gốc. Khi giữ bền được, chuyển bù đúng sự kiện và không lặp tác dụng. Nếu không giữ bền được, chặn lệnh nhạy cảm mới theo NFR-SEC-02. Không lộ mã thô trong audit/chẩn đoán. |
| AC-21 | Rà trạng thái mã, lý do và tổng/phân bổ bằng bàn phím và trình đọc màn hình theo ma trận NFR. Thử luồng trực tiếp khi AI lỗi. Đo trên luồng chung và cấu hình đã duyệt của B-01. | Khách đọc và thao tác được ngoài tín hiệu màu. Luồng trực tiếp tiếp tục nếu các phụ thuộc trực tiếp còn hoạt động. Kết quả đo được đối chiếu NFR-B04-01/03 và ghi rõ phạm vi bằng chứng. |
| AC-22 | Đang xem báo giá hoặc kiểm mã. Core tạm thời không đọc được điều kiện cần thiết, sau đó phục hồi. Thử cả khi đơn đã có một bản chốt. | Kênh phân biệt lỗi tạm thời với mã không hợp lệ. Không tự chuyển sang báo giá bỏ mã, sửa bản chốt hoặc tác động lượt. Sau phục hồi khách có thể thử lại, hoặc chủ động chọn bỏ mã để Core báo giá lại. |

## Requirements

### Functional Requirements

| Mã | Yêu cầu | Nguồn và ca nghiệm thu |
| --- | --- | --- |
| FR-01 | EP-VOUCHER là bước tùy chọn trước xác nhận B-01. Khách có thể chọn, bỏ qua, bỏ hoặc thay mã. Một phiên bản đơn có tối đa một mã thực sự áp dụng, kể cả voucher đổi điểm. | BR-20, B-01 · AC-01/02/10 |
| FR-02 | Core kiểm quyền hiện hành theo B-01, gồm khách đăng nhập và đã xác minh email khi xác nhận. Core kiểm chủ quyền lợi nếu mã gắn tài khoản, thời điểm hiệu lực, trạng thái/lượt, phạm vi phần vé/combo, ngưỡng và điều kiện kết hợp theo chính sách. Từ chối mã sai, hết hiệu lực, không đủ lượt, khác chủ, thu hồi hoặc không đủ điều kiện theo FR-03/04. Chỉ hiển thị thông tin mà khách có quyền biết. Nếu Core không đủ căn cứ vì lỗi tạm thời, báo riêng và giữ trạng thái hiện hành. | BR-20/28, Q78/Q111 · AC-03/04/05/06/14/22 |
| FR-03 | Với mỗi phương án, Core áp dụng tối đa một ưu đãi tự động trên mỗi dòng, có thể khác giữa các dòng. Chỉ cho chồng mã với ưu đãi tự động trên cùng dòng khi được phép rõ. Nếu dòng xung đột giữ ưu đãi tự động, dòng đó nhận 0đ từ mã và bị loại khỏi cơ sở tính khoản giảm từ mã. Các dòng còn lại có thể nhận mã nếu đủ điều kiện và chương trình cho phép dùng mã trên phần đó. Tính tự động và phân bổ khoản tự động trước. So ngưỡng mã với tổng đơn sau tự động, trước mã. Tính mã theo phần đủ điều kiện sau tự động. Với tỷ lệ phần trăm, áp trần và giới hạn giá trị đủ điều kiện rồi làm xuống đến đồng cho khoản giảm. Khoản cố định cũng bị giới hạn bởi giá trị đủ điều kiện và trần nếu có. | Q74/Q76/Q78/Q81, B01-R2, B04-Q3 · AC-05/06/09/10/33 |
| FR-04 | Khi có mã đã chọn, ưu tiên phương án hợp lệ có giảm dương từ mã với tổng phải trả thấp nhất trong nhóm đó. So sánh phương án giữ ưu đãi tự động trên dòng xung đột và dùng mã trên các dòng khác theo FR-03 với các phương án hợp lệ khác, gồm bỏ ưu đãi tự động khi cần để dùng mã hoặc đạt ngưỡng. Báo xung đột và trình thêm phương án bỏ mã nếu có lợi hơn. Nếu không có phương án giảm dương hợp lệ từ mã, báo để khách tự bỏ hoặc đổi mã. Khi bỏ qua mã, chọn tổng phải trả thấp nhất trong phương án tự động hợp lệ. Dùng thứ tự cố định khi đồng hạng và hiển thị phân bổ của phương án chọn trước lúc xác nhận. | BR-20, Q78/Q81, B01-R2, B04-Q1/Q2/Q3 · AC-01/05/06/07/10/33 |
| FR-05 | Với mỗi khoản giảm chung, phân bổ theo tỷ lệ giá trị còn lại đầu bước của các dòng đủ điều kiện. Lấy phần nguyên xuống đến đồng rồi phân từng 1đ dư theo phần lẻ lớn nhất. Khi bằng nhau xếp vé trước combo, vé theo hàng/vị trí chuẩn của suất, combo theo mã chuẩn; dùng vị trí ghế đứng trước cho cả cặp Sweetbox như một dòng. Dòng ngoài phạm vi hoặc có giá trị còn lại 0đ nhận 0đ ở bước đó. Tổng phân bổ bằng khoản giảm, tổng thực trả bằng tổng gốc trừ mọi khoản giảm, không âm, không vượt trần hoặc cơ sở đủ điều kiện. | Q74/Q171, B01-R5 · AC-05/08/09/10 |
| FR-06 | B-01 nhận báo giá của Core với phương án, nội dung các dòng, đơn giá/số lượng khi có, từng khoản giảm và tổng thực trả. Các kênh trình đúng báo giá và lý do không áp dụng để khách xác nhận đúng phiên bản. Khi điều kiện/nội dung quan trọng đổi trước ghi nhận, kể cả cùng tổng, khách phải xem và xác nhận lại. App/BFF của Buaa gửi lệnh đã xác nhận dưới danh tính khách và giữ mã thao tác khi thử lại. | Constitution I/II, BR-17/20, B-01/B-03 · AC-03/07/11/12/13 |
| FR-07 | Core bảo toàn giá và phân bổ phiên bản đơn chờ chưa sửa trong hạn giữ. Khi khách chủ động sửa, báo giá lại toàn đơn và giữ đơn, suất, ghế, hold và hạn gốc nếu ghi nhận sửa. Kiểm điều kiện voucher khi báo giá, lúc lập/sửa, trước khi bắt đầu mua và ở mốc ghi nội bộ 0đ. Chặn mua bản cũ khi voucher mất hiệu lực hoặc combo không còn cung cấp theo B-01/B-03. | B01-Q1/Q2/R1/R3, BR-21 · AC-11/12/14/16/23/24 |
| FR-08 | Báo giá không dành lượt. Lập đơn có mã giới hạn phải dành lượt cùng đơn và hold. Sửa phải ghi bản mới, tổng/phân bổ và thay đổi lượt cùng nhau hoặc không đổi; nhận lại đúng lượt đang dành nếu tiếp tục đủ điều kiện. B-08 hoặc bỏ mã đã xác nhận trả lượt một lần. Trước bắt đầu mua, hết hạn sớm nhất của hold/voucher hoặc thu hồi hợp lệ đã có hiệu lực chấm dứt quyền dành ngay. Đề nghị sửa sai chưa làm mất quyền dành. Với voucher từ điểm sai, Core chỉ ghi thu hồi theo FR-12. Khoản giảm mã 0đ không dành hay dùng lượt. | B01-Q3/R1/R6, B-01 FR-15, B04-Q2, Q104/Q107 · AC-10/13/14/15/23/25/26 |
| FR-09 | B-05 tiếp nhận đúng bản đã xác nhận, khoản phải trả, phân bổ, quyền ghế và lượt nếu có. Khoản dương đã bắt đầu hợp lệ bàn giao lượt đến kết quả dứt khoát, khóa sửa/bỏ khi đang xử lý/chưa rõ, rồi chỉ ghi dùng khi B-06 xác nhận mua. Đơn 0đ có xác nhận riêng ở B-05 và B-06 kiểm ưu đãi, quyền ghế, hold cùng lượt còn hiệu lực tại lúc ghi. Core chặn bắt đầu mua nếu lượt đã mất hiệu lực. Từ lúc giao dịch bắt đầu hợp lệ, khi đang xử lý hoặc kết quả chưa rõ thì chưa thực thi thu hồi theo Q107. Khi Core xác minh kết quả dứt khoát, L-10 chỉ thu hồi voucher chưa dùng còn đủ điều kiện FR-12. Hết hạn ở mốc ghi 0đ vẫn chặn xác nhận và phát quyền. Core xác nhận/phát hành đúng một lần. Kênh chỉ báo mua hoặc vé khi xác minh kết quả Core. | BR-06/21/29, Q47/Q49/Q77/Q107, B01-Q3/R3/R6, B-01 FR-15 · AC-15/16/23/24/25/26 |
| FR-10 | Khi xác nhận mua, Core chốt bản phân bổ bất biến, đủ nhận diện vé/cặp Sweetbox và dòng combo, giảm theo nguồn, thực trả, lượt đã dùng, các phần hưởng mã và điều kiện gốc cần cho xử lý hủy. R-02/R-07 dùng bản gốc cho phần được hủy, giữ phần còn lại và chuyển nghĩa vụ hoàn tiền dương sang R-03 nếu đủ điều kiện. Kết quả hủy và kết quả hoàn tiền là hai mốc riêng. | BR-20…BR-22, Q74/Q75/Q171 · AC-07/08/17/18/19/27/28/29/30/31 |
| FR-11 | R-02/R-07 xét [quy tắc khôi phục và cấp bù](#quy-tắc-khôi-phục-và-cấp-bù) trên các dòng đã nhận giảm dương từ cùng lượt mã theo phân bổ gốc. Còn phần hưởng được giữ lại thì không trả lượt hoặc cấp bù. Mỗi lượt gốc có tối đa một kết quả khôi phục hoặc cấp bù, kể cả xử lý lặp qua mốc hết hạn. Không trả điểm cùng voucher khi hủy đơn. | BR-22/28, Q79–Q87/Q109, B04-Q2 · AC-17/18/19/27/28/29/30/31/32 |
| FR-12 | M-02 sở hữu giá vé và chương trình ưu đãi. M-10 sở hữu chính sách hội viên và danh mục đổi điểm. L-02 sở hữu đổi điểm và cấp voucher. B-04 dùng điều kiện đã cấp đúng của voucher đổi điểm: 100 điểm đổi 10.000đ, hiệu lực 90 ngày, chỉ chủ dùng, không tối thiểu, không giữ dư, theo phạm vi và kết hợp đã chốt. Tại L-09 quản lý rạp đề nghị sửa sai cho giao dịch thuộc rạp mình. Tại L-10 quản trị viên toàn chuỗi xác minh và duyệt. Core chỉ thực thi thu hồi voucher từ điểm sai khi có quyết định hợp lệ, voucher chưa dùng và không nằm trong giao dịch đang xử lý hoặc chưa rõ. L-10 cũng duyệt điều chỉnh điều kiện cấp bù theo Q87. B-04 kiểm quyền và tính giá theo chính sách, trạng thái và điều kiện do các nghiệp vụ đó công bố, cấp hoặc điều chỉnh hợp lệ. Quyền sửa điểm, thu hồi do cấp sai và sửa điều kiện cấp bù thuộc L-10. | BR-22/28/29, Q87/Q91/Q99/Q104–Q113, M-02/M-10/L-02/L-09/L-10 · AC-03/04/23/25/26/32 |

### Quy tắc khôi phục và cấp bù

- **Chưa sử dụng phần hưởng.** Khi R-02 hoặc R-07 đã hủy toàn bộ phần hưởng, tất cả đều chưa soát/giao và Core đã vô hiệu quyền, voucher còn hạn tại lúc xét thì khôi phục đúng lượt gốc, giữ hạn và điều kiện gốc. Thực hiện ngay sau khi Core xác nhận hủy, không đợi tiền hoàn về. Dùng lại vẫn theo điều kiện gốc. (Q80)
- **Voucher đã hết hạn.** Với điều kiện hủy và chưa sử dụng như Q80, chỉ cấp bù nếu rạp hủy suất, hoặc khách gửi yêu cầu khi voucher còn hạn nhưng rạp xử lý trễ làm mất hạn. Tự hủy được xử lý đúng hạn giữ hạn gốc và không được gia hạn/cấp bù. (Q82)
- **Sự cố đang chiếu.** R-07 có thể áp ngoại lệ cho vé đã soát nếu tất cả phần hưởng đã được xử lý hủy/hoàn và không còn phần hưởng được giữ lại. Còn hạn thì khôi phục đúng lượt gốc, hết hạn thì cấp bù. Cả hai giữ lịch sử soát. Combo đã giao đúng còn hưởng mã chặn cả hai kết quả. (Q79/Q83/Q86)
- **Điều kiện cấp bù.** Voucher bù có hạn 14 ngày kể từ lúc Core cấp thành công, giữ loại, mức, trần và điều kiện gốc còn khả dụng. Nếu điều kiện cũ không còn khả dụng, quản trị viên toàn chuỗi qua L-10 duyệt điều chỉnh đúng phần đó, ghi lý do và hiển thị rõ điều kiện mới. Mức ưu đãi và hạn 14 ngày giữ nguyên. (Q84/Q85/Q87)

### Non-functional Requirements

- **NFR-B04-01** · NFR-COR-01 và NFR-DUR-01. Đối chiếu quyền dành/lượt dùng, phiên bản, phân bổ, hold, quyền phát hành và tác dụng phụ khi cạnh tranh, mất phản hồi, thử lại hoặc Core khởi động lại. Giữ bất biến 0 vi phạm và dùng bộ tải B-01/Core khi đo luồng chung. Điều kiện đo theo [NFR hiện hành](../nfr/README.md) và Plan. AC-13…AC-16, AC-20/21, AC-25/26.
- **NFR-B04-02** · NFR-SEC-01/02 và NFR-PRIV-01. Core xét quyền hiện hành ở lệnh đã xác nhận. Luồng kiểm toán cho thao tác nhạy cảm theo B-01 và chính sách NFR-SEC-02. Không ghi mã voucher thô vào log chẩn đoán hoặc audit. Dữ liệu nhận diện trong audit giới hạn ở các trường đã được phép. AC-03/20.
- **NFR-B04-03** · NFR-ACC-01, NFR-REL-01 và NFR-PERF-01/02. Trạng thái mã, lý do và tổng/phân bổ đọc được ngoài tín hiệu màu qua phương tiện trợ năng phù hợp kênh. AI lỗi không chặn luồng trực tiếp. Đo cùng luồng B-01 theo các ngưỡng đã áp dụng ở kênh, không đặt SLA mới cho bước voucher. AC-21.

### Key Entities

- **Chính sách ưu đãi được công bố** · Phạm vi, điều kiện, loại/mức/trần, thời gian, quy tắc kết hợp và giới hạn lượt do Core dùng để đánh giá.
- **Voucher và lượt được dành/đã dùng** · Quyền hưởng mã, chủ nếu áp dụng, điều kiện lúc cấp, thời hạn và liên kết với đơn nhận quyền.
- **Phương án giá được Core kiểm** · Nội dung và phiên bản B-01 thấy trước xác nhận, gồm lựa chọn mã, ưu đãi tự động, các dòng, phân bổ và tổng.
- **Bản phân bổ đã mua** · Căn cứ tài chính cho hủy, gồm giá gốc, giảm theo từng nguồn, thực trả từng dòng, lượt gốc và điều kiện ưu đãi tại thời điểm liên quan.

## Success Criteria

### Measurable Outcomes

- **SC-01** · Toàn bộ ca lựa chọn và lỗi trả đúng đường tiếp tục. 0 bản áp quá một mã, 0 mã sai/khác chủ tạo khoản giảm, 0 phiên bản giá thay đổi thiếu xác nhận (AC-01…AC-04, AC-06, AC-10…AC-12, AC-22).
- **SC-02** · Mọi mẫu phân bổ bảo toàn tiền đến đồng, 0 dòng âm và 0 khoản vượt trần. Đảo thứ tự đầu vào giữ cùng kết quả cho các ca đồng hạng và đồng lẻ. Với xung đột trên một phần đơn, 0 khoản giảm voucher trên dòng vẫn giữ ưu đãi tự động không tương thích. Các dòng khác nhận mã theo điều kiện chương trình (AC-05…AC-10, AC-33).
- **SC-03** · Mọi mẫu cạnh tranh/lặp giữ đúng phiên bản, hạn và số lượt theo mốc, 0 đúp lượt hoặc đúp mua. 0 thu hồi Q107 trong lúc giao dịch đang xử lý hoặc chưa rõ. Mọi ca 0đ có 0 lần gọi cổng, bản ghi thu giả hoặc đối soát thu muộn (AC-13…AC-16, AC-23…AC-26).
- **SC-04** · Mọi mẫu hủy dùng tiền thực trả đã lưu. Các ca đủ điều kiện trả lượt gốc khi mã còn hạn hoặc cấp bù đúng điều kiện khi mã hết hạn. 0 cấp bù cho tự hủy hết hạn xử lý đúng hạn, 0 khôi phục/cấp bù khi còn phần hưởng, và tối đa một kết quả cho mỗi lượt gốc. Giữ lịch sử soát trong ca sự cố và giữ hạn/mức/trần khi điều chỉnh điều kiện cấp bù. 0 tự tính lại ưu đãi phần giữ, 0 hoàn giả cho phần 0đ (AC-17…AC-19, AC-27…AC-32).
- **SC-05** · Các ca quyền, mất phản hồi và phục hồi đối chiếu đúng trạng thái, 0 mã thô trong audit/chẩn đoán. Trạng thái và số tiền đọc được qua phương tiện trợ năng áp dụng. Luồng trực tiếp có đối chứng khi AI lỗi và kết quả đo theo NFR được báo riêng (AC-20/21).

## Assumptions

- B-01 sở hữu báo giá, xác nhận toàn đơn, đơn chờ/hold và quy tắc cạnh tranh. B-03 sở hữu lựa chọn và thông tin cung cấp combo. Nguồn đối chiếu được ghim theo SHA [trong bảng ranh giới](sources.md#ranh-giới-với-b-01-và-b-03).
- B-04 mô tả kết quả chính sách và thông tin bàn giao. Schema, khóa thứ tự các phương án đồng hạng, giao dịch, các thao tác tích hợp và ma trận kiểm cạnh tranh thuộc Plan.
- B-05/B-06 và R-02/R-07 giữ phạm vi riêng. B-04 nhận giá/chương trình từ M-02, chính sách/danh mục đổi điểm từ M-10, voucher đã cấp từ L-02 và kết quả có hiệu lực của L-10 sau đề nghị sửa sai theo L-09 nếu có. Xem [ranh giới nghiệp vụ liên quan](sources.md#ranh-giới-nghiệp-vụ-liên-quan).
- Chi tiết thu/hoàn khoản dương nhỏ theo OPEN-03. Điểm mở B-03 về thay nội dung combo sau lập đơn thuộc B-01/B-03.
- OPEN-02 vẫn cần bằng chứng kiểm chứng thuật toán và tích hợp. Các ca trong tài liệu là tiêu chí nghiệm thu cho triển khai tương lai.
