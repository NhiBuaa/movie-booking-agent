# Implementation Plan — D-01 Khám phá phim, rạp và suất chiếu

**Nhánh** — Worktree `feat-movie-cinema-showtime-discovery`, detached HEAD tại `d5e80d95e8cc9899205d09a2a7e4e089f18518a3`. Spec Kit định danh feature `009-movie-cinema-showtime-discovery`.  
**Ngày** — 2026-12-01. **Trạng thái** — Bản kế hoạch đề xuất chờ duyệt.  
**Đầu vào** — [Đặc tả v0.3.4](spec.md) (SHA-256 `800abbf2c1bafa9c10841b4e853a17ed0327fa45cc7b0cba7b46c06c1ab77e31`), [checklist khám phá](checklists/discovery.md), constitution v2.0.1, [kiến trúc 004](../004-service-decomposition/spec.md) và [thiết kế dữ liệu 005](../005-data-design/spec.md).

## Summary

Dựng đường đọc công khai có thẩm quyền, tìm phim tiếng Việt và chọn chính xác một suất. Giữ danh mục, phim và lịch khả dụng khi lỗi phụ thuộc cho phép. D-01 kết thúc trước giao dịch B-01. Catalog sở hữu công bố phim, Cinema Core sở hữu rạp/lịch/giá và module Search, Community sở hữu đánh giá, Identity xác minh chủ thể. Search dùng Typesense dẫn xuất, nguồn owner xác thực ứng viên, cập nhật theo outbox/CDC/BullMQ và dùng ngữ nghĩa qua provider đã duyệt. Đề xuất Core Search sở hữu điều khiển và hồ sơ sở thích. Nghiệm thu Web trước, rồi nghiệm thu app native iOS/Android với cùng hợp đồng backend.

## Technical Context

| Hạng mục | Căn cứ và lựa chọn |
| --- | --- |
| Ngôn ngữ/phiên bản | TypeScript, Node `>=24.19.0 <25` hiện ghim ở các workspace đang chạy. Web Next.js 16/React 19 hiện có. Core NestJS + Fastify và Drizzle ORM/Kit theo ADR. Đề xuất Fastify trực tiếp/Zod/PostgreSQL riêng cho lát cắt Catalog và Community, chờ duyệt. Mobile React Native + Expo theo ADR-0016, sẽ ghim SDK tương thích ở đợt native. |
| Phụ thuộc và lưu trữ | PostgreSQL riêng theo owner, Redis cho dữ liệu ngắn hạn, Typesense dẫn xuất, Kafka/Debezium và BullMQ theo ADR-0030–0035 và 005. Cloudflare Qwen3 Embedding, giữ hạn mức đã duyệt. Hợp đồng Zod 4 ở `packages/contracts`. Các đề xuất không phê duyệt phiên bản mới hay cài dịch vụ. |
| Hiện trạng | Web có homepage, search, detail và BFF dựa vào fixtures. Một số detail đổi ID lỗi sang fixture mặc định. Catalog/Core/Community/Customer Mobile mới có README, Identity có package/runtime. Cấu hình Compose hiện có phục vụ Web/Identity. Phạm vi D-01 cần hợp đồng, dữ liệu đọc và kết nối nguồn thật. |
| Kiểm thử | Suite hiện có gồm node:test, Vitest, Playwright và axe. Bổ sung tests hợp đồng, tích hợp owner và pipeline/fault injection bằng môi trường cô lập. Giữ regression Identity và Web. Đợt Mobile có công cụ native theo stack app và kiểm thiết bị riêng. |
| Nền tảng | Web desktop/mobile browser ở Đợt 1. App native iOS/Android ở Đợt 2 theo cùng spec. Dùng nhánh runtime service độc lập với app, ranh giới và quyền ứng dụng giữ đúng ADR. |
| Hiệu năng và quy mô | Kế thừa SC-002/006 và NFR Web/Mobile. Quan sát tải đọc, quota và công việc nền, công bố tải/phạm vi trước khi đo. Áp dụng bài mixed-load NFR-COR-01 theo đúng hồ sơ nếu đủ phụ thuộc. Chưa đặt ngưỡng đề xuất mới cho chất lượng tiếng Việt hoặc công bố capacity. |
| Ràng buộc | D-01 chỉ đọc/xác minh lựa chọn với các thao tác cá nhân hóa đã duyệt. Không ghi giao dịch, liên kết chéo DB, kết luận rỗng từ dữ liệu thiếu hay dùng fixture thay owner. Tách log/trace kỹ thuật và tín hiệu gốc, giới hạn lưu độc lập. Dùng tối đa hai Compose entry point đã có, tái dùng profile và môi trường kiểm cô lập. |

## Constitution Check

| Nguyên tắc | Trước nghiên cứu | Sau thiết kế và điều kiện kiểm |
| --- | --- | --- |
| I. Core là nguồn có thẩm quyền | Áp dụng cho lịch, giá, khả năng nhận đặt. | Đáp ứng ở mức thiết kế: ID và dữ liệu được Core xác minh, chỉ mục/BFF là dẫn xuất/trung gian. QA-01/02/03 kiểm giá, trạng thái và bộ ba ID. |
| II. Ranh giới hội thoại/đặt vé | D-01 dừng ở lựa chọn, bước giao dịch thuộc B-01. | Đáp ứng ở mức thiết kế: tuyến đọc không cấp hoặc thực hiện lệnh; B-01 tự kiểm quyền và dữ liệu. Không chuyển credential hay hồ sơ tới provider embedding. |
| III. Monorepo và biên dữ liệu | Owner giữ DB riêng, dùng shared contracts. | Đáp ứng ở mức thiết kế: Zod biên, phân tách owner và projection, sự kiện có phiên bản, không dùng SQL/FK chéo. Quyền sở hữu profile là đề xuất trong ranh giới bảy service, cần duyệt ở cổng Plan. |
| IV. Thiết kế nhất quán | Web tái dùng bề mặt và token, Mobile theo native. | Đáp ứng ở mức thiết kế: DESIGN.md và chuẩn UI/motion, kiểm Web/Mobile riêng. Status suy giảm, focus và reduced-motion theo hành vi UI đã duyệt. |
| V. Kiểm chứng | Tách bằng chứng tài liệu và chạy thật. | Đáp ứng ở mức thiết kế: quickstart cho unit/contract/E2E/owner/fault, accessibility, privacy và quality. Root test:all là hồi quy bắt buộc khi sửa Web. Checklist có 33 mục ban đầu chờ reviewer, cần xử lý theo quy trình trước triển khai. |

## Project Structure

### Tài liệu

```text
docs/05-specs/009-movie-cinema-showtime-discovery/
├── spec.md                  # Phạm vi đã duyệt
├── checklists/discovery.md   # Reviewer đánh giá chất lượng yêu cầu
├── plan.md
├── research.md              # Phase 0
├── data-model.md            # Phase 1
├── contracts/discovery.md   # Phase 1
└── quickstart.md            # Phase 1
```

### Nơi triển khai dự kiến

| Workspace | Hạng mục và ranh giới |
| --- | --- |
| `packages/contracts/src` | Giữ DTO/tuyến cũ cho bề mặt ngoài D-01. Thêm schema đọc và vòng đời D-01 dưới nhóm discovery và dây nối biên theo [hợp đồng](contracts/discovery.md). |
| `services/catalog-service` | Tạo lát cắt quyền công bố/metadata/alias và các giao diện đọc lô, read store PostgreSQL riêng và outbox owner. Tận dụng quy tắc của dữ liệu 005. |
| `services/cinema-core` | Tạo module lịch công khai/rạp, module Search và worker indexing, tích hợp Postgres Core, Redis/BullMQ và Typesense. Điều khiển/hồ sơ được đặt ở module Search nếu proposal duyệt. Ngăn worker hoặc đường truy vấn lẫn vào giao dịch. |
| `services/community-service`, `services/identity-service` | Community thêm đọc summary/bài công khai và giao diện tín hiệu hợp lệ. Identity tái dùng xác thực server, bổ sung biên chứng minh scope tối thiểu theo hợp đồng được duyệt nếu cần. |
| `apps/customer-web/src/app`, `src/features`, `src/server` | Kết nối bề mặt S01/S02/S06/S17/S18 và bộ lọc hiện có với D-01. Xử lý trạng thái lỗi/rỗng/thiếu dữ liệu và chuyển tiếp đúng ID. Chỉ thay nguồn fixture trong phạm vi công khai của D-01. Kế thừa DESIGN.md, [UI quality](../../04-standards/ui-quality.md) và [motion design](../../04-standards/motion-design.md). |
| `apps/customer-mobile` | Đợt sau scaffold app khám phá native, dùng chung schema và dữ liệu server, không đọc dịch vụ private trực tiếp. |
| `.github/workflows/ci.yml`, `docker-compose.dev.yml`, `docker-compose.prod.yml` | Nối automation theo phạm vi được giao. Thêm dịch vụ có tên/entry point trong Compose hiện hữu, chạy local/test cô lập trước. Đưa test/typecheck của các package mới vào CI, không suy từ bước build Web. |

### Trình tự triển khai đề xuất

| Đợt | Công việc và bằng chứng cần có |
| --- | --- |
| W1. Đọc công khai | Hợp đồng Zod và cấu hình test cô lập, sau đó nối readiness, migration, seed và kiểm đường đọc tại từng owner. Giao rạp/phim/suất/giá, đánh giá ở chi tiết phim và bước chọn suất Web. Dùng Catalog xác minh đường media từ chi tiết phim và kiểm lại quyền công bố khi chọn suất. Đi cả hai hướng phim/rạp qua một biên xác minh bộ ba B-01. Chỉ mở màn ghế khi sơ đồ và giá của đúng suất do Core cung cấp. Khi chưa đủ điều kiện tài khoản hoặc chưa có dữ liệu Core, giữ lựa chọn. Ghi riêng bằng chứng tài khoản đã xác minh và ca phiên tiếp tục sau A-02. Tách phần bị phụ thuộc khỏi kết quả khám phá công khai. |
| W2. Tìm kiếm và phục hồi | Duyệt danh mục và ba chế độ truy xuất. Nối Catalog tìm tên/alias độc lập với chỉ mục, pipeline đồng bộ theo phiên bản, ghi bền nghĩa vụ cập nhật trước khi xác nhận Kafka và gửi lại job bị mất sau enqueue, xác thực nguồn và kiểm riêng độ phủ từ khóa/vector theo generation trước phân trang. Trả `PARTIAL` khi chưa chứng minh đủ trong phạm vi của chế độ hoặc hết ngân sách quét. Nối điểm tổng hợp vào kết quả tìm kiếm, thực thi giới hạn lượt gọi ở cổng và kiểm các lỗi nguồn. Chứng minh `top K` sau mọi điều kiện hợp lệ, kiểm tình huống ứng viên bị loại ở ranh giới K, di trú hai điểm nhập Web sang đường POST và giữ ngân sách hàng đợi/kết nối Search trong Core. |
| W3. Cá nhân hóa, quyền riêng tư, nghiệm thu Web | Nối nguồn tín hiệu đủ điều kiện với việc cập nhật hồ sơ khách/tài khoản, triển khai lưu/xóa và bảo vệ phản hồi muộn. Xác minh log và provider. Đo chất lượng theo corpus, phương pháp và ngưỡng đã duyệt trên bản Web bàn giao hoặc dùng bằng chứng tương đương theo quickstart. Chạy test:all, Playwright, WCAG và NFR Web. W1–W3 là lát cắt nội bộ. Toàn bộ SC-001–007 áp dụng cho nghiệm thu Đợt 1. Áp ranh giới xóa A-07 cho dữ liệu D-01, giữ cá nhân hóa chưa xác nhận sau restore đến khi có căn cứ ngoài tập bản sao bị lùi và đối chiếu dấu phạm vi và revision của phản hồi cá nhân hóa đang chờ ở tab hoặc thiết bị khác. |
| M1. Mobile | Khi Web đã bàn giao và có quyền thực hiện đợt hai, chốt cổng Mobile, SDK và fixture. Kiểm hành vi riêng trên iOS và Android. Đo iOS trên máy thật với build phát hành. Ngoại lệ demo cho phép dùng Android emulator để kiểm chức năng và chẩn đoán, đồng thời công bố phần thiếu bằng chứng hiệu năng Android trên máy thật theo NFR-PERF-02. Bổ sung phép đo thao tác tìm, lọc, mở chi tiết và chọn suất. Bản đề trình Mobile ghi cách đo và các ngưỡng cần duyệt. |

## Phủ yêu cầu và cổng duyệt

| Phạm vi | Thiết kế và bằng chứng dự kiến |
| --- | --- |
| FR-001–004, FR-009 | [Mô hình nguồn](data-model.md#dữ-liệu-công-khai-và-nguồn-có-thẩm-quyền), [hợp đồng](contracts/discovery.md), QA-01/02/07, SC-001/003/005. |
| FR-005–008 | [R2–R3](research.md), [hợp đồng trang/lỗi](contracts/discovery.md#query-output-và-trạng-thái), QA-02/03/04/05/06, SC-002/005. |
| FR-010–013 | [Mô hình trạng thái](data-model.md#chuyển-trạng-thái-và-tranh-chấp), [R4–R5](research.md), QA-05/08/09/10, SC-004/007. |
| FR-014 | [Quickstart](quickstart.md), QA-11, SC-006 và NFR theo từng nền tảng. |

- **Duyệt Plan** — Xác nhận quyền sở hữu profile/lease/signal đề xuất, nền tảng cho Catalog/Community, phương án xác thực ở biên và chiến lược chứng minh tập kết quả. Phân rã Tasks dùng các đề xuất của bản Plan này để review. Cổng triển khai tại T001 yêu cầu đối chiếu bản spec đang trình với phê duyệt v0.3.1 trong hội thoại ngày 2026-12-01, xác nhận phần sửa v0.3.4, đề xuất chọn ngày trước khi lọc khung giờ và bản Plan, rồi ghi kết quả reviewer checklist. Chốt nguồn đối chiếu khôi phục và phạm vi rollback theo R4 trước khi bật cá nhân hóa có thể khôi phục.
- **Ca phụ thuộc bên ngoài D-01** — Phần chọn suất công khai và ca B-01 với tài khoản đã xác minh kiểm riêng với ca quay lại sau A-02. Phạm vi A-07 chỉ gồm biên tín hiệu có thẩm quyền và xử lý dữ liệu cá nhân hóa tại D-01. Ca tích hợp chưa có đầu nhận Core hoặc producer thật được ghi chưa đủ bằng chứng. Chỉ kết luận SC-001/004 đạt khi có bằng chứng cho mọi ca áp dụng của đợt. Thiếu đầu nhận Core, A-02 hoặc tín hiệu A-07 thật không chặn triển khai phần D-01 độc lập sau T001, nhưng để mở kết luận nghiệm thu liên quan.
- **Trước dữ liệu thật hoặc cuộc gọi provider** — Duyệt bảng xử lý dữ liệu, tài khoản/đường provider, ngân sách được phép, chính sách lưu/xóa nơi nhận và bản sao. Dùng ca tổng hợp để xác minh schema và quyết định version/dimensions trước khi bật nhánh ngữ nghĩa. Chỉ báo đạt nếu có bằng chứng quyền/lưu/xóa cùng phiên bản. Dữ liệu không truy xuất được giữ fallback được duyệt.
- **Trước đo chất lượng** — Trình duyệt corpus/truy vấn tiếng Việt, kỳ vọng, metric và ngưỡng; ghi vào Tasks và khóa trước đo. So baseline theo nhóm, không giảm ngưỡng sau khi xem số. Đợt Web vẫn nghiệm thu độc lập với Mobile.
- **Trước Mobile** — Duyệt phạm vi build iOS/Android, mô hình cổng/auth native và kế hoạch thu bằng chứng. Yêu cầu phù hợp nền tảng ngay cả khi phần đọc chung được tái dùng.

## Complexity Tracking

Bản thiết kế giữ các ràng buộc constitution. Thêm lát cắt đọc vào ba service đã có trong kiến trúc. Rủi ro phối hợp là phiên bản dữ liệu và quyền khi đồng bộ chậm. Đo bằng kiểm tích hợp owner, revalidation và fault injection có thể tái lập. Các quyết định đề xuất và phương án thay thế nằm tại [research.md](research.md).
