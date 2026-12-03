# Implementation Plan — B-05 Thanh toán đơn

**Nhánh** · `docs/order-payment` · **Ngày** · 2026-12-03 · **Phiên bản** · v0.1.1 · **Trạng thái** · Dự thảo chờ review độc lập

**Đầu vào** · [Spec B-05 v0.1.1 đã duyệt tại `5b494e6a99842522d0ca3f6ebebd14e92c52882d`](https://github.com/NhiBuaa/movie-booking-agent/blob/5b494e6a99842522d0ca3f6ebebd14e92c52882d/docs/05-specs/014-order-payment/spec.md)

**Công cụ** · Spec Kit v1.4.0, Codex/PowerShell · [Constitution v2.0.1](../../../.specify/memory/constitution.md)

## Summary

Core nhận lệnh mua trên bản chốt B-01, kiểm quyền, hold, suất, giá và voucher. Mỗi generation có đúng một thao tác hợp lệ. Khoản dương có một attempt với định danh cổng cố định và một lần cấp quyền bàn giao. Xác nhận 0đ tạo thao tác nội bộ. Khi có thể đã gửi, B-06 đối soát ref cũ và sở hữu kết luận mua/phát hành. Audit bắt buộc có nguồn bền cùng outcome. Nguồn voucher khóa chung với Q107 và chủ có thẩm quyền vẫn là L-10.

B05-Q1 áp dụng ở mốc Core thực sự phát create MoMo hoặc publish URL PAY của VNPAY. R06 xác định bất biến, biên phát và phép thử khả thi cần đạt trước adapter thật, gồm cả mất DB session khi worker còn sống. Quyền khách cần còn hiện hành tại biên. POST resume tiếp tục đúng lần chắc chắn chưa phát. GET chỉ đọc. Khi có thể đã phát, B-06 đối soát cùng ref. Profile khoản dương khóa tới khi có chứng cứ. [Nghiên cứu D2–D5](research.md) · [Ranh giới giao dịch](data-model.md#ranh-giới-giao-dịch)

Luồng theo biên sở hữu:

```text
Customer Web / Mobile / app-BFF của Buaa
  → Core: kiểm danh tính, quyền, bản chốt và điều kiện theo B-01/B-04
  → PostgreSQL Core: ghi thao tác mua, audit và kết quả start
       POSITIVE → kiểm và bàn giao một lần → adapter MoMo / VNPAY
       ZERO     → bàn giao nội bộ cùng ref → B-06
  → Khi quay lại hoặc mất phản hồi: đọc trạng thái Core theo quyền
B-06 → xác minh/kết luận, phát hành đúng quyền hoặc bàn giao khoản thu mất ghế cho R-03
```

## Technical Context

| Chủ đề | Thiết kế |
| --- | --- |
| Ngôn ngữ và môi trường | Node.js 24 theo package Core/Web, TypeScript, NestJS/Fastify. Web Next.js, Mobile React Native/Expo theo ADR hiện hành. Dùng package contracts Zod 4 và JSON Schema/Pydantic ở phần dữ liệu Agent có cấu trúc. |
| Tích hợp | HTTP trực tiếp và Node `fetch`/`node:crypto` theo ADR-0027. Hai adapter Core tách profile, ký/xác minh theo thao tác. B-05 khởi tạo và tra trạng thái. B-06 sở hữu IPN/query và xác nhận kết quả. Cấu hình và khả năng của merchant là điều kiện bật từng profile. |
| Lưu trữ | PostgreSQL Core/Drizzle. Tái dùng dữ liệu đơn/hold/quote/snapshot/voucher B-01/B-04, hàng rào quyền A-05, idempotency và audit tại nguồn. Hàng đợi hoặc collector hỗ trợ vận chuyển và phục hồi, không cấp quyền ghi mua/thu. |
| Kiểm chứng | Kiểm hợp đồng và vector, Vitest/Testcontainers với DB cô lập, lỗi mạng/tiến trình có kiểm soát, E2E Web/Mobile, đối chiếu Buaa và sandbox mỗi merchant. Smoke mock và kiểm tài liệu có kết quả tách riêng. |
| Hiệu năng và giới hạn | Áp dụng NFR-COR-01, DUR-01, SEC-01/02, PRIV-01, ACC-01, REL-01 và PERF-01/02 theo Spec. Dùng ngân sách khóa B-01 D04 làm thiết kế cần đo, không chờ HTTP cổng trong transaction. Mốc khôi phục ≤ 5 phút áp dụng bài restart có điều kiện đã duyệt, không gán cho cổng. Tách số đo ứng dụng khỏi chặng provider. |
| Phạm vi | Đơn chờ B-01, gồm combo/voucher và 0đ. Cùng hành vi qua kênh, xác minh capability từng nguồn, bảo toàn TTL và timeline. Tiếp nhận result/issuance, hoàn tiền và ledger tiếp tục dưới owner được nêu trong hợp đồng. |

## Constitution Check

| Nguyên tắc | Trước Phase 0 | Sau Phase 1 |
| --- | --- | --- |
| I — Core có thẩm quyền | Đơn, ghế, giá, lần mua và kết quả thuộc Core. | Mô hình ràng buộc lần mua, hold và kết quả riêng. Điều kiện thời gian và lệnh dừng suất được xét ở biên phát Core, là điều kiện cần chứng minh của D3. Chỉ B-06 xác nhận đơn/vé. |
| II — An toàn Buaa | Ghi do app/BFF thực thi, cần xác nhận đúng bản và mã ổn định. | POST start/resume ràng buộc chủ, xác nhận, ref và quyền live tại biên. GET chỉ đọc. App/BFF xác minh bằng chứng Core trước khi báo mua/vé và giữ bằng chứng/credential ngoài Buaa. |
| III — Hợp đồng và biên dữ liệu | Core sở hữu schema dùng chung và dữ liệu nội bộ, dùng một database Core theo kiến trúc. | Có schema thiết kế v1 và seam typed B-01/B-06/B-04. Tái dùng chuỗi VND, phiên và operation lookup. Kế hoạch kiểm chéo ngôn ngữ, không yêu cầu SQL chéo service hoặc DB chung giữa service. |
| IV — Hệ thiết kế | Kênh kế thừa DESIGN.md và PRODUCT tương ứng. | Quickstart kiểm trạng thái chờ/lỗi, thời hạn dễ tiếp cận, quay lại qua trình duyệt và native. Kênh Web/Mobile giữ tương tác phù hợp nền tảng. |
| V — Kiểm chứng | Gate này xác minh tài liệu. | Quickstart tách tài liệu, fixture, DB/runtime, từng kênh và sandbox. Ma trận truy vết các AC/FR/NFR/SC. Không dùng kết quả này làm chứng nhận tích hợp. |
| Governance | Tôn trọng SHA được duyệt, bảo toàn Spec và các quyết định đã chốt. | Các chặng, owner, điều kiện ngừng và mốc cần xác nhận ghi theo thiết kế. Không có ngoại lệ Constitution. |

## Project Structure

### Documentation

| Artifact v0.1.1 | Vai trò |
| --- | --- |
| [research.md](research.md) | Phase 0, nguồn thẩm quyền tại SHA, quyết định kỹ thuật và điều kiện mở merchant. |
| [data-model.md](data-model.md) | Phase 1, thực thể, ma trận trạng thái, ranh giới giao dịch, audit/voucher và migration. |
| [contracts/order-payment.md](contracts/order-payment.md) | Phase 1, hợp đồng kênh/Core, B-01/B-04, B-06 và R-03. |
| [quickstart.md](quickstart.md) | Phase 1, kiểm tài liệu và ma trận dự kiến cho hợp đồng, đồng thời, recovery và sandbox. |

### Source Code

| Vị trí đích | Chủ sở hữu và phạm vi |
| --- | --- |
| `services/cinema-core/src` | Chủ Booking/Core giữ guard, hợp đồng B-01, điểm ghép đơn/suất và migration runner. Chủ B-05 giữ admission, trạng thái chuẩn bị/first egress và adapter khởi tạo. Chủ B-06 giữ kết luận/nhận kết quả và phát hành. |
| `packages/contracts` | Chủ hợp đồng Core ghép bề mặt dùng chung, review cùng chủ B-01/B-05/B-06. Một schema cho các kênh. |
| `apps/customer-web/src` và `apps/customer-mobile` | Chủ từng kênh giữ xác nhận, lựa chọn, chuyển đi/quay lại, trạng thái và accessibility. Web BFF và Mobile Gateway giữ auth/routing. App/BFF sở hữu executor Buaa. |
| `services/agent-service` | Chỉ dữ liệu đọc/đề xuất đã lọc khi đường giao tiếp có cấu trúc cần thay đổi. Chủ Agent kiểm mẫu và chuyển sang luồng trực tiếp khi lỗi. |

Runtime đối chiếu trên main `c45b6b588f6e1615383afa5d72cb3408b92df2ad`. Core đã có HTTP Discovery và điểm guard phiên, thiếu handler mua thật. `/api/payment/intent`, webhook và `order-adapter.ts` Web là đường mô phỏng hiện có, cần tách khỏi lệnh mua thật. Không fallback luồng thật sang fixture. Mobile chưa có ứng dụng checkout chạy được. [Baseline chi tiết](research.md#d1--các-baseline-và-quyền-sở-hữu)

## Trình tự ghép và điều kiện nghiệm thu

| Chặng thiết kế triển khai | Điều kiện đi tiếp |
| --- | --- |
| **1. Chốt điểm ghép** | Chủ B-01/Core xác nhận version hợp đồng và thứ tự khóa với B-02/B-08/B-03. Chủ B-04/L-10 xác nhận khóa nguồn và B04-Q4 theo thiết kế đã ghi tại PR #32. Chủ B-06 xác nhận seam downstream và hợp đồng kết quả với B-07 khi ghép. R16 và bằng chứng nâng cấp/rollback runner chung là điều kiện trước tích hợp DDL. |
| **2. Chứng minh lõi và biên egress** | Kiểm hai nhánh với harness trước, PostgreSQL thật và nhiều writer sau. Chứng minh một thao tác mỗi generation, audit, Q107, quyền hiện hành và ánh xạ sau dọn. Chủ B-05 phải chứng minh mốc phát, DB session mất trong khi worker còn sống và transport trì hoãn ở phép thử D3 trước khi triển khai adapter thật. Dừng profile nếu thiếu chứng cứ. Kết quả mơ hồ theo query/IPN ở B-06. Các ca quyền/đồng thời phải qua cùng entry point Core. |
| **3. Kiểm profile merchant** | Chạy sandbox khi được cấp quyền theo M1–M5. Ghim nguồn tiền, biên số VND, dấu thời gian/expiry, idempotency và căn cứ dứt khoát. Giữ profile chưa có chứng cứ ở trạng thái khóa. Tách bằng chứng sandbox và quyền mở production. |
| **4. Nghiệm thu đường người dùng và bàn giao** | Web rồi Mobile khi có nền chạy được, kèm app/BFF Buaa và kiểm accessibility. Sau khi B-06 nối thật mới nghiệm thu kết quả mua/vé và phối hợp R-03. Nộp bằng chứng theo SHA thực thi, phân biệt fixture/DB/kênh/sandbox. Khi dừng profile, giữ tra cứu và đối soát ref cũ. |

Các điều kiện tích hợp gồm B-01/B-04/B-06, hòa giải Identity với ADR-0008 theo B-01 D04, phép thử hàng rào R06, quyền chạy thử merchant và chính sách lưu/xóa dữ liệu Core/Q170. Gate Plan đánh giá thiết kế và các điều kiện còn mở. Việc mở profile và thực hiện adapter cần bằng chứng riêng. Nếu chỉ có thể triển khai bằng cách thay đổi mốc B05-Q1, quyền hoặc tiêu chí nghiệm thu, quay lại gate Spec để xin duyệt thay đổi.
