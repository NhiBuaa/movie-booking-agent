# Checklist chất lượng yêu cầu D-01 — Khám phá phim, rạp và suất chiếu

**Mục đích** — Rà soát mức đầy đủ, rõ ràng, nhất quán và khả năng nghiệm thu của yêu cầu D-01 trước Speckit Plan.
**Ngày tạo** — 2026-12-01
**Đặc tả** — [D-01 v0.3.4](../spec.md)
**Nguồn đối chiếu** — [Mô hình sản phẩm và OPEN-11](../../../03-product/use-cases.md#6-các-quyết-định-còn-mở), [NFR](../../nfr/README.md), [quyết định cập nhật ngày 2026-12-01](../spec.md#session-2026-12-01).
**Chủ trì review** — Reviewer yêu cầu tại cổng trước Plan. Được đánh dấu `[x]` khi reviewer xác nhận tiêu chí về chất lượng yêu cầu đã đạt. Mức rà soát tiêu chuẩn theo phạm vi D-01.

## Tính đầy đủ của phạm vi

- [ ] CHK001 Phạm vi khám phá công khai có nêu đủ quyền duyệt, tìm, xem chi tiết và chọn suất của khách chưa đăng nhập, tài khoản chưa xác minh email và tài khoản đủ điều kiện không? [Completeness, Spec §US1.1–3, FR-001, FR-004]
- [ ] CHK002 Ranh giới giữa chọn suất và bắt đầu B-01 có quy định đủ ngữ cảnh phim/rạp/suất, điều kiện BR-02 và giới hạn đối với phát sinh giao dịch không? [Clarity, Spec §US1.3, FR-004, SC-001]
- [ ] CHK003 Yêu cầu chi tiết phim, rạp, giá và lịch có phân định nguồn có thẩm quyền cho dữ liệu công bố và trạng thái nhận đặt không? [Completeness, Spec §US1.1–2, FR-002–003, Assumptions]
- [ ] CHK004 Điểm đánh giá, số lượt đủ điều kiện, bài che cốt truyện, trạng thái chưa có đánh giá và lỗi nguồn đánh giá có tiêu chí riêng không? [Coverage, Spec §US3, FR-009, SC-003]

## Tính rõ ràng và nhất quán của tìm kiếm

- [ ] CHK005 Các nhóm truy vấn tên/alias, tiếng Việt không dấu, lỗi gõ và mô tả nội dung có phạm vi rõ, trong đó ưu tiên khớp chính xác và giới hạn tác động của cá nhân hóa được diễn đạt nhất quán không? [Consistency, Spec §US2.1–3, US4.2, FR-005, FR-010]
- [ ] CHK006 Đặc tả có phân biệt lọc theo thể loại với các điều kiện phải khớp cùng một suất, và có ghi rõ yêu cầu chọn ngày trước khi lọc giờ ở cả nhánh bình thường và dự phòng không? [Clarity, Spec §US2.2, FR-006, FR-008, SC-002]
- [ ] CHK007 Phân trang sau lọc có tiêu chí đánh giá đủ tập, không lặp và không bỏ sót, dựa trên tập kỳ vọng cố định riêng cho từng nhánh không? [Measurability, Spec §US2.8, FR-006, SC-002]
- [ ] CHK008 Điều kiện tìm theo nội dung có yêu cầu cả dịch vụ xử lý và đường truy xuất ngữ nghĩa khả dụng, đồng thời loại lời gọi embedding cho truy vấn ở nhánh dự phòng FR-008 không? [Consistency, Spec §US2.5–6, FR-008, FR-013, SC-007]
- [ ] CHK009 Chất lượng tìm tiếng Việt có yêu cầu đạt ngưỡng được duyệt cho từng nhóm truy vấn trong phạm vi, với bộ dữ liệu có nhãn, kỳ vọng, cách đo và ngưỡng được duyệt trước khi đánh giá không? [Measurability, Spec §US2.3, SC-002, Assumptions]

## Bao phủ kịch bản lỗi và phục hồi

- [ ] CHK010 Đặc tả có tách tình huống chỉ mục gián đoạn, dịch vụ ngữ nghĩa lỗi và chỉ mục còn hoạt động nhưng dữ liệu đã cũ không? [Exception Flow, Spec §US2.4–7, Edge Cases, FR-002, FR-007–008]
- [ ] CHK011 Quy tắc trạng thái công bố và nhận đặt có áp dụng cho phim đã gỡ và suất dừng nhận đặt dù chỉ mục vẫn chứa các bản ghi đó không? [Edge Case, Spec §US2.7, FR-002–005, SC-002]
- [ ] CHK012 Đặc tả có phân biệt được đang chờ, thực sự rỗng, dữ liệu một phần và dữ liệu chưa thể xác nhận qua cả sáu ca lỗi nguồn không? [Coverage, Spec §Edge Cases, FR-007–008, SC-005]
- [ ] CHK013 Trạng thái áp dụng khi giá thay đổi, suất dừng hoặc không thể xác nhận khả năng nhận đặt có rõ ở thời điểm chọn và chuyển tiếp không? [Clarity, Spec §US1.4, FR-003–004, SC-005]
- [ ] CHK014 Phạm vi còn phục vụ được khi lỗi đồng thời chỉ mục và nguồn lịch có rõ, gồm cả việc báo bộ lọc theo suất chưa thể xác nhận không? [Recovery, Spec §Edge Cases, FR-007–008, SC-005]
- [ ] CHK015 Yêu cầu chỉ áp dụng kết quả cho truy vấn, bộ lọc và danh tính hiện hành có nhất quán với ca phản hồi muộn không? [Consistency, Spec §Edge Cases, US4.6, FR-011–012, SC-004]

## Vòng đời cá nhân hóa và ranh giới dữ liệu

- [ ] CHK016 Đặc tả có phân biệt mặc định tắt ở lần sử dụng đầu với cài đặt của tài khoản đã tồn tại, và quy định rõ đăng nhập không tự kích hoạt cá nhân hóa không? [Clarity, Spec §Clarifications, US4.1–3, FR-010–012]
- [ ] CHK017 Tín hiệu được phép học và giới hạn giữa hồ sơ phiên khách, tài khoản và dữ liệu hội thoại có nhất quán với BR-40–43 không? [Consistency, Spec §FR-010–012, US4.3, Clarifications]
- [ ] CHK018 Vòng đời phiên khách có quy định mốc đến trước giữa 30 phút không hoạt động và 24 giờ từ lần bật đầu tiên, không dời mốc khi bật lại trong cùng phiên, và hết hạn về Tắt không? [Completeness, Spec §US4.8–9, FR-012, SC-004]
- [ ] CHK019 Điều kiện mở phiên khách mới rỗng, phạm vi trình duyệt hoặc ứng dụng và quyền tiếp tục khám phá công khai sau hết hạn có được ghi nhất quán không? [Consistency, Spec §Clarifications 2026-12-01, US4.8, Edge Cases, FR-012]
- [ ] CHK020 Tiêu chí hồ sơ tài khoản có phản ánh quyết định không tự hết hạn vì ít hoạt động, dùng lại trên cùng tài khoản và giữ riêng giới hạn 7 ngày của tín hiệu gốc không? [Consistency, Spec §Clarifications 2026-12-01, US4.7, FR-012, SC-004]
- [ ] CHK021 Yêu cầu tắt, bật lại, đặt lại và xóa dữ liệu theo A-07 có phân biệt quyền sử dụng hồ sơ, phạm vi xóa, tín hiệu mới sau đặt lại và dữ liệu đơn/vé thuộc chính sách riêng không? [Clarity, Spec §US4.4–5, FR-011–012, SC-004]
- [ ] CHK022 Tiêu chí nghiệm thu có yêu cầu bằng chứng xóa tín hiệu và hồ sơ theo từng vòng đời, gồm phần đủ điều kiện xóa theo A-07 khi chờ đóng, và điều kiện dữ liệu cũ không tái tạo hồ sơ sau đặt lại hoặc xóa, kể cả khi phục hồi cùng lúc dữ liệu và mốc xóa cũ không? [Measurability, Spec §FR-012, SC-004]
- [ ] CHK023 Các chuyển đổi đăng nhập, đăng xuất, đổi tài khoản, tắt, đặt lại và hết hạn có chung quy tắc ngăn kết quả cá nhân hóa cũ xuất hiện từ phản hồi muộn không? [Coverage, Spec §US4.6, FR-011–012, SC-004]

## Yêu cầu phi chức năng và tiêu chí nghiệm thu

- [ ] CHK024 Đặc tả có xác định rõ nội dung được phép gửi ra ngoài, dữ liệu phải loại trước khi gửi và nhánh dự phòng khi không tách được phần mô tả phù hợp không? [Clarity, Spec §US2.5, FR-013, SC-007]
- [ ] CHK025 Tiêu chí quyền riêng tư có bao phủ ca ngữ nghĩa thành công khi cá nhân hóa tắt, truy vấn hỗn hợp, bỏ qua gửi và lỗi dịch vụ, với bằng chứng ở điểm ghi/gửi và nơi nhận không? [Coverage, Spec §US2.5–6, FR-013, SC-007]
- [ ] CHK026 Thời hạn log/trace tối đa 7 ngày từ lúc tạo, quyền xem/truy vấn/xuất của chủ dự án, lọc trước ghi/gửi và bằng chứng xóa đến hạn có đứng riêng với vòng đời tín hiệu cá nhân hóa không? [Measurability, Spec §FR-012–013, SC-004, SC-007]
- [ ] CHK027 Phạm vi trợ năng có dẫn đúng NFR-ACC-01 và yêu cầu kiểm tự động kết hợp thủ công cho toàn hành trình theo từng nền tảng, kể cả các trạng thái cần phản hồi không? [Coverage, Spec §FR-014, SC-006]
- [ ] CHK028 Tiêu chí hiệu năng Web và Mobile có dẫn đầy đủ NFR-PERF-01/02 về ngưỡng, cấu hình, nhóm hành trình và phép đo thao tác Mobile trong phạm vi D-01, nearest rank, lượt lỗi/thiếu dữ liệu và giới hạn bằng chứng Safari/Android giả lập không? [Measurability, Spec §SC-006]
- [ ] CHK029 Quy tắc nghiệm thu theo đợt có cho phép Web được đánh giá độc lập, quy định kiểm Mobile trên iOS và Android, và giới hạn điều kiện dùng lại bằng chứng backend không? [Consistency, Spec §FR-014, Measurable Outcomes, Assumptions]

## Phụ thuộc, giả định và truy vết

- [ ] CHK030 Các phụ thuộc Catalog, Cinema Core, Community, Identity và xử lý ngữ nghĩa có được truy vết theo phần trách nhiệm áp dụng cho D-01, kể cả khi một phần nguồn lỗi hoặc Identity chưa xác minh được chủ thể không? [Dependency, Spec §FR-002–004, FR-007–009, FR-011, FR-013, Assumptions]
- [ ] CHK031 Quyết định ngày 2026-12-01 có được dẫn là chính sách hiện hành cho thời hạn hồ sơ và phiên khách, với quyết định ngày 2026-11-30 đọc được trong vai trò lịch sử không? [Traceability, Spec §Clarifications 2026-11-30 và 2026-12-01, FR-012, SC-004]
- [ ] CHK032 OPEN-11 có truy vết rõ các phần thiết kế hoặc kiểm chứng còn mở và có dẫn về nguồn quyết định cho các chính sách đã chốt không? [Traceability, Spec §Clarifications, Assumptions, Nguồn đối chiếu]
- [ ] CHK033 Ranh giới giữa mức sẵn sàng cho Checklist và điều kiện nghiệm thu tìm kiếm có rõ, gồm việc đưa công tác chuẩn bị và duyệt phép đánh giá vào Plan và Tasks ở giai đoạn tương ứng không? [Assumption, Spec §SC-002, Assumptions]

## Ghi chú

- Checklist tùy chỉnh phục vụ kiểm tra tài liệu yêu cầu. Bằng chứng thực thi và nghiệm thu ứng dụng có vòng đánh giá riêng.
- Mục còn chờ đánh giá hoặc cần sửa giữ `[ ]`. `$speckit-implement` đọc trạng thái checklist theo quy trình. Quyền đánh dấu thuộc reviewer.
- Checklist chất lượng tích hợp `checklists/requirements.md` có vòng đời riêng của `$speckit-specify` và `$speckit-clarify`.
