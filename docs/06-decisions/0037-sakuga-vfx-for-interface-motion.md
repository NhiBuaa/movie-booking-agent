# ADR-0037 — Sakuga VFX cho hiệu ứng giao diện

## Status

Accepted — chủ sản phẩm chọn Sakuga VFX ngày 2026-11-30 trong hội thoại **Design**
(`01a2266d-ad65-7d61-a6d8-d3d025073ddd`). Sau khi xem bản thử, chủ sản phẩm duyệt cách sử dụng
trên S01 và header được ghi trong phần Quyết định.

## Context

Hướng thiết kế đã duyệt là **Ferrari Dark Cinema — Cinematic Kinetic Editorial**.
[`DESIGN.md`](../../DESIGN.md) quy định nhận diện, còn [chuẩn chuyển động](../04-standards/motion-design.md)
quy định vai trò, cường độ và các mẫu chuyển động theo bề mặt. Customer Web đã có các hiệu ứng CSS và
Web Animations API (WAAPI) theo quyết định trước đây. Các hành vi dưới đây được duyệt trong hội thoại
**Design** và đã có trên `main` qua [PR #16](https://github.com/NhiBuaa/movie-booking-agent/pull/16)
(commit `07e1b2f9adfa222ddd2dbc7340ac891f6b479313`),
[PR #18](https://github.com/NhiBuaa/movie-booking-agent/pull/18)
(commit `a660147e92f31b9203ff286312feb0089bd02ffd`), và
[PR #20](https://github.com/NhiBuaa/movie-booking-agent/pull/20)
(commit `f9dea9847a236be400209a45d7ecaca8f0000efa`).

| Bề mặt Customer Web | Quyết định chuyển động trước đây |
| :--- | :--- |
| **S01 — Trang chủ** | Nền hiện trước, tiêu đề hé lộ lần lượt theo từng dòng (Pattern 06), rồi mô tả và các cụm ở màn hình đầu hiện nối tiếp. Nút chính dùng được ngay. Khi cuộn, các cụm hiện dần và dịch lên nhẹ ở lần đầu vào khung nhìn (Pattern 01). Các thẻ có thể xuất hiện so le ngắn. Giữ cuộn tự nhiên và mỗi cụm chỉ phát một lần. |
| **S06 — Chi tiết phim** | Dùng hiệu ứng hé lộ cho tên phim. Lịch chiếu và nút đặt vé sẵn sàng ngay. |
| **S18 — Chi tiết rạp** | Dùng hiệu ứng hé lộ khi cuộn cho phần giới thiệu và các cụm ảnh rạp. Lịch chiếu và điều hướng đặt vé sẵn sàng ngay. |
| **Header dùng chung** | Header luôn ở mép trên trên các trang có thanh này. Nền chuyển êm giữa trạng thái đầu trang và khi cuộn. Vị trí và kích thước các điều khiển ổn định. |

Ở chế độ giảm chuyển động, các nội dung trên xuất hiện ngay và nền header đổi tức thì.
Đây là mốc đối chiếu cho những thay đổi sau này.

## Decision

- Từ ngày quyết định, dùng **Sakuga VFX của Justin Finkelman** làm nguồn hiệu ứng giao diện khi thêm hoặc
  thay hiệu ứng. Chọn mẫu phù hợp từ [gallery](https://sakuga-vfx.vercel.app/gallery/) và đối chiếu
  [mã nguồn chính thức](https://github.com/finktheartist/sakuga-vfx).
- Khi áp dụng một mẫu, **chỉ điều chỉnh màu** để khớp các token Ferrari Dark Cinema trong
  [`DESIGN.md`](../../DESIGN.md#21-bảng-màu-nhận-diện). Giữ choreography gốc của hiệu ứng, gồm hình
  dạng, trình tự, nhịp, hướng chuyển động và thời lượng. Bố cục, nội dung và hành vi điều khiển vẫn
  theo thiết kế của ứng dụng.
- Quyết định này áp dụng cho định hướng hiệu ứng giao diện của nền tảng. Gallery và mã nguồn là
  triển khai Web. Cách áp dụng trên Mobile native, danh sách màn hình và mẫu cụ thể sẽ được xác định
  khi triển khai từng bề mặt.
- Khi chưa có mẫu tương ứng đáp ứng mục đích, yêu cầu giảm chuyển động, khả năng tiếp cận, hiệu năng
  và an toàn giao dịch trong [chuẩn motion](../04-standards/motion-design.md), tiếp tục dùng hành vi
  đã duyệt trên bề mặt đó. Việc thay một hiệu ứng hiện hữu thực hiện theo từng phạm vi triển khai.

### Cách sử dụng đã duyệt trên Customer Web

| Bề mặt | Phản hồi đã duyệt |
| :--- | :--- |
| **Header dùng chung** | Logo, các mục điều hướng, thông báo và tài khoản dùng **Button – Secondary** khi nhấp hoặc chạm. Header giữ lớp hiệu ứng qua điều hướng phía máy khách để phản hồi vẫn nhìn thấy khi nội dung trang đổi. Điều hướng diễn ra ngay. |
| **S01 — Danh sách phim** | **Đang chiếu / Sắp chiếu** dùng **Tabs**. **Trước / Tiếp** dùng **Button – Secondary** khi nút khả dụng. Danh sách cập nhật ngay trong lúc hiệu ứng chạy. |
| **S01 — Tìm kiếm và đặt vé nhanh** | Nút xóa truy vấn và các nút mở bộ chọn dùng **Button – Secondary**. Trường nhập giữ phản hồi focus. **Tìm phim**, **Đặt ngay**, **Đặt vé ngay** và các liên kết mở trang khác trong nội dung Home dùng hành vi điều hướng trực tiếp vì hiệu ứng tại nút sẽ bị cắt khi rời trang. |
| **S01 — Lưu voucher** | Dùng **Button – Secondary** khi người dùng nhấn **Lưu voucher**. Trạng thái lưu do luồng xử lý hiện có quyết định. Dấu xác nhận bằng hiệu ứng chỉ được dùng sau khi hệ thống xác nhận lưu thành công. |
| **S01 — Hero và cuộn trang** | Giữ chuyển động mở màn và hé lộ khi cuộn đã duyệt. **Xem trailer** áp dụng mẫu nút khi có trình phát thật. |
| **S31 — Đăng nhập (`/auth/login`), Đăng ký (`/auth/register`) và chuyển tab** | Thanh chuyển tab **Đăng nhập / Đăng ký tài khoản** dùng **Tabs** trong layout dùng chung giữa `/auth/login` và `/auth/register` để hiệu ứng không bị cắt khi chuyển route; điều hướng diễn ra ngay. Trên cả hai màn hình, nút **Tiếp tục với Google**, **Tiếp tục với Apple** và các nút hiện/ẩn mật khẩu (1 nút ở đăng nhập; cả 2 nút **Mật khẩu khởi tạo** và **Xác nhận mật khẩu** ở đăng ký) dùng **Button – Secondary**. Hộp kiểm **Ghi nhớ đăng nhập trên thiết bị này** (giữ có chủ đích hiệu ứng chữ chấm `ZUZA_WORD` trên `main`; `will-change: transform` chỉ bật động khi đang chạy hiệu ứng) và hộp kiểm **Đồng ý Điều khoản dịch vụ & Chính sách bảo mật** dùng **Checkbox** khi nhấp hoặc chạm (bỏ qua VFX với bàn phím `Space` và `prefers-reduced-motion: reduce`, đồng thời tách liên kết điều khoản ra ngoài `<label>` để giữ truy cập). Nút **Gửi lại email xác minh** trên màn tiếp nhận đăng ký dùng **Button – Secondary** khi ở trạng thái khả dụng (`không` gọi `done()`), còn khi dịch vụ email (A-02) chưa sẵn sàng thì vô hiệu hóa trung thực không gắn Sakuga. Tất cả ô nhập liệu, chỉ báo hướng dẫn mật khẩu, CTA gửi biểu mẫu (**Đăng Nhập Vào Cinoragent** / **TẠO TÀI KHOẢN CINEMEMBER NGAY**), màn tiếp nhận trung tính và các liên kết rời trang không gắn hiệu ứng Sakuga. |
| **S31 — Khôi phục mật khẩu (`/auth/forgot-password`, 008 / A-05)** | Hai nút hiện/ẩn mật khẩu cho ô *Mật khẩu mới* và *Xác nhận mật khẩu mới* ở Bước 3 dùng **Button – Secondary** đồng bộ với `/auth/login` và `/auth/register`. Ô nhập email, 6 ô nhập OTP, nút CTA chính (*Gửi mã*, *Xác thực*, *Lưu mật khẩu mới*), nút gửi lại và các liên kết rời trang không gắn Sakuga. |

Phản hồi Sakuga ở đợt tích hợp này là lớp trang trí SVG/canvas không chặn thao tác dành cho nhấp và
chạm (nhịp biến thể đến ~700ms), còn trạng thái biểu mẫu, điều hướng, thao tác bàn phím và chế độ
giảm chuyển động luôn giữ ngưỡng `Level 1 — Minimal` (tức thời hoặc `100ms – 200ms`) và giữ chỉ báo
focus.

## Alternatives Considered

- **Tiếp tục tự thiết kế mọi hiệu ứng.** Phù hợp với tiết tấu riêng của các chuyển cảnh điện ảnh hiện có.
  Chủ sản phẩm chọn dùng Sakuga VFX làm nguồn thống nhất cho các hiệu ứng áp dụng mới.
- **Dùng Sakuga VFX và ánh xạ màu theo nhận diện.** Phương án được chọn. Giữ chuyển động của mẫu gốc
  và dùng hệ màu của nền tảng.

## Consequences

- Khi có mẫu phù hợp, nhóm triển khai dùng một nguồn tham chiếu chung cho cấu trúc hiệu ứng và một
  bộ token chung cho màu sắc.
- Sakuga VFX cung cấp các mẫu phản hồi cho điều khiển Web. Khả năng áp dụng vào các chuyển cảnh như
  hé lộ tiêu đề, hé lộ khi cuộn và đổi nền header cần được đối chiếu theo từng mẫu.
- Phạm vi tích hợp đã triển khai gồm S01, header Customer Web, bề mặt đăng nhập và đăng ký S31 cùng thanh chuyển tab
  `/auth/login` ↔ `/auth/register`, và hai nút hiện/ẩn mật khẩu Bước 3 của `/auth/forgot-password` (`008`). Các bề mặt khác tiếp tục dùng chuyển động đã duyệt cho đến khi có mẫu phù hợp.
- Customer Web tích hợp các mẫu đã chọn từ mã nguồn cùng thông báo MIT. Thêm gói hoặc áp dụng mẫu
  cho bề mặt khác tiếp tục theo chuẩn chuyển động và phạm vi đã duyệt.

## References

- [Sakuga VFX — Gallery](https://sakuga-vfx.vercel.app/gallery/).
- [Sakuga VFX — Mã nguồn](https://github.com/finktheartist/sakuga-vfx) và
  [thông báo giấy phép MIT đi cùng Customer Web](../../apps/customer-web/public/third-party-licenses/sakuga-vfx.txt).
- [Chuẩn chuyển động của dự án](../04-standards/motion-design.md).
- [PR #16 — Chuyển động Customer Web và layout dùng chung](https://github.com/NhiBuaa/movie-booking-agent/pull/16).
- [PR #18 — Áp dụng Sakuga cho trang chủ và header](https://github.com/NhiBuaa/movie-booking-agent/pull/18).
- [PR #20 — Áp dụng Sakuga cho đăng nhập S31 và thanh chuyển tab Auth](https://github.com/NhiBuaa/movie-booking-agent/pull/20).
