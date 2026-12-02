# Specification Quality Checklist: Customer Email Verification (A-02)

**Purpose**: Kiểm định tính đầy đủ, rõ ràng, nhất quán và sẵn sàng lập kế hoạch (`speckit-plan`) của đặc tả tính năng **A-02 — Xác minh email** (`docs/05-specs/009-email-verification/spec.md`) theo chuẩn Spec Kit.  
**Created**: `2026-11-30`  
**Feature**: [spec.md](../spec.md)

## Content Quality

- [x] Không chứa chi tiết cài đặt mã nguồn cụ thể (không nêu tên framework frontend/backend, thư viện SDK, cấu trúc bảng SQL hay tên topic broker trong các yêu cầu `FR`/`SC`).
- [x] Tập trung rõ vào giá trị người dùng, bất biến nghiệp vụ và ranh giới bảo mật ("cái gì" và "tại sao").
- [x] Viết rõ ràng bằng tiếng Việt chuẩn thuật ngữ miền của dự án (`GLOSSARY.md`), nhất quán với các đặc tả lân cận (`006`, `007`, `008`).
- [x] Đầy đủ các mục bắt buộc (`User Scenarios & Testing`, `Requirements`, `Success Criteria`).

## Requirement Completeness & Clarity

- [x] Toàn bộ các quyết định sản phẩm người dùng đã chốt (`1A`, `2A`, `3.1A`, `3.2A`, `4.1`, `4.2B`, `5A`) được phản ánh đầy đủ, không còn thẻ `[NEEDS CLARIFICATION]`.
- [x] Cơ chế xác minh chốt rõ **OTP 6 chữ số qua Email**, hiệu lực **15 phút**, tối đa **5 lần thử sai/OTP**, tách riêng `A-02` (`EMAIL_VERIFICATION`) khỏi `A-05` (`PASSWORD_RESET`), cấm `?token=` / `?otp=` trên URL (`FR-001`, `FR-005`).
- [x] Phân tách hành vi phiên sau xác minh (`3.1A`): giữ trạng thái chưa đăng nhập và dẫn tới `A-03` nếu xác minh khi chưa đăng nhập; giữ nguyên phiên đang mở và làm mới `emailVerified = true` mở khóa đặt vé nếu xác minh đúng tài khoản trong phiên đã đăng nhập (`FR-007`).
- [x] Điều kiện trạng thái tài khoản (`3.2A`): chỉ cho phép `ACTIVE` với `emailVerified = false`, chặn `LOCKED`, `DELETED`, `PENDING_CLOSURE` (`BR-38`) và khóa chặt phiên đang đăng nhập theo đúng email tài khoản sở hữu (`FR-003`, `FR-007`).
- [x] Ma trận Anti-enumeration công khai xác định đầy đủ 6 tình huống gửi/gửi lại mã (4 tiêu chí đồng nhất) và 11 tình huống từ chối xác thực OTP (5 tiêu chí đồng nhất) (`FR-004`).
- [x] Tách biệt rạch ròi phát hành OTP mới (`SUPERSEDED`) khỏi tự thử lại chuyển phát nội bộ theo Claim Check; bảo vệ bí mật không lưu PII/OTP trên kênh sự kiện, nhật ký hay CSDL chuyển phát; xử lý `EXHAUSTED` và xác thực chữ ký webhook trên nội dung thô (`FR-009`, `FR-010`).
- [x] Yêu cầu kiểm toán `NFR-SEC-02` Phương án A (nguồn Identity lưu bền audit bắt buộc trước khi xác nhận `emailVerified = true`) và xử lý sự cố 3 trạng thái được mô tả đo kiểm được (`FR-011`, `FR-012`).
- [x] Yêu cầu trợ năng WCAG 2.2 A/AA trên 320 CSS px và thu phóng 200%, dán 6 chữ số có số `0` đầu, chuẩn `DESIGN.md` & `motion-design.md`, và lộ trình phân kỳ Customer Web (đợt 1) vs Customer Mobile (đợt 2) được định nghĩa rõ (`FR-013`, `FR-014`).

## Feature Readiness

- [x] Mọi Functional Requirement (`FR-001`–`FR-014`) đều truy vết được sang Acceptance Scenarios (`US1`–`US4`) và tiêu chí đo lường (`SC-001`–`SC-006`).
- [x] Đã xác định đầy đủ tình huống biên (`Edge Cases`): trùng email ở `A-01`, đổi email qua `A-04` giữa lúc chờ OTP, thử sai đồng thời quanh ngưỡng 5, lỗi audit nguồn vs collector, mất mạng client, đa tab đang đăng nhập.
- [x] Đặc tả sẵn sàng chuyển sang giai đoạn lập kế hoạch kỹ thuật (`speckit-plan`).
