# Báo cáo Nghiệm thu Đợt Web — D-01: Khám phá phim, rạp và suất chiếu

- **Tính năng:** D-01 (`docs/05-specs/009-movie-cinema-showtime-discovery`)
- **Nhánh & Worktree kiểm chứng:** `feat/movie-cinema-showtime-discovery` (PR #28, làm việc trên working tree tại commit nền `f823d6b2305ccb173102c886ed834e0a15ee9a23`)
- **Phạm vi báo cáo:** Đợt Customer Web ([`apps/customer-web`](../../../apps/customer-web/package.json)), hợp đồng [`@platform/contracts`](../../../packages/contracts/package.json) và 3 dịch vụ sở hữu dữ liệu [`catalog-service`](../../../services/catalog-service/package.json), [`cinema-core`](../../../services/cinema-core/package.json), [`community-service`](../../../services/community-service/package.json).
- **Trạng thái cổng tổng thể:** Đã hoàn tất triển khai và kiểm chứng phần **Đợt Web (`T001`–`T042`, hội tụ `T047`–`T053`, `T055`–`T060`, `T062`, phần tự động của `T061` và hồ sơ Web trong `T054`)**. Các cổng PO/hạ tầng/tích hợp mở rộng bên dưới **tiếp tục giữ nguyên trạng thái đóng**.

---

## 1. Bằng chứng kiểm thử tự động (chạy sau chỉnh sửa mã nguồn cuối cùng)

### 1.1 Kiểm tra kiểu, dựng bản production & bộ kiểm thử đơn vị (`npm run typecheck`, `npm run build`, `npm run test:all`, `npm run test:identity:unit`)
- `npm run typecheck`: đạt (`exit 0`) trên toàn bộ 6 workspace (`@platform/contracts`, `@platform/identity-service`, `@platform/catalog-service`, `@platform/cinema-core`, `@platform/community-service`, `apps/customer-web`).
- `npm run build`: đạt (`exit 0`), gồm `tsc` cho 3 dịch vụ backend D-01 và `next build` cho `apps/customer-web` (27 static/dynamic routes, bao gồm [`GET /api/discovery/diagnostics`](../../../apps/customer-web/src/app/api/discovery/diagnostics/route.ts)).
- `npm run test:all`: đạt (`exit 0`):
  - `@platform/contracts`: `6/6` Node tests (`tests/contracts.test.ts`) + `19/19` Vitest (`3` files, gồm `tests/discovery.test.ts`).
  - `@platform/cinema-core` (unit): `7/7` Vitest (`tests/discovery-diagnostics.test.ts` `3`, `tests/discovery-semantic.test.ts` `4`).
  - `apps/customer-web`: `133/133` Node tests (`24` suites) + `34/34` Vitest (`9` files).
- `npm run test:identity:unit`: đạt (`exit 0`), `10/10` Vitest (`4` files).

### 1.2 Kiểm thử tích hợp với Testcontainers (`npm run test:discovery:integration`)
- Script [`scripts/test-discovery-integration.mjs`](../../../scripts/test-discovery-integration.mjs): đạt (`exit 0`):
  - `@platform/catalog-service`: `5/5` (`tests/public-movies.integration.test.ts`).
  - `@platform/cinema-core`: `14/14` (`6` files: `discovery-search`, `discovery-relevance`, `discovery-preferences`, `public-showtimes`, `discovery-index`, `discovery-privacy`).
  - `@platform/community-service`: `4/4` (`tests/public-reviews.integration.test.ts`).
  - *Lưu ý phạm vi:* `discovery-relevance.integration.test.ts` là kiểm tra hợp đồng từ vựng giả lập tổng hợp (không phải phép đo benchmark dữ liệu thật `T026`).

### 1.3 Kiểm thử trực tiếp trên cụm Compose cô lập `d01-qa` (`docker-compose.dev.yml --profile d01`) + Next.js (`127.0.0.1:4305`, `DISCOVERY_STRICT_OWNERS=true`)
- **Playwright D-01 E2E (`desktop-edge` + `mobile-edge`):** `42/42` đạt (`exit 0`, `1.3m`) trên 6 file `e2e/d01-*.spec.ts`:
  - `d01-selection.spec.ts`: xác minh chọn suất từ `/movies/[movieId]` và `/cinemas/[cinemaId]` đi qua `POST /api/discovery/selection` tới biên `BEFORE_SEAT_HOLD` (`/showtimes/[showtimeId]/seats`), không tạo hold/order/ticket.
  - `d01-search.spec.ts`: tìm kiếm qua `POST /api/discovery/search`, không ghi `q` lên URL hay Web Storage, bắt buộc chọn `localDate` trước khung giờ.
  - `d01-reviews.spec.ts`: điểm trung bình 1 chữ số thập phân (bao gồm đánh giá spoiler đã `PUBLISHED`), ẩn spoiler tới khi bấm mở, và phân biệt trạng thái `0` đánh giá.
  - `d01-preferences.spec.ts`: khách ẩn danh mặc định `OFF`, bật opt-in `GUEST` và reset xóa hồ sơ sạch về `0` tín hiệu.
  - `d01-source-failures.spec.ts`: chế độ `PARTIAL` giữ danh sách lỗi minh bạch, Core `503` trả giao diện lỗi thật không rơi về dữ liệu mẫu, đổi ngày tự xóa khung giờ có thông báo.
  - `d01-accessibility.spec.ts`: quét `axe-core` WCAG 2.2 AA (`0` vi phạm) trên toàn bộ 9 route (`/`, `/search`, `/movies/chuyen-tau-cuoi-he`, `/movies/chuyen-tau-cuoi-he/trailers`, `/movies/chuyen-tau-cuoi-he/gallery`, `/cinemas`, `/cinemas/cgv-vincom-dong-khoi`, `/profile`, `/booking/chuyen-tau-cuoi-he/seats`), reflow `320px` không cuộn ngang, phóng to chữ `200%`.
- **Playwright Bố cục & Chuyển động (`desktop-edge`):** `19/19` đạt (`exit 0`, `31.8s`) trên `discovery-motion`, `movie-details-motion`, `cinema-detail-motion`, `footer-layout`, `sticky-header`.
- *Lưu ý trình duyệt:* chạy trên Microsoft Edge (`desktop-edge`, `mobile-edge`); `--project=desktop-chromium` không chạy riêng vì bản `chromium_headless_shell-1255` theo lock của Playwright chưa cài trên máy QA (Chromium `1243` được dùng cho đo Web Vitals và ảnh chụp màn hình).

### 1.4 Web Vitals (`scripts/measure-d01-web-vitals.mjs`, `20` lượt × `6` cấu hình = `120` lượt, `0` lỗi)
Chạy trên `chromium-1243` (`153.0.8010.12`) kết nối trực tiếp tới Next.js `127.0.0.1:4305` và cụm `d01-qa`:

| Cấu hình (`profile`) | Đường dẫn | p75 LCP | p75 INP | p75 CLS | Đạt ngưỡng |
|---|---|---:|---:|---:|:---:|
| `desktop-1440x900` | `/` | 468 ms | 24 ms | 0.0005 | Đạt cả 3 |
| `mobile-sim-414x896-4x-slow4g` | `/` | 2056 ms | 96 ms | 0 | Đạt cả 3 |
| `desktop-search-1440x900` | `/search` | 716 ms | 16 ms | 0.0003 | Đạt cả 3 |
| `desktop-movie-detail-1440x900` | `/movies/chuyen-tau-cuoi-he` | 476 ms | 0 ms | 0.0004 | Đạt cả 3 |
| `desktop-cinema-detail-1440x900` | `/cinemas/cgv-vincom-dong-khoi` | 440 ms | 0 ms | 0.0009 | Đạt cả 3 |
| `desktop-selection-gate-1440x900` | `/booking/chuyen-tau-cuoi-he/seats` | 396 ms | 0 ms | 0.0013 | Đạt cả 3 |

### 1.5 Docker Compose & Build ảnh Production (`prd`)
- `docker compose -f docker-compose.dev.yml config --quiet`, `--profile d01 config --quiet`, và `docker-compose.prod.yml config --quiet` (với biến môi trường placeholder theo `.env.prod.example`): đều đạt (`exit 0`).
- `docker compose -f docker-compose.prod.yml build catalog-service cinema-core community-service`: dựng thành công cả 3 ảnh multi-stage `target: prd` (chạy dưới user `node`, `dist/main.js`, không mang `tsx` hoặc `devDependencies`). *Lưu ý:* chưa khởi chạy runtime stack `docker-compose.prod.yml` đầy đủ do thiếu khóa bí mật và chứng chỉ HTTPS triển khai thật.
- Đã dọn sạch hoàn toàn stack thử nghiệm `-p d01-qa` (`docker compose -p d01-qa ... down -v`).

---

## 2. Tuân thủ Nhận diện Thị giác & Kiến trúc

- **DESIGN.md (Ferrari Dark Cinema):** loại bỏ toàn bộ `box-shadow`, nâng chữ dưới `11px` lên tối thiểu `11px`, thay `#666666` tối hơn mức sàn bằng `#8F8F8F`, đồng bộ nền `#000000`, bảo đảm độ tương phản badge trên `/trailers` và `/gallery` (`#ff6b60` trên nền tối), bổ sung `@media` cho toàn bộ stylesheet D-01 và kiểm chứng trực quan qua 8 ảnh chụp desktop/mobile.
- **Biên an toàn & Fail-closed:**
  - `Cinema Core` là nguồn xác nhận duy nhất tại `POST /api/discovery/selection` -> dừng tại `BEFORE_SEAT_HOLD` (`/showtimes/[showtimeId]/seats`), tuyệt đối không tạo hold, đơn hàng hay vé.
  - Mọi endpoint công khai/cá nhân hóa dùng `Cache-Control: no-store, private`; truy vấn tìm kiếm đi qua `POST /api/discovery/search`; chế độ `strict` chặn `GET /api/movies?q=` và ẩn danh/outage xử lý fail-closed.

---

## 3. Hạng mục Cổng mở rộng & Chưa kiểm chứng trên thiết bị thật (Giữ đóng / Chờ xác nhận)

1. **Bảng kiểm độc lập (`checklists/discovery.md`):** giữ `0/33` `[ ]` chờ reviewer độc lập rà soát.
2. **Cổng chất lượng tìm kiếm & Provider thật (`T019`, `T025`, `T026`):** `SEMANTIC_PROVIDER_MODE=stub`, `D01_REAL_PROVIDER_APPROVED=false`; chưa nối provider embedding Cloudflare/Workers AI thật và chưa chạy benchmark tiếng Việt chính thức trên tập dữ liệu thật ([`search-quality-benchmark.md`](search-quality-benchmark.md), [`real-provider-approval-gate.md`](real-provider-approval-gate.md)).
3. **Tích hợp phụ thuộc ngoài D-01 (`A-02`, `A-07`, `B-01`):** chạy với chế độ cô lập trong `d01-qa` (`IDENTITY_SERVICE_URL` không cấu hình, `ENABLE_B01_SEAT_MAP` giữ cổng chờ bàn giao sang B-01); ca tích hợp đầu-cuối liên dịch vụ với A-02/A-07/B-01 thật cần bổ sung khi các dịch vụ đó mở cổng.
4. **Đợt Mobile (`T044`–`T046`):** `apps/customer-mobile` chưa triển khai; giữ đóng theo chỉ đạo mở Đợt Web trước.
5. **Kiểm tra thủ công trên phần cứng (`T061`):** chưa chạy kiểm tra thủ công trên **iPhone 11 Pro Max Safari** và **trình đọc màn hình** (VoiceOver/NVDA) trên thiết bị thật trong phiên Windows không đầu này.
