# Nguồn đối chiếu đặc tả — Customer Email Verification (A-02)

| Hạng mục | Giá trị |
|---|---|
| Feature directory | `docs/05-specs/009-email-verification` |
| Branch / Worktree | `feat/email-verification` (`movie-booking-agent-worktrees/feat-email-verification`) |
| Base `main` commit | `c6daf51` |
| Cập nhật | `2026-11-30` |

## 1. Tài liệu sản phẩm, kiến trúc và chuẩn áp dụng

- **Tầm nhìn & bối cảnh hiện tại:** `PROJECT-OVERVIEW.md`, `CONTEXT.md`, `GLOSSARY.md`.
- **Mô hình Use Case & quy tắc nghiệp vụ:** `docs/03-product/use-cases.md` (`A-01`, `A-02`, `A-03`, `A-04`, `A-05`, `B-01`, `B-02`, `B-05`, `BR-01`, `BR-02`, `BR-33`, `BR-36`, `BR-38`, `Q19`, `Q147`–`Q154`, `Q162`–`Q163`, `OPEN-09`), `docs/03-product/use-case-descriptions.md` (`A-01`, `A-02`, `A-03`, `UC-R-04` / chuyển phát thông báo).
- **Kiến trúc dịch vụ & mô hình dữ liệu:** `docs/05-specs/004-service-decomposition/spec.md`, `docs/05-specs/004-service-decomposition/decisions.md` (`TECH-PROP-03`, `TECH-PROP-09`), `docs/05-specs/005-data-design/spec.md`, `docs/05-specs/005-data-design/databases/identity.md`, `docs/05-specs/005-data-design/databases/notification.md`.
- **Quyết định kiến trúc liên quan:** `docs/06-decisions/0002-customer-organizer-app-boundaries.md`, `docs/06-decisions/0007-transactional-outbox-debezium-kafka.md`, `docs/06-decisions/0008-better-auth-with-direct-login.md`, `docs/06-decisions/0018-resend-for-transactional-email.md`, `docs/99-notes/transactional-email-research.md`.
- **Đặc tả tính năng lân cận đã đối chiếu:** `docs/05-specs/006-customer-login/spec.md`, `docs/05-specs/007-customer-registration/spec.md`, `docs/05-specs/008-password-recovery/spec.md`.
- **Yêu cầu phi chức năng (NFR):** `docs/05-specs/nfr/README.md`, `docs/05-specs/nfr/security.md` (`NFR-SEC-01`, `NFR-SEC-02` Phương án A), `docs/05-specs/nfr/privacy-and-audit.md` (`NFR-PRIV-01`, `AUD-01`, `AUD-03`), `docs/05-specs/nfr/accessibility.md` (`NFR-ACC-01` Bộ tham chiếu A), `docs/05-specs/nfr/operations.md` (`OBS-06`).
- **Chuẩn giao diện & phạm vi ứng dụng:** `DESIGN.md`, `apps/customer-web/PRODUCT.md`, `apps/customer-mobile/PRODUCT.md`, `docs/04-standards/ui-quality.md`, `docs/04-standards/motion-design.md`.

## 2. Quyết định phạm vi & nghiệp vụ đã chốt với người dùng (`2026-11-30`)

1. **Phạm vi nền tảng (`1A`)**: Một đặc tả chung cho cả **Customer Web** và **Customer Mobile (iOS/Android)**; triển khai và kiểm chứng trước trên **Customer Web** cùng các dịch vụ backend/event pipeline liên quan (`Identity Service`, `Notification Service`, `Transactional Outbox CDC -> Kafka`), phân kỳ phần native **Customer Mobile** sau khi có scaffold Mobile.
2. **Cơ chế xác minh (`2A`)**: **Mã OTP 6 chữ số dùng một lần** gửi qua Email (`ACT-MAIL`), hiệu lực **15 phút** từ lúc phát hành, tối đa **5 lần nhập sai** cho mỗi OTP (lần sai thứ 5 tự vô hiệu OTP đó) kèm hạn mức cấp định danh xuyên lượt phát hành/kênh/IP; không đặt bí mật xác minh trong URL; dùng một mốc `SUPERSEDED` chung cho mọi lần phát hành OTP `A-02` mới hợp lệ.
3. **Hành vi phiên sau xác minh (`3.1A`)**:
   - Đã hoàn tất xác minh trong ngữ cảnh **chưa đăng nhập** -> giữ nguyên trạng thái chưa đăng nhập, hiển thị xác nhận thành công và hướng tới đăng nhập (`A-03`).
   - Đã hoàn tất xác minh trong ngữ cảnh **đã đăng nhập đúng tài khoản** -> giữ nguyên phiên đang mở và cập nhật trạng thái phiên có thẩm quyền (`emailVerified = true`) để tiếp tục đặt vé (`B-01`/`B-02`/`B-05`) mà không phải đăng nhập lại.
4. **Điều kiện trạng thái tài khoản (`3.2A`)**: Chỉ tài khoản ở trạng thái `ACTIVE` với `emailVerified = false` mới đủ điều kiện phát hành và hoàn tất xác minh OTP `A-02`; từ chối `LOCKED`, `DELETED` và `PENDING_CLOSURE` (`BR-38`). Bắt buộc giữ hành vi công khai chống dò tồn tại/trạng thái tài khoản (`anti-enumeration`) ở các điểm chạm công khai chưa đăng nhập.
5. **Chuyển phát email & hạ tầng sự kiện (`4.1` & `4.2B`)**: Tích hợp trực tiếp **Resend** (`ADR-0018`) trong cả môi trường phát triển và sản phẩm (không dùng hộp thư giả lập Mailpit/MailHog trong Compose; giữ test tự động/CI cô lập không phát thư thật ra internet theo `OBS-06`) và triển khai đầy đủ chuỗi **Transactional Outbox → Debezium PostgreSQL CDC → Apache Kafka KRaft → Notification Service** theo mô hình Claim Check (`ADR-0007`, `TECH-PROP-03`).
6. **Chuẩn giao diện (`5A`)**: Tuân thủ `DESIGN.md` và `docs/04-standards/motion-design.md`, hoàn thiện nút gửi lại trong màn hình sau đăng ký, trang Xác minh email, biểu ngữ/nút xác minh tại Hồ sơ cá nhân và hướng dẫn mở khóa khi bị chặn giữ ghế/thanh toán.

## 3. Điểm tách biệt & tương tác với tính năng lân cận

- **`A-01` (Đăng ký tài khoản):** Luồng đăng ký tài khoản mới thành công (`007`) kích hoạt phát hành OTP xác minh email ban đầu và gửi qua Outbox Claim Check mà vẫn giữ nguyên thông báo trung tính và không tự đăng nhập.
- **`A-03` (Đăng nhập):** Cho phép khách hàng có `emailVerified = false` đăng nhập để quản lý hồ sơ/khám phá phim (`BR-02`), trong khi phiên đã xác minh hoặc vừa hoàn tất `A-02` mở khóa hành vi giữ ghế (`B-01`) / tạo đơn (`B-02`) / thanh toán (`B-05`).
- **`A-04` (Đổi email) & `A-05` (Khôi phục mật khẩu):** Mọi lần đổi email đã xác nhận giữa chừng làm OTP `A-02` đang chờ mất hiệu lực vĩnh viễn; mã OTP của `A-02` (`EMAIL_VERIFICATION`) tách biệt mục đích hoàn toàn với `PASSWORD_RESET` (`A-05`) và không dùng chéo lẫn nhau.
