# Quickstart & Validation Guide: A-04 — Quản lý hồ sơ và mật khẩu (`v0.3.7`)

**Feature**: `012-customer-profile-password`  
**Date**: 2026-12-01  
**Status**: Phase 1 Design (`v0.3.7` — Đồng bộ **`1A + 2A + 3B + 4B`** và `AN-01..AN-09` trên nền `v0.3.6` & [spec.md](spec.md) **`v0.3.1`**; chưa triển khai mã nguồn ứng dụng hoặc chạy test runtime)

> **Minh bạch hiện trạng (`L1`, Constitution Nguyên tắc III & V)**:
> - **Worktree tài liệu hiện tại (`feat/customer-profile-password`)**: chỉ chứa tài liệu & tệp nháp hợp đồng trong `docs/05-specs/012-customer-profile-password/` và chưa cài riêng `node_modules` trong worktree.
> - Tuyệt đối **tách biệt `type-check` (`tsc --noEmit`) khỏi `runtime export` (`node --experimental-strip-types`)** (vì Node `--experimental-strip-types` chỉ tước bỏ cú pháp type chứ không kiểm kiểu tĩnh!). Đối với **`3B` (`ADR-0014` Pydantic v2)**, sau khi cài/đồng bộ `T004` mới chạy `uv` + `datamodel-codegen` + `pytest`; nếu chưa tạo `packages/contracts/python/` thì ghi nhận chưa chạy phần Python.
> - **Phân kỳ kiểm chứng (`2A`)**: `Đợt 1` cô lập chứng minh Web + Identity + **`packages/contracts/python/` (`3B`)** + **`packages/test-harness/` (`CoreRevocationSyncHarness` & `NotificationClaimCheckV2Harness`)**; nâng cấp `services/notification-service` (`T031`) mở cổng sau khi gộp `A-02`; reseed production & đo thực `≤ 5 giây` trên Core thật chờ `services/cinema-core` (`T037`); Mobile native thuộc Đợt 2 (`T035`). Giữ riêng mức kiểm tĩnh, mức hợp đồng/harness và mức runtime thực tế.

---

## 1. Phần A — Kiểm tra Tĩnh Tài liệu & Hợp đồng (`L1`)

### Điều kiện tiên quyết
- `node >= 24.19.0 < 25` và `git` sẵn có.
- Đối với kiểm kiểu TypeScript & `npm run test:contracts`: cần môi trường có sẵn `node_modules` đã cài từ lockfile (`C:/Developer/Projects/movie-booking-agent` tại repo root hoặc sau `npm ci` ở thư mục triển khai; nếu chạy trong worktree sạch không có `node_modules` và không cài mới thì dùng trình biên dịch `tsc` trỏ tường minh danh sách đầu vào hoặc ghi nhận chưa chạy).

### 1.1. Lệnh kiểm tra ở thư mục Repo Root (`C:\Developer\Projects\movie-booking-agent`)

```powershell
Set-Location 'C:\Developer\Projects\movie-booking-agent'

# Chạy toàn bộ unit test hợp đồng hiện có trong monorepo (từ root!)
npm run test:contracts
```

### 1.2. Lệnh kiểm kiểu `tsc --noEmit` & xuất Draft-07 JSON Schema riêng cho `009` (tại Worktree `feat-customer-profile-password`)

```powershell
$ErrorActionPreference = 'Stop'
Set-Location 'C:\Developer\Projects\movie-booking-agent-worktrees\feat-customer-profile-password'

# 1. Kiểm tra Spec Kit
.\.specify\scripts\powershell\check-prerequisites.ps1 -PathsOnly -Json

# 2. Type-check ĐỘC LẬP đưa ĐÚNG file hợp đồng 009 + schemas A-03 vào chương trình TypeScript
#    Bước 2a: Khẳng định cả 2 file thực sự nằm trong input program (--listFilesOnly)
#    Bước 2b: Chạy tsc --noEmit (strict, erasableSyntaxOnly, verbatimModuleSyntax) — KHÔNG dùng Node strip-types thay cho bước này!
$tscCmd = 'C:\Developer\Projects\movie-booking-agent\node_modules\.bin\tsc.cmd'
$rootSchemas = (Resolve-Path 'packages\contracts\src\auth\schemas.ts').Path
$docContract = (Resolve-Path 'docs\05-specs\012-customer-profile-password\contracts\profile-password.contract.ts').Path
$tmpTs = Join-Path ([IO.Path]::GetTempPath()) ("009-tsc-check-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpTs | Out-Null
try {
  # Đặt bản ánh xạ tạm ngoài repo để giữ worktree sạch (trỏ import tới đường dẫn thật trong worktree)
  $schemasContent = Get-Content $rootSchemas -Raw -Encoding UTF8
  $contractContent = (Get-Content $docContract -Raw -Encoding UTF8).Replace(
    '../../../../packages/contracts/src/auth/schemas.ts', './schemas.ts'
  )
  Set-Content (Join-Path $tmpTs 'schemas.ts') $schemasContent -Encoding UTF8
  Set-Content (Join-Path $tmpTs 'profile-password.contract.ts') $contractContent -Encoding UTF8
  @"
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["esnext"],
    "types": [],
    "strict": true,
    "noEmit": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "allowImportingTsExtensions": true,
    "isolatedModules": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "skipLibCheck": true,
    "paths": {
      "zod": ["C:/Developer/Projects/movie-booking-agent/node_modules/zod/index.d.cts"]
    }
  },
  "files": ["./schemas.ts", "./profile-password.contract.ts"]
}
"@ | Set-Content (Join-Path $tmpTs 'tsconfig.json') -Encoding UTF8

  & $tscCmd -p (Join-Path $tmpTs 'tsconfig.json') --listFilesOnly
  & $tscCmd -p (Join-Path $tmpTs 'tsconfig.json')
  if ($LASTEXITCODE -ne 0) { throw "tsc --noEmit failed ($LASTEXITCODE)" }

  # 3. Runtime JSON Schema Draft-07 export & probe schema/helper R1/R2/R4/R5/N3/N4/N6/N8/N9 (KHÔNG phải type-check)
  Set-Content (Join-Path $tmpTs 'schemas.ts') ($schemasContent.Replace("from 'zod';", "from 'file:///C:/Developer/Projects/movie-booking-agent/node_modules/zod/index.js';")) -Encoding UTF8
  Set-Content (Join-Path $tmpTs 'profile-password.contract.ts') ($contractContent.Replace("from 'zod';", "from 'file:///C:/Developer/Projects/movie-booking-agent/node_modules/zod/index.js';")) -Encoding UTF8
  $uriContract = [System.Uri]::new((Join-Path $tmpTs 'profile-password.contract.ts')).AbsoluteUri
  node --experimental-strip-types -e "import { exportProfilePasswordJsonSchemas } from '$uriContract'; const s = exportProfilePasswordJsonSchemas(); console.log('EXPORTED_COUNT:', Object.keys(s).length, Object.keys(s).join(','));"
}
finally {
  if (Test-Path -LiteralPath $tmpTs) { Remove-Item -Recurse -Force -LiteralPath $tmpTs }
}

# 4. Kiểm tra liên kết Markdown & chuẩn kit khớp CI (.github/workflows/ci.yml)
$tmpKit = Join-Path ([IO.Path]::GetTempPath()) ("agentic-repo-kit-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpKit | Out-Null
try {
  $archiveTar = Join-Path $tmpKit 'kit.tar'
  git -C 'C:\Developer\Projects\agentic-repo-kit-reference' archive --format=tar --output=$archiveTar 0ac239c5719db315869e522d80d57b63212caf3e
  tar -xf $archiveTar -C $tmpKit
  git -C $tmpKit apply --check "$PWD\.github\patches\check-kit-speckit.patch"
  git -C $tmpKit apply "$PWD\.github\patches\check-kit-speckit.patch"
  powershell -NoProfile -ExecutionPolicy Bypass -File '.github\scripts\test-kit-compatibility.ps1' -KitScript (Join-Path $tmpKit 'scripts\check-kit.ps1')
  powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $tmpKit 'scripts\check-kit.ps1') -TargetPath .
}
finally {
  if (Test-Path -LiteralPath $tmpKit) { Remove-Item -Recurse -Force -LiteralPath $tmpKit }
}
```

---

## 2. Phần B — Bộ Kịch bản Kiểm chứng Triển khai (`K1–K5` sau `/speckit-tasks`)

| Kịch bản & Đợt áp dụng | Ca kiểm chứng & Ca đối chứng Bắt buộc (`N1–N9`, **`R1–R6`**, `C1`, `H1`–`H9`, `M1`–`M4`) | Tiêu chí Nghiệm thu |
|---|---|---|
| **K1 — Hồ sơ `S27`, Đầu vào Sai ≠ Xóa (`M1`), SĐT (`SP-05`), Ngày sinh (`SP-06`), `1A`, FAQ `/help` (`FR-012`) & `BR-34` *(Đợt 1 Web + Identity)* ** | - `ACTIVE` có/thiếu SĐT & `PENDING_CLOSURE` (`Q3 = A`); hỏi Buaa AI sửa/đọc hồ sơ nhạy cảm → `0` tool đột biến; kiểm FAQ mất email cũ (`Q163`) xuất hiện trên `/help` (`HelpCenterView.tsx`).<br>- **`1A` & `FR-001` fail-closed**: `auth-profile.test.tsx` giữ `100%` assertion hồi quy `006` (kèm mock `GET /api/profile` cho `accountA`/`accountB`); `profile-s27-view.test.tsx` chứng minh lỗi `401`/`503` từ `/api/profile` ẩn sạch dữ liệu hồ sơ.<br>- **`M1` Đầu vào sai**: gửi SĐT sai `"abc"`/`"123"` trả `400 PROFILE_PHONE_INVALID` (giữ nguyên SĐT cũ, **tuyệt đối không biến thành `null` xóa SĐT**); tên rỗng chỉ toàn khoảng trắng `"   "` trả `400 PROFILE_NAME_INVALID` trước khi ghi; gửi `'0908123890'` khi DB đang lưu `'+84908123890'` giữ nguyên không đòi `currentPassword`; chỉ `phoneNumber: null` tường minh + `currentPassword` mới xóa và ngừng đăng nhập `A-03`.<br>- **`M1` Ngày sinh & Múi giờ**: kiểm năm `< 1900` hợp lệ (không bị cận giả, cả năm `0050-02-28` và năm nhuận `1896-02-29` vs sai `1900-02-29`), kiểm trước & sau `00:00` ngày lịch `Asia/Ho_Chi_Minh` (`16:59:59Z` vs `17:00:01Z`) trên 2 thiết bị lệch múi giờ; `expectedVersion` cũ trả `409` kèm `latestProfile`. | `SC-001`, `SC-005` (`100%`) |
| **K2 — Đổi mật khẩu, `M2`/`N8`, `R3` Compromised, Nối & Tuần tự hóa Web MFA `N1`/`R1`, `R6` `AUD-03` & Thế hệ `A-05` `N7` *(Đợt 1 Web + Identity — ca thuần store/harness tách rõ khỏi trình duyệt/Postgres thật)* ** | - **`M2` & `N8` Legacy `NFKC` & Ưu tiên nhánh**: *(hợp đồng UI/helper + runtime Identity)* (1) tài khoản `legacy-v1-scrypt-nfkc` chưa lộ nhập `ABCDEF` hoặc `ＡＢＣＤＥＦ` → `409 PASSWORD_UNCHANGED`; (2) đã lộ nhập `ABCDEF` hoặc `ＡＢＣＤＥＦ` → `422 COMPROMISED_PASSWORD_REUSE`; (3) mật khẩu mới ngắn thực sự khác (`Short123`) bị chặn ở UI (`TOO_SHORT`) / Identity (`422`), giữ nguyên NFC không gửi NFKC; (4) blocklist `503` giữ nguyên cờ lộ.<br>- **`R3` Cho phép Đổi mật khẩu khi `password_compromised_at` đang bật (giữ hồi quy)**: *(chờ runtime Identity+PG)* `ACTIVE` + `password_compromised_at IS NOT NULL` + phiên + `re-auth` hợp lệ → đổi MK thành công (`200`), xóa `password_compromised_at = NULL`, tăng `credential_version`/`session_epoch`, thu hồi phiên (`C1`); mọi ca lỗi giữ nguyên hash & cờ lộ.<br>- **`N1`, `R1` & `H1` Web Caller MFA, Tuần tự hóa `AUTH_LOCK_NAME` & Cookie `__Host-auth.mfa_recovery`**: *(mức hợp đồng/harness: `applyWebSignInStepResult`, `evaluateWebMfaLockEntry`, `applyWebVerifyMfaResult`, `reconcileWebMfaUncertainOutcome`; mức **E2E trình duyệt thật + Playwright + BFF/Postgres**: Web Locks liên tab, cookie thực tế + `get-session` + broadcast/redirect)* (1) bước 1 từ `LoginView.tsx` qua BFF trả `ApiSignInResponseSchema` (`200 MFA_REQUIRED`, `0` proof JSON/URL/cache/log) + `Set-Cookie: __Host-auth.mfa_recovery` (`Secure; HttpOnly; Path=/; SameSite=Lax`, 0 `Domain`), **`status !== 'authenticated'`, `0` `SIGNED_IN`, `0` `router.replace`, nhả ngay `AUTH_LOCK_NAME` khi chờ nhập mã**, `0` dòng `sessions`; (2) **2 tab với tín hiệu `BroadcastChannel`/storage đến muộn**: tab A chuẩn bị `VERIFY`/`RECOVER_SESSION` tranh với tab B vừa `sign-in` user khác / `logoutCurrent` / `POST /profile/password` — cùng `AUTH_LOCK_NAME`, tab A kiểm lại `cinora.auth.coord.v1` + `pendingMfa` trước khi gửi HTTP nên **hủy gửi an toàn, 0 ghi đè cookie, đồng bộ qua `getSession()`**; (3) **`VERIFY` & `RECOVER_SESSION` sau timeout/abort**: vẫn giữ `AUTH_LOCK_NAME` khi kiểm cookie `getSession()` (`reconcileWebMfaUncertainOutcome`) — có phiên thì chốt `authenticated` + broadcast + redirect đúng SID cũ (`<= 90s`, `0` SID mới, **`0` tiêu thụ lại mã dự phòng**), thiếu Web Locks ở chế độ `strictWebLocks` fail-closed `503`, và giữ ca `006` không MFA; (4) thiếu/sai cookie `__Host-`, hết trần `90s`, 2 challenge tranh 1 mã, lỗi `INSERT sessions` rollback, challenge `'PENDING'` hết hạn sau Đổi/Đặt lại MK.<br>- **`R6` `AUD-03` 3 nhánh trên Đổi MK & MFA/Reauth**: *(chờ runtime Identity+PG)* *(1)* tắt collector + DB bền → bù đúng 1 event/tuổi gốc; *(2)* lỗi nguồn audit → `503` rollback toàn phần; *(3)* `SAVEPOINT audit_denial` giữ mã từ chối + bộ đếm khi outer TX còn sống + `audit_denial_evidence_gap`.<br>- **`N7` / `SP-04` & `008`**: đủ 4 ca `SP-04`, 2 ca cùng timestamp `t0`, vô hiệu `NULL` cũ, timeout `FR-016`. | `SC-002`, `SC-004` (`100%`) |
| **K3 — Đổi Email 2 OTP, `C1`, `H2–H5`, `N2–N3`, `N5–N6`, `R2a/R2b`, `R4a/R4b` & `M3` *(Đợt 1 Web + Identity + Harness / Cổng A-02 — tách rõ hợp đồng/harness vs runtime PG/Worker/BFF)* ** | - **`C1`**: *(chờ runtime Identity+PG)* Tài khoản 1 (`A` + `B`) `commit` → giữ `A`, xóa `B` (`1` `SESSION_SID_REVOKED`), Tài khoản 2 nguyên vẹn.<br>- **`H2`, `N6`, `R4a` & `R4b` Chặn Snapshot Hết TTL Mọi Revision & Projection `(userId, sessionId)`**: *(hợp đồng/harness: reducer trong `profile-password.contract.ts`; 1-SQL `READ COMMITTED` + `clock_timestamp()` `observed_at` + UI đa tab ở runtime)* (1) **đỏ → xanh gốc `R4a`**: 2 `GET` cùng `capturedMutationGen` (`null rev 0` trước, `Y rev 1` sau → giữ `Y`); (2) **cặp probe `R4a` mới**: **`(a)` snapshot `Y` có revision mới hơn (`rev 1`) tới ĐÚNG `expiresAt` → `0` mở panel** (`STALE_EXPIRED_SNAPSHOT`) và **`(b)` snapshot `null` sau hạn áp trước khi thấy `Y`, sau đó `Y` cũ cùng `rev 1` tới (dù 0 truyền `nowMs` hay đồng hồ cục bộ lùi) → bị chặn bằng `observedAt` đơn điệu, `0` mở lại panel và `0` đầu độc `terminalRequestIds`**; (3) **biên `expiresAt - 1ms` (mở) / `expiresAt` (chặn) / `expiresAt + 1ms` (chặn)** áp dụng đồng nhất trên cả `initiate`, `verify-otp`, `/profile`, `/current`; (4) đủ 2 thứ tự trả lời & gửi `/profile` + `/current`, mutation xen giữa, mất ACK rồi sync lại, phản hồi `A` đến muộn sau chuyển `B`, `EQUAL_REVISION_NOT_EXPIRED`, replay `initiate(Y v1)` lên `Y v3`, cấm hồi sinh sau `cancel`/`commit`; (5) **`R4b`**: chỉ `1` `emailChangeRevision` + `observedAt` ngoài payload, `ProfileErrorResponse` 0 `requestId`, `B` đọc nhận `null` + `rev B`, chuyển yêu cầu qua phiên khóa `sessions.id ASC`.<br>- **`H3`, `H4-A` (`p95 ≤ 50 ms`) & `N5`**: *(chờ runtime PG)* RNG khác giá trị, ledger bền `0` `CASCADE`, `H4-A` `429` trung tính khi chỉ `NEW` đầy (`0` tra `users` trước `commit`), chênh lệch thời gian phản hồi **`p95 ≤ 50 ms`** giữa hai nhánh cùng trạng thái quota (`4B`), `status_epoch`, và job dọn `SKIP LOCKED` bảng quota ledger khi `retention_expires_at <= clock_timestamp()` (`>= 24h`, cấm xóa `< 15m` — `AN-07`).<br>- **`N2`, `R2a` & `R2b` Đếm Fake Provider Trước Gửi (`<= 5`), `authorize-send`, Draft `A-02` Webhook & Classifier → Lịch**: *(Đợt 1 cô lập dùng **`NotificationClaimCheckV2Harness`** tại `packages/test-harness/` theo `2A`; sau gộp `A-02` chạy trực tiếp trên `services/notification-service/`)* (1) **`R2a` đếm số lần gọi fake provider & ngân sách đơn điệu**: `granted` tới trước hạn (timeout `<= budget` thành công), **đúng biên hết hạn (`effectiveRemainingMs <= 0`) → `0` gọi**, **sau hạn lease → `0` gọi & `LEASE_LOST_RECOVERY`**, **sau OTP/claim TTL → `0` gọi & 0 gia hạn TTL**, **mất lease cục bộ trước HTTP → `0` gọi**, **worker tạm dừng sau nhận grant → `0` gọi**, **trễ ở lượt `5` → `0` gọi & dừng tại trần `5`**, giữ ca mất ACK `authorize-send` (`alreadyDispatched: true`, `0` gọi lần 2), takeover trước/sau mốc, bất biến `idempotency_key` & payload OTP, `concurrent_idempotent_requests` (`UNKNOWN_OUTCOME`), và đối chiếu webhook qua **`provider_message_id` / thẻ `cinora_dispatch_intent` (`A-02` draft)** — chưa liên kết giữ `UNKNOWN_OUTCOME`, 0 suy từ thiếu webhook hay GET `idempotency_key`; (2) **`R2b` Classifier → Chọn lịch (0 gọi sớm, 0 lượt 6, 0 hủy nhầm job v2)**: `LEASE_ALREADY_HELD`/`LEASE_STILL_ACTIVE` giữ `leaseExpiresAt` (`WAIT_LEASE_EXPIRY`), `RETRY_BACKOFF_NOT_ELIGIBLE` giữ `retryEligibleAt` + `nextAttemptNumber`, `TURN_DISPATCH_ALREADY_STARTED` (`k < 5`) giữ `retryEligibleAt` + `nextAttemptNumber` (`WAIT_RETRY_BACKOFF`), **`TURN_DISPATCH_CAP_REACHED_UNCONFIRMED` (`k = 5`) dừng đối soát thụ động (`WAIT_PASSIVE_WEBHOOK_AT_CAP`)**, `STALE_WORKER_LEASE` dừng worker cũ, metadata `v2` thiếu/hỏng đi đường **`INVALID_V2_ERROR_METADATA` (`PARK_SAFE_METADATA_ERROR`)**, `release -> REPLAY_LEASE`, `W1 release -> W2 take over -> W3` trước hạn (`409 LEASE_STILL_ACTIVE`), ACK lặp, strict schema theo action, và giữ `A-02 v1 409 -> CANCEL`.<br>- **`N3` & `M3`**: `v1` `A-02` vs `v2` OTP/`BR-33`, `23505` savepoint. | `SC-003`, `SC-005` (`100%`) |
| **K4 — `PATCH`, Body `N9`, `M4`, `R5` CDC WAL-only Provenance (`HeaderFrom$Value`) / Đổi Anchor & `R6` `AUD-03` *(Đợt 1 Web + Identity + `CoreRevocationSyncHarness`)* ** | - **`N9` & `M4`**: *(contract + BFF/server runtime)* đo JSON `327_680` B đạt vs `327_681` B `413`; `PATCH /api/profile` CSRF/Origin/query.<br>- **`N4`, `H7` & `R5` CDC WAL-only Heartbeat & 4 Cổng `HEALTHY`**: *(chạy mức hợp đồng/harness trên `decodeRevocationKafkaProvenance`, `parseRevocationKafkaMessage`, `rotateRevocationActivationEpoch`, `mergeMonotonicSourceHeartbeat`, `evaluateRevocationHeartbeatHealth`; Debezium/Kafka Connect `HeaderFrom$Value` → `EventRouter`/PostgreSQL `pgoutput` thật kiểm ở runtime tích hợp)* (1) giữ nguyên `identity_outbox_pub` + slot `debezium_identity_outbox_slot` (`A-02`); (2) **kiểm provenance trong harness**: giả lập message Kafka kèm/thiếu header `x-cdc-op` & topic — **thiếu metadata/anchor, sai topic, hoặc snapshot `x-cdc-op: r` còn tươi (`<= 15s`) → giữ `DEGRADED_SYNCING`** (tuyệt đối 0 gắn `WAL` mặc định); (3) **đổi anchor / nguồn / reseed**: mẫu WAL cũ `< 15s` phát trước anchor mới hoặc khác `activationEpoch` → **`rotateRevocationActivationEpoch` & đánh giá định kỳ `evaluateRevocationHeartbeatHealth` giữ `DEGRADED_SYNCING`** cho tới khi nhận heartbeat **WAL (`x-cdc-op: c`) mới `>= anchorMs`** & đủ 4 cổng `008` mới chuyển `HEALTHY`; (4) giữ biên **`15_000ms` (khỏe) vs `15_001ms` (trễ `DEGRADED_SYNCING`)** và quy tắc đồng hồ từ chối timestamp sai/`> 300s` tương lai mà **0 làm hỏng mẫu đang giữ**; (5) `/since` bỏ heartbeat, dọn heartbeat `revocation_seq IS NULL` không xóa dòng chưa ACK, `410` reseed & ACK 4 lỗi; kèm `node --test infra/debezium/revocation-connector.test.mjs` (`AN-06`).<br>- **`R6` `AUD-03` 3 nhánh** cho `verify-otp` thành công, `cancel`, `PATCH /profile`, `initiate`, `commit`, `23505` + kiểm dọn `audit_outbox_events` `30d` & log chẩn đoán `<= 7d` *(chờ runtime PG, `AN-07`)*. | `SC-004`, `SC-005` (`100%`) |
| **K5 — Giao diện `S27`, `3B` Pydantic Parity, Trợ năng Web Bộ tham chiếu A & Đợt 2 Mobile *(Tách Đợt 1 vs Đợt 2)* ** | - **Đợt 1 Hợp đồng & Web**: `npm run test:contracts`, **`uv run datamodel-codegen --input ... --input-file-type jsonschema --output-model-type pydantic_v2.BaseModel --keep-model-order --use-annotated --use-standard-collections --target-python-version 3.13` + `uv run pytest` (`3B`)**, `npm test` (`apps/customer-web` gồm `profile-security-and-routes.test.ts` trong `test:node` & `auth-profile.test.tsx` `1A`), `npm run typecheck`, `npm run build`, `npm run test:e2e -- e2e/profile-a11y-and-mfa.e2e.spec.ts` + `@axe-core/playwright` (`wcag2a..wcag22aa`) chạy **2 phép kiểm tách biệt `320 CSS px` và `200%` zoom**, chạm `>= 44×44 CSS px`, tương phản `>= 4.5:1` (0 chữ `#DA291C` trên `#181818`), dán 6 số OTP, Escape trả focus modal, Narrator Edge / Chrome / iPhone Safari VoiceOver.<br>- **Đợt 2 Mobile**: Native iOS thật (`iPhone 11 Pro Max` + VoiceOver `44×44 pt`) và Android Emulator (`TalkBack` `48×48 dp`, công bố khoảng trống máy thật `NFR-PERF-02`), ma trận thoát Mail / Back / offline / đổi A→B / `B-07`. | `SC-006` (`100%`), `ADR-0014` |
