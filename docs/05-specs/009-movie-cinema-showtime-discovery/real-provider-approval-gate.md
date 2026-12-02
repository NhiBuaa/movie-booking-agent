# Cổng duyệt dữ liệu thật & gọi nhà cung cấp ngoài (T025 / T035 — ĐANG ĐÓNG)

> [!CAUTION]
> Theo quyết định phê duyệt đợt Web ngày 2026-12-01, **cổng xử lý dữ liệu thật và gọi provider embedding thật (`T025`, `T035`) VẪN ĐANG ĐÓNG**. Toàn bộ kiểm thử ở đợt Web chỉ chạy trên dữ liệu tổng hợp và adapter `stub`/`disabled`.

## Danh mục thông số chờ Product Owner phê duyệt trước khi mở `T025`

| Hạng mục | Phạm vi / Mô tả | Trạng thái hiện tại | Hành động yêu cầu từ Product Owner |
|---|---|---|---|
| Tài khoản & Token Cloudflare Workers AI | `@cf/qwen/qwen3-embedding-0.6b` (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) | Đóng (`SEMANTIC_PROVIDER_MODE=stub`, `D01_REAL_PROVIDER_APPROVED=false`) | Duyệt chi phí/quota & cấp secret triển khai |
| Dữ liệu gửi ra provider ngoài | Chỉ gửi văn bản mô tả phim công khai khi lập chỉ mục; truy vấn khách đã qua `sanitizeQueryForSemanticEmbedding` loại bỏ PII/email/SĐT/URL | Đã cài đặt bộ lọc & zero-call khi tắt | Xác nhận phạm vi văn bản được phép gửi |
| Xử lý dữ liệu người dùng thật (`T035`) | Đọc/học tín hiệu tài khoản & lease khách thật trên môi trường đích | Chỉ chạy bằng dữ liệu tổng hợp & Postgres/Redis test tách riêng (`d01-qa`) | Phê duyệt chuyển từ test tổng hợp sang staging/prod |
| Ngưỡng đo chất lượng tìm kiếm (`T019`/`T026`) | Bảng chỉ số tại `search-quality-benchmark.md` | Chờ duyệt | Phê duyệt ngưỡng Recall@K / MRR@K / nDCG@K trước khi chạy `T026` |
