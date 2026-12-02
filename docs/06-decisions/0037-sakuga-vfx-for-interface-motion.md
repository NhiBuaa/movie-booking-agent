# ADR-0037 — Sakuga VFX cho hiệu ứng giao diện

## Status

Accepted — chủ sản phẩm chọn Sakuga VFX ngày 2026-11-30 trong hội thoại **Design**
(`01a2266d-ad65-7d61-a6d8-d3d025073ddd`), và mở rộng bổ sung **Input** cùng **Button – Primary** cho toàn bộ cụm xác thực ngày 2026-12-01. Sau khi xem bản thử, chủ sản phẩm duyệt cách sử dụng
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
| **S31 — Đăng nhập (`/auth/login`), Đăng ký (`/auth/register`) và chuyển tab** | Layout chung `AuthMotionScope` giữ lớp vẽ dùng chung để giữ lớp VFX xuyên suốt khi chuyển tab hoặc sang màn tiếp nhận. Thanh chuyển tab **Đăng nhập / Đăng ký tài khoản** dùng **Tabs** trong layout dùng chung giữa `/auth/login` và `/auth/register`; điều hướng diễn ra ngay. Toàn bộ trường nhập liệu (`#login-identifier`, `#login-password`, `#reg-full-name`, `#reg-phone`, `#reg-email`, `#reg-password`, `#reg-confirm-password`) dùng **Input** (`sakuga-input.ts`: 3 vệt wedge góc trên phải + nảy nhẹ khi focus, bật khói bụi & mảnh tinh thể ở vị trí con trỏ khi gõ và che con trỏ mật khẩu bằng ký tự chấm `•`, giải phóng `will-change` ngay khi dừng). Nút CTA gửi biểu mẫu chính (**Đăng Nhập Vào Cinoragent** / **TẠO TÀI KHOẢN CINEMEMBER NGAY**) dùng **Button – Primary** (`sakuga-primary-button.ts`: ép phẳng khi nhấn, đảo khung tương phản Ferrari White trong 190ms lúc thả chuột/chạm kèm star burst cắt sau nút, 11 mảnh văng, 4 đám mây góc, chữ manga **ドン!**, bật lại kèm 3 vòng khói tan ở mốc 200ms) và gửi form ngay không trễ; `không` gọi `.done()` để bảo toàn tính trung tính chống dò tài khoản trước khi điều hướng hoặc sang màn tiếp nhận. Các nút **Tiếp tục với Google**, **Tiếp tục với Apple**, các nút hiện/ẩn mật khẩu (1 nút ở đăng nhập; 2 nút ở đăng ký) và **Gửi lại email xác minh** (khi ở trạng thái khả dụng) giữ **Button – Secondary**. Hộp kiểm **Ghi nhớ đăng nhập trên thiết bị này** (chữ chấm `ZUZA_WORD`, `will-change: transform` bật động) và hộp kiểm **Đồng ý Điều khoản dịch vụ & Chính sách bảo mật** giữ **Checkbox** khi nhấp/chạm. Chỉ báo hướng dẫn mật khẩu NFC, màn tiếp nhận trung tính và các liên kết rời trang giữ không gắn Sakuga. |
| **S31 — Khôi phục mật khẩu (`/auth/forgot-password`, 008 / A-05)** | Vỏ wizard `ForgotPasswordWizardView` giữ `sakugaStyles.scope`, `<SakugaWedges />` và `<SakugaFxCanvas />` xuyên suốt 3 bước + màn hoàn tất (`START -> EMAIL -> OTP -> NEW_PASSWORD -> DONE`). Toàn bộ trường nhập liệu ở cả 3 bước (`#recovery-email-input` Bước 1, 6 ô nhập OTP Bước 2 căn tâm con trỏ từng ô, `#recovery-new-password` và `#recovery-confirm-password` Bước 3) dùng **Input** (`sakuga-input.ts`). Ba nút CTA gửi form chính (*Gửi mã xác thực OTP*, *Xác thực OTP*, *Lưu mật khẩu mới*) dùng **Button – Primary** (`sakuga-primary-button.ts`), kích hoạt tức thời theo nhấp/chạm mà không chặn hay trễ chuyển bước và **không** gọi `.done()` để giữ chuẩn chống dò tài khoản (`FR-003`). Trên Bước 2, hai nút thao tác phụ trong trang là **Thay đổi địa chỉ email** và **Gửi lại mã OTP** (khi khả dụng ngoài cooldown và không `disabled`/đang gửi) giữ **Button – Secondary**; trên Bước 3, hai nút hiện/ẩn mật khẩu giữ **Button – Secondary**. Bộ đếm chờ gửi lại, hotline CSKH `1900-CINORA`, màn hoàn tất `DONE` và các liên kết rời trang (*Quay lại Đăng nhập*, *Khám phá phim với tư cách Khách*, *Đăng nhập với mật khẩu mới*) không gắn Sakuga. |

Trên màn tiếp nhận đăng ký, **Nhập mã OTP xác minh email** dùng **Button – Primary**.
**Quay về đăng nhập**, **Khôi phục mật khẩu** và **Gửi lại email xác minh** khi khả dụng dùng
**Button – Secondary**. Trên màn xác minh, **Xác nhận mã OTP** dùng **Button – Primary** khi
nhấn nút và các ô email/OTP có thể chỉnh sửa dùng **Input**. Màn kết quả dùng Primary cho
đăng nhập hoặc tiếp tục về hồ sơ/đặt vé, và Secondary cho khám phá lịch chiếu.
Layout Web giữ lớp vẽ riêng của luồng xác thực qua điều hướng tức thì.
Xem [chuẩn chuyển động A-02](../04-standards/motion-design.md).

Phản hồi Sakuga ở đợt tích hợp này là lớp trang trí SVG/canvas không chặn thao tác dành cho nhấp,
chạm và nhập liệu (`Input` / `Button – Primary` / `Button – Secondary` / `Tabs` / `Checkbox`), luôn xóa
`will-change` và `transform` khi ổn định; mọi điều khiển trạng thái biểu mẫu, điều hướng, thao tác bàn
phím cho nút/tab/checkbox và chế độ `prefers-reduced-motion: reduce` luôn giữ ngưỡng `Level 1 — Minimal`
(tức thời hoặc `100ms – 200ms`) và bảo toàn chỉ báo focus.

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
- Phạm vi tích hợp đã triển khai gồm S01, header Customer Web và đầy đủ cụm xác thực S31 (`/auth/login`, `/auth/register`, `/auth/forgot-password`): `Tabs` cho chuyển tab đăng nhập/đăng ký, `Checkbox` cho các hộp kiểm, `Button – Secondary` cho nút phụ/ẩn-hiện mật khẩu/gửi lại khả dụng, `Button – Primary` (`sakuga-primary-button.ts`) cho các nút CTA gửi form chính và `Input` (`sakuga-input.ts`) cho toàn bộ ô nhập liệu & 6 ô OTP. Các bề mặt khác tiếp tục dùng chuyển động đã duyệt cho đến khi có mẫu phù hợp.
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
