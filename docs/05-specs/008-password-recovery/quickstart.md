# Quickstart & Validation Guide: A-05 — Khôi phục mật khẩu (`v0.4.1`)

**Feature**: `008-password-recovery`  
**Date**: 2026-11-30  
**Status**: Phase 1 Design + Wave 1 Verified (đồng bộ **`spec v0.4.0` + vá `v0.4.1`** `R1–R11` & `Low` — **Wave 1 `T001`–`T017`, `T019`–`T044` + mẫu HTML OTP `otp-email-template.ts` đã triển khai, chạy test cục bộ và smoke test gửi Resend live ở `dev` trên nhánh `chore/sakuga-motion-alignment`**; còn mở `T018` Figma `S31`, `T045`–`T046` Gate 1 bị chặn bởi `R5`, và `T047`–`T054` Wave 2 Mobile / `k6` CLI / webhook Svix công khai `prd`)  
**Authority**: Kế thừa [spec.md](spec.md) `v0.4.0`, [plan.md](plan.md), [data-model.md](data-model.md), [contracts/](contracts/endpoints.md) và [research.md](research.md).

> **Minh bạch hiện trạng (`R1`, `R5`, `R11`, `Low`)**: Tính đến sau Wave 1 trên nhánh `chore/sakuga-motion-alignment`: đã triển khai và chạy cục bộ `T001`–`T017`, `T019`–`T044` (Contracts + Python `pytest`, `node:http` Identity Testcontainers, Notification Claim Check/Svix Testcontainers & mẫu HTML/text OTP Ferrari Dark Cinema `otp-email-template.ts`, Cinema Core revocation sync/races, `edge-signer`, Customer Web Vitest/Playwright a11y, Sakuga & security + deadlock chaos) **và đã smoke test gửi email OTP live qua API Resend (`RESEND_API_KEY`) trong Docker Compose `dev`**. **Còn mở/chưa kiểm chứng thực tế:** `T018` (Figma `S31` tạm miễn Gate 1), **3 handler đặt vé thật của Cinema Core (`R5`) để đóng `T045`–`T046` Gate 1**, **Wave 2 Customer Mobile (`T047`–`T054`, chặn bởi Gate 1 + `Mobile API Gateway` `R11`)**, đối soát webhook **Svix trên domain `prd` công khai**, chạy CLI `k6` cho `scripts/perf/recovery-timing-equivalence.k6.js` và đọc màn hình thủ công Narrator/VoiceOver/TalkBack. (Mục hướng dẫn bên dưới giữ nguyên tham chiếu thiết kế Kịch bản 1–8.)

---

## 1. Điều kiện tiên quyết và môi trường kiểm thử cô lập

Với checkout chứa A-02, Identity giữ nguyên các migration `0004`–`0006` của A-02 rồi thêm `0007_password_recovery_foundation.sql`. Khi chạy các ca dưới đây, dùng `password_recovery_claim_check_payloads` và `password_recovery_audit_outbox_events` cho A-05. Hai bảng cùng chức năng của A-02 giữ tên hiện hữu.

### 1.1. Lệnh kiểm chứng chạy được ngay trong worktree tài liệu (khớp `.github/workflows/ci.yml`)

```powershell
# Đồng bộ 100% quy trình CI (.github/workflows/ci.yml): dừng ngay nếu bất kỳ bước nào lỗi
# và chỉ dọn đúng thư mục tạm duy nhất do lượt chạy này tạo ra.
# (Trên môi trường Windows chỉ có Windows PowerShell, thay `pwsh` bằng `powershell`.)
$ErrorActionPreference = 'Stop'
$tmpKit = Join-Path ([IO.Path]::GetTempPath()) ("agentic-repo-kit-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpKit | Out-Null

try {
    # 1. Xuất bộ script từ commit kit đã pin bằng git archive vào thư mục tạm duy nhất
    $archiveTar = Join-Path $tmpKit 'kit.tar'
    git -C 'C:\Developer\Projects\agentic-repo-kit-reference' archive --format=tar --output=$archiveTar 0ac239c5719db315869e522d80d57b63212caf3e
    if ($LASTEXITCODE -ne 0) { throw 'git archive failed' }
    tar -xf $archiveTar -C $tmpKit
    if ($LASTEXITCODE -ne 0) { throw 'tar extract failed' }

    # 2. apply --check -> apply
    git -C $tmpKit apply --check "$PWD\.github\patches\check-kit-speckit.patch"
    if ($LASTEXITCODE -ne 0) { throw 'git apply --check failed' }
    git -C $tmpKit apply "$PWD\.github\patches\check-kit-speckit.patch"
    if ($LASTEXITCODE -ne 0) { throw 'git apply failed' }

    # 3. Chạy compatibility suite -> scanner (dừng ngay khi có lỗi)
    powershell -NoProfile -ExecutionPolicy Bypass -File '.github\scripts\test-kit-compatibility.ps1' -KitScript (Join-Path $tmpKit 'scripts\check-kit.ps1')
    if ($LASTEXITCODE -ne 0) { throw 'test-kit-compatibility failed' }
    powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $tmpKit 'scripts\check-kit.ps1') -TargetPath .
    if ($LASTEXITCODE -ne 0) { throw "check-kit failed ($LASTEXITCODE)" }
}
finally {
    if (Test-Path -LiteralPath $tmpKit) { Remove-Item -Recurse -Force -LiteralPath $tmpKit }
}

# 4. Kiểm contract standalone & JSON Schema (chạy được ngay bằng Node + TypeScript + Python của repo chính)
# - tsc --noEmit trên docs/05-specs/008-password-recovery/contracts/password-recovery.contract.ts
# - node --experimental-strip-types chạy toàn bộ fixture & exportPasswordRecoveryJsonSchemas / exportInternalServiceJsonSchemas

# 5. Benchmark qualification & Suite hồi quy TypeScript, app & kiểm kiểu đầy đủ (SAU khi cấp quyền triển khai)
# - Benchmark T001 Argon2id p=4 vs p=1 (Node >=24.19.0 <25, @node-rs/argon2 2.2.2, m=65536 KiB, t=3):
#   node --experimental-strip-types services/identity-service/scripts/benchmark-argon2id.ts (hoặc Vitest tests/password-hash-benchmark.test.ts) -> lưu bằng chứng vào báo cáo PR / Gate 1
npm test
npm run test:contracts
npm run test:all
npm run typecheck
npm run build
```

### 1.2. Stack kiểm thử cô lập bằng Testcontainers (`ADR-0021`, sau khi cấp quyền triển khai)

Không dùng cơ sở dữ liệu daily, không đụng volume của phiên khác và **không tạo thêm tệp Compose thứ ba** (giữ nguyên hai tệp `docker-compose.dev.yml` và `docker-compose.prod.yml` tại `main` `a660147`); mỗi đợt chạy test dùng **Testcontainers Node/Python (`ADR-0021`)** cô lập toàn phần, xuất phát từ mã nền `006` tại commit tích hợp **`a660147`** (kế thừa từ `b55e189` + PR `#15`–`#18`):

- **Identity DB & `node:http` Runtime (`R3`, `R4`)** (Testcontainers PostgreSQL `wal_level=logical` + entrypoint thật `createIdentityHttpServer`/`startConfiguredIdentityRuntime`, **0 dùng Fastify**): đã chạy **migration tiến từ CẢ bốn mốc `0000_clear_jetstream.sql`, `0001_glorious_black_bolt.sql`, `0002_empty_black_tarantula.sql` (`006`) lẫn `0003_abnormal_mister_fear.sql` (`007`) lên `0007_password_recovery_foundation.sql`**: kiểm tra nguyên vẹn 5 bảng nền `006` cùng hai chỉ mục `users_phone_number_uidx` & `users_phone_number_canonical_uidx`, từ chối `INSERT` `PASSWORD_RESET` có `status = NULL`, kiểm đủ **`otp_hmac_key_id` + `otp_hmac` (64 hex)**, bảng **`password_recovery_verify_intakes`** (`request_id`, `email_hmac`, `canonical_ip_hmac`, `marker_status`, `resolution_outcome`, `UNIQUE(verification_id)` khi chưa giải quyết `R2`), bảng **`password_recovery_reset_grants`**, **`outbox_events` & bộ bảng MFA (`two_factors`, `two_factor_backup_codes`, `two_factor_challenges`) từ `005` (`R3`)**, **`BEFORE UPDATE OF email ON users` trigger tăng `email_version` đúng 1 lần mỗi đổi email (`E1 → E2 → E1`)**, **giao dịch SQL thật** cho phát hành OTP, `confirm`, thu hồi phiên, bảo toàn/hết hạn MFA và đổi email, cộng kiểm `node:http server.ts:128–138` chặn query `400` trên mọi tuyến OTP (chỉ mở `afterSeq`/`limit` trên `/internal/revocations/since`).
- **Notification DB** (Testcontainers PostgreSQL cô lập): `email_dispatch_intents` (`UNIQUE(source_event_id)`, `intent_ref_tag`, **`payload_mac_version` (`'hmac-sha256-v1'`), `payload_mac_key_id`, `payload_mac`**, `delivery_outcome`, trạng thái `FAILED_INVARIANT_MISMATCH`), `email_delivery_attempts` (`attempt_number`, `attempt_ref_tag`, `provider_message_id`, `worker_epoch`, `status`), `email_webhook_events` (`svix_id`, `attempt_id` nullable), mẫu HTML/text OTP Ferrari Dark Cinema (`otp-email-template.ts` / `tests/otp-email-template.test.ts`) + mock HTTP sink / `dev-mailbox` & smoke test Resend `dev`.
- **Cinema Core DB** (Testcontainers PostgreSQL): `core_identity_revocations`, `core_identity_session_revocations` (`session_id`, `user_id`, `last_revocation_seq`, `revoked_at`, `retain_until`), `core_applied_revocation_seqs`, `core_revocation_sync_state` (`last_acked_to_identity_seq`), `seat_holds`, `orders`, `payments`.
- **Redis Testcontainer**, **Kafka KRaft Testcontainer**, **Debezium Connect Testcontainer** (`services/identity-service/config/debezium-outbox-connector.json`) với topics `identity.security-email` và `identity.session-revoked`.
- **Caddy + Internal Edge Signer Test Harness**: cấu hình sát production theo `infra/caddy/Caddyfile` → Edge Signer → Next.js Web BFF (`EDGE_PROXY_HMAC_SECRET`).
- **Fixtures tài khoản bắt buộc**:
  1. **`CUSTOMER_ACTIVE`**: tài khoản khách (`ACT-CUSTOMER`), `emailVerified = true`, **không bật MFA** (`NFR-SEC-01 §9.14.2, §9.14.6`), mở sẵn **2 phiên Web/HTTP (`Browser 1 / Cookie_A1` & `Browser 2 / Cookie_A2`) gắn 2 dòng `sessions` thật trên DB** cho Gate 1 (Mobile SDK/MMKV kiểm riêng ở Đợt 2),
  2. **`OPERATIONAL_MFA`**: vai trò vận hành (`CINEMA_MANAGER` / `TICKET_SCANNER` theo `§9.14.2–3, §9.14.6`), bật `two_factors (verified = true)`, `two_factor_backup_codes` chưa dùng và 1 `two_factor_challenges (status = 'PENDING')`,
  3. **`UNVERIFIED_ACTIVE`**: `ACTIVE` + `emailVerified = false` (dùng PHC trần `$argon2id$v=19$...` từ `A-01` để kiểm tương thích `A-03` và kiểm Core chặn giữ ghế/mua vé theo `Q3`),
  4. **`PENDING_CLOSURE`**: đang chờ xóa theo `BR-38` còn vé cũ (Core cho đọc/hủy hold cũ nhưng chặn tạo hold/order mới `403 ACCOUNT_ACTION_RESTRICTED`),
  5. **`LOCKED`**: khóa bảo mật theo `Q4`,
  6. **`DELETED`**: đã đóng hoàn toàn,
  7. **`COMPROMISED_PWD`**: `accounts.password_compromised_at IS NOT NULL` (`PWD-005`),
  8. **`ACCOUNT_B_ACTIVE`**: tài khoản khách B đang đăng nhập song song khi chạy reset A,
  9. **`CTRL_ACTIVE`**: tài khoản đối chứng ngoài phạm vi `A-05`.
- Biến môi trường test cần cô lập: `NODE_ENV=test`, `ENABLE_TEST_IP_OVERRIDE=true`, **`PASSWORD_RECOVERY_OTP_HMAC_KEY`** ($\ge 32$ bytes, 0 lưu DB), **`NOTIFICATION_PAYLOAD_MAC_KEYS`** (`H2`, keyring nhiều phiên bản `kid` ngoài DB, `NOTIFICATION_MAC_KEY_MIN_RETENTION_MINUTES=120`), **`EDGE_PROXY_HMAC_SECRET`**, `TRUSTED_EDGE_PROXY_CIDRS`, `EDGE_SIGNER_ALLOWED_PEER_CIDRS`, `INTERNAL_SERVICE_KEY` $\ge 32$ ký tự, `CLAIM_CHECK_ENCRYPTION_KEY`, `CLAIM_CHECK_RETENTION_AFTER_EXPIRY_MINUTES=60`, dataset `PWD-004` đúng checksum `E30E15FA...` và `vietnamese-common-passwords.txt`.

---

## 2. Ma trận Kịch bản Kiểm chứng End-to-End (`SC-001`…`SC-008`)

### Kịch bản 1 — Hành trình OTP 3 Bước Hợp lệ, Kháng Lộ DB Snapshot, Cô lập B, Race `006` & Căn cứ MFA (`SC-001`, `SC-004`, `SC-005`)

1. **Bước 1 (`POST /request`) & Bảo vệ ngoại tuyến `otp_hmac` (`Finding #6`)**:
   - Với `CUSTOMER_ACTIVE` (đang giữ **2 phiên Web/HTTP thật `Cookie_A1` & `Cookie_A2`** gắn 2 dòng `sessions` thật): gọi `POST /api/auth/forgot-password/request` với `"  User.Test@Example.com "` (`0 Set-Cookie`, `HTTP 200`).
   - Kiểm `verifications`: `identifier = 'pwd-reset:' || user_id`, `value = otp_hmac` (64 hex), `purpose = 'PASSWORD_RESET'`, `attempt_count = 0`, `max_attempts = 5`, `target_email` chuẩn hóa, `target_email_version`, `expires_at = issued_at + 15m`; `outbox_events` có `SECURITY_EMAIL_DISPATCH_REQUESTED` (**0 email, 0 OTP thô**).
   - Xác nhận Notification nhận Claim Check chứa OTP 6 chữ số (test bắt buộc trường hợp **số `0` ở đầu** như `"012345"`) gửi qua hộp thư test (**không có link `?token=`**).
   - **Kiểm kháng dò ngoại tuyến trên DB snapshot**: Dùng bản snapshot bảng `verifications` không có `PASSWORD_RECOVERY_OTP_HMAC_KEY`, thử đối chiếu toàn bộ không gian $10^6$ chuỗi (`000000`–`999999`) với `SHA-256(otp)` hoặc HMAC khóa khác → 0 khớp `otp_hmac`.
2. **Bước 2 (`POST /verify-otp`) — Tiêu thụ OTP, Cấp `resetGrantToken` 5m & Bảo toàn Phiên Cũ (`FR-012`)**:
   - Nhập `"012345"` tại Bước 2 (cả trường hợp mở email OTP từ thiết bị khác): `POST /api/auth/forgot-password/verify-otp` trả `HTTP 200` (**0 `Set-Cookie`**) gồm `{ success: true, verified: true, resetGrantToken, grantExpiresAt }` (`grantExpiresAt = issued_at + 5m`, không lộ email/userId).
   - Kiểm trạng thái ngay sau Bước 2 (`FR-012`): `verifications.status = 'CONSUMED'`, `password_recovery_claim_check_payloads.status = 'REVOKED'`, `encrypted_payload = NULL`, `password_recovery_reset_grants.status = 'ACTIVE'` (`UNIQUE(otp_verification_id)`), `password_recovery_audit_outbox_events` có `PASSWORD_RESET_OTP_VERIFIED`; **ĐỒNG THỜI mật khẩu cũ, `password_compromised_at`, MFA và cả 2 phiên `Cookie_A1`/`Cookie_A2` vẫn còn hiệu lực hoàn toàn trước Bước 3**.
   - Gửi lại `POST /verify-otp` lần 2 với `"012345"` trên OTP vừa `CONSUMED` → bị chặn `400 INVALID_OR_EXPIRED_OTP`, không bao giờ sinh `resetGrantToken` thứ hai (`UNIQUE(otp_verification_id)`).
3. **Bước 3 (`POST /confirm`) — Cô lập B & Cache Fence `006` (`H3`, `T045` Web + `T051` Mobile)**:
   - Giữ `resetGrantToken` chỉ trong RAM component Bước 3; gửi `POST /api/auth/forgot-password/confirm` trên **toàn bộ các nhánh BFF & Cache Fence `006`** (**`0 Set-Cookie` / `0 Max-Age=0`**, dùng `AuthSnapshot.session.id`, `WebSessionStoreState.generation`, chia sẻ khóa **`AUTH_LOCK_NAME`** giữa `signIn`/`logout-current`/`refresh`/Fence, chỉ đọc thuần **`authClient.getSession()` (`no-store`)**, không gọi `store.refresh()` trong fence):
     - *Nhánh A (`Cookie_A1` & thu hồi đa phiên `Cookie_A2`)*: Identity chạy `DELETE FROM sessions WHERE user_id = $userA RETURNING id, token`, trả nội bộ **`revokedClientSessionMatched: true`** → `resolveRecoveryBffSuccessDispatch` ánh xạ tường minh thành **`currentClientSessionInvalidated: true`** (`0` rò `revokedClientSessionMatched` ra response public); `Browser 2 (Cookie_A2)` bị `401`; `Browser 1` đọc `authClient.getSession()` (`UNAUTHENTICATED`) → dọn `scopedCache(userA)` & về trạng thái chưa đăng nhập.
     - *Nhánh B1 (`B` đang đăng nhập)* & *Nhánh B2 (`COOKIE_B_INVALID`)*: Identity trả `revokedClientSessionMatched: false` → `currentClientSessionInvalidated: false`, giữ nguyên 100% Cookie/UI/`scopedCache(B)`.
     - *Nhánh B0 (Upstream `200` thiếu `revokedClientSessionMatched`)*: BFF fail-safe **`500 INTERNAL_ERROR`** (chống tin cậy mù).
     - *Nhánh B3a (`get-session` in-flight lúc B đăng nhập gen 2)*, *Nhánh B3b (`confirm` in-flight lúc B đăng nhập gen 2)*, *Nhánh B3c (`A_new` đăng nhập trước khi fence hoàn tất)*, **VÀ *Nhánh B3d (Cửa sổ `[getSession(), cleanup)` lúc B HOẶC phiên mới cùng chủ thể `A_new` với `SID_A2` mới đăng nhập ngay sau khi `getSession()` đã trả `UNAUTHENTICATED` và trước lúc dọn)***: khóa dùng chung `AUTH_LOCK_NAME` (`ForgotPasswordWizardView.tsx → session-cache-fence.ts`) hoặc guard 2 pha phát hiện lệch `(generation, subject, sid)` → **hủy bỏ thao tác dọn hoàn toàn, bảo toàn 100% phiên/cache của `B` và `A_new` (`SID_A2`)**.
     - *Nhánh B4 (Thiếu `navigator.locks` + fixture `A-03` HTTP cho `B` & `A_new` — `R6`)*: Tạo phiên `B` hoặc phiên cùng chủ thể `A_new` (`SID_A2`) bằng `BrowserContext.request` (`POST /api/auth/sign-in/identifier` hoặc `POST /api/auth/sign-in/email`, do `strictWebLocks` `006` chặn UI `signIn()`), xác nhận `BroadcastChannel` chỉ gợi ý; khi thiếu Web Locks chỉ khóa/dọn dữ liệu phân vùng theo cặp **`(confirmSendSubject, confirmSendSid)` cũ**, **HOÃN (`DEFER`) xóa hủy dữ liệu cấp tài khoản không tách `SID`** và tái kiểm `(generation, subject, sid)` ngay trước khi xóa (`0` lật UI toàn cục across `A`, `B3a–d`, bảo toàn `A_new` & `B`).
     - *Nhánh B5 (`503 AUTH_UNAVAILABLE` / timeout `get-session`)*: tách riêng sang trạng thái chờ xác minh / khóa phần UI nghi vấn, **không** coi là `UNAUTHENTICATED` và không xóa `B` / `A_new`.
   - Kiểm DB sau Bước 3: `accounts.password_hash = 'pwd2-nfc:...'`, `password_compromised_at = NULL`, `password_recovery_reset_grants.status = 'CONSUMED'`, `sessions(userA)` còn `0` dòng, `users.session_epoch` `+1`, `password_recovery_audit_outbox_events` có `PASSWORD_RESET_COMPLETED`.
4. **Chặn race mật khẩu cũ `A-03` (`FOR SHARE`) & Quyết định quyền Core nối vào 3 Handler (`H4`, `R5` Dependency)**:
   - Đóng băng `A-03` ngay sau verify Argon2id → chạy xong `confirm` Bước 3 → thả `A-03` chạy tx khóa `users FOR SHARE → accounts FOR SHARE` → phát hiện lệch `session_epoch`/`password_hash` → rollback `401`.
   - *(Lưu ý `R5`: `T025`/`T027` kiểm `session-freshness.guard.ts` + Core schema & harness pre-handler; kiểm 3 đường gọi handler thật tại **Gate 1 `T045` phụ thuộc gói handler `createHoldHandler`, `createOrderHandler`, `createPaymentIntentHandler` từ Cinema Core**)*:
     - Gắn trực tiếp ở đầu 3 handler + shared `pg_advisory_xact_lock(user_id)` trong tx ghi (`seat_holds`/`orders`/`payment_attempts`): chỉ `HTTP 200 + ALLOWED` khớp `(action, sub, sid, authorizedSessionEpoch === claims.sessionEpoch)` mới cho qua (`0` fallback claim cũ; sai ngữ cảnh/cặp → `503 AUTH_VERIFICATION_DEGRADED` TRƯỚC `403 owner`); kiểm 2 thứ tự tranh chấp lock ghi Core vs thu hồi.
   - Kiểm thứ tự ưu tiên Core **`401 claim sai → 401 thu hồi → 503 thiếu căn cứ / lệch ngữ cảnh / mất Identity → 403 owner / status / email`** trên trường hợp **sai `owner`**:
     - `wrong owner` khi Core `DEGRADED_SYNCING` hoặc `authorize-core-action` lỗi `503`/timeout/sai schema/`mTLS`/sai ngữ cảnh → **`503 AUTH_VERIFICATION_DEGRADED`** (không `403`).
     - `wrong owner` khi phiên đã thu hồi tại Core/Identity hoặc `sessionEpoch > users.session_epoch` → **`401 SESSION_REVOKED`** / **`401 INVALID_AUTH_CLAIM`** (không `403`).
   - Kiểm `issue-core-assertion` lúc `ACTIVE`, đổi user sang `PENDING_CLOSURE` trước khi Core gọi `authorize-core-action` (thỏa 3: `mTLS + Key + CIDR`) → Core chặn **`403 ACCOUNT_ACTION_RESTRICTED`** trên `CREATE_HOLD`/`CREATE_ORDER`/`CREATE_PAYMENT_INTENT`.
   - `UNVERIFIED_ACTIVE` (`Q3`): đổi mật khẩu thành công, `email_verified` giữ nguyên `false`, Core từ chối `403 EMAIL_VERIFICATION_REQUIRED`.
   - `OPERATIONAL_MFA`: `two_factors (verified = true)` & `two_factor_backup_codes` giữ nguyên 100%, `two_factor_challenges` `PENDING` → `'EXPIRED'`, Better Auth `twoFactor()` yêu cầu đủ TOTP/backup code khi đăng nhập lại.

### Kịch bản 2 — Anti-enumeration Bước 1 & Bước 2, Hạn mức Xuyên lượt & Timing Equivalence (`SC-002`, `Findings #1, #2`)

1. **Bước 1 (`POST /request` & `POST /resend`)**:
   - 6 nhánh tài khoản (`CUSTOMER_ACTIVE`, `UNVERIFIED_ACTIVE`, `PENDING_CLOSURE`, `LOCKED`, `DELETED`, không tồn tại) × 2 trạng thái Notification đều trả `HTTP 200 OK`, cùng 3 trường cố định, `cooldownSeconds = 60`; gọi lại trong `60s` trên cả nhánh tồn tại và chưa tồn tại đều trả `429 RATE_LIMIT_EXCEEDED` + `Retry-After`.
   - *Mốc Tiếp nhận Chung Pha A vs Lỗi Pha B*: 5 ca lỗi trước Pha A (tắt Redis `503`, PG read-only, lỗi `CLAIM_CHECK_ENCRYPTION_KEY`, `REVOKE INSERT` trên `password_recovery_intake_requests`, `REVOKE INSERT` trên `password_recovery_audit_outbox_events`) trả đồng loạt `503`/`500` cho mọi nhánh; lỗi cô lập CHỈ nhắm `NEW.user_id = CUSTOMER_ACTIVE.id` trong Pha B (`Ca 2.3f`) trả `200 OK` đồng nhất, rollback sạch Pha B (`FAILED_TERMINAL`, OTP & grant cũ giữ nguyên không bị `SUPERSEDED` oan).
2. **Bước 2 (`POST /verify-otp`) Anti-enumeration theo cặp, Phong tỏa chu kỳ OTP (`H1`) & Hạn mức Kép (`Findings #1, #2`)**:
   - *Fail-closed Redis & Đếm xuyên lượt / xuyên IP*: Tắt Redis trước `/verify-otp` → trả ngay **`503 SERVICE_UNAVAILABLE`**, `0` động DB/bảng `password_recovery_verify_intakes`. Thử sai OTP liên tục trên **cùng một email qua nhiều lượt phát hành mới (`request`/`resend`), nhiều tab, Web & Mobile và xoay nhiều `X-Test-Client-IP`**: bộ đếm định danh **`10 req / 15m / HMAC(normalizedEmail)`** chặn `429 RATE_LIMIT_EXCEEDED` + `Retry-After` đồng nhất cho **CẢ `CUSTOMER_ACTIVE` LẪN email chưa tồn tại / `LOCKED` / `DELETED`**.
   - *Lỗi thuần định dạng không đốt lượt OTP*: Gửi OTP `"012"` hoặc `"01ab45"` 3 lần liên tiếp -> `400 INVALID_OTP_FORMAT`, kiểm DB thấy `verifications.attempt_count` **vẫn bằng `0`**, nhập đúng `"012345"` ngay sau đó vẫn thành công!
   - *Đối chiếu theo cặp `CUSTOMER_ACTIVE` vs Email không tồn tại qua Ma trận lỗi Bước 2 (`H1`)*:
     - *(a) Trước phân nhánh* (Redis lỗi, thiếu `PASSWORD_RECOVERY_OTP_HMAC_KEY`, lỗi `password_recovery_verify_intakes`): cả hai đều trả **`503 SERVICE_UNAVAILABLE`**, `0` đốt `attempt_count`.
     - *(b) Lỗi ghi `password_recovery_audit_outbox_events (PASSWORD_RESET_REJECTED)`* (`SAVEPOINT audit_denial`): cả hai trả **`400 INVALID_OR_EXPIRED_OTP`**, với `CUSTOMER_ACTIVE` kiểm DB xác nhận **lượt sai `1..5` VÀ thu hồi Claim Check lần thứ 5 (`REVOKED` + `encrypted_payload = NULL`) vẫn được `COMMIT` bảo toàn**.
     - *(c) Dấu bền PostgreSQL (`R2`) & Lỗi cục bộ chỉ chạm dòng OTP thật (`H1`)*: Kiểm đầy đủ chuỗi `Tx A1 ('RECEIVED') → Tx A2 ('PROCESSING_OTP' COMMIT trước khi so OTP) → Tx B ('RESOLVED')`, gồm **5 fixture cô lập bắt buộc của `R2`**:
       1. Yêu cầu OTP **đúng** đồng thời đang chờ khóa trong lúc thao tác ghi **lần sai thứ `5`** gặp lỗi DB (không bị lọt qua nhờ dấu `PROCESSING_OTP`/`QUARANTINED` trên `password_recovery_verify_intakes`);
       2. Lỗi thu hồi **`password_recovery_claim_check_payloads`** ở lần sai thứ `5` (cùng yêu cầu đúng đồng thời / nối tiếp sau đó đều bị chặn);
       3. **Cả hai kết quả mất ACK tại `COMMIT`** của Tx B ghi lượt sai/thu hồi: *(i) DB thực sự `COMMIT`* và *(ii) DB thực sự `ROLLBACK`* — đối soát trên kết nối DB mới đọc theo `request_id` xử lý đúng chu kỳ hoặc chuyển `'REVOKED' 'ATTEMPT_TRACKING_UNCERTAIN'` + Claim Check `NULL`;
       4. **Restart tiến trình Identity Service + cho hết TTL/xóa khóa Redis `ident:otpcycle:quarantined:{verificationId}`**: xác nhận PostgreSQL vẫn giữ dấu phong tỏa, **tuyệt đối không tự mở lại chu kỳ OTP chưa đối soát** cho tới khi DB đối soát hoặc hết hạn `clock_timestamp()`;
       5. Giữ nguyên **ca dương tính `4` lần sai rồi nhập đúng `"012345"` ở lần `5` → `200 OK`**.
       - Đối chiếu status/payload công khai `(a) CUSTOMER_ACTIVE` vs `(b) email không tồn tại`: **GIỮ `H1` MỞ** trong kiểm chứng thiết kế tới khi **PO & Security Lead** chốt cập nhật `FR-003` Row 4 (`400` trung tính + phong tỏa thay cho `503` cục bộ).
     - *(d) Sau khi khớp đúng OTP (`AUD-03` bắt buộc tại nguồn)*: tiêm lỗi `PASSWORD_RESET_OTP_VERIFIED` hoặc lỗi PG → **rollback nguyên tử** (`PENDING`, `0` grant, mật khẩu/MFA/phiên giữ nguyên) và trả `503`.
3. **Đo `k6` Timing cho CẢ Bước 1 & Bước 2 trên toàn bộ 9 nhóm từ chối (`Finding #2`, `M3`)**:
   - Dùng **các pool/cohort email + IP hoàn toàn tách biệt (`disjoint`) được seed sẵn** cho từng nhóm ($N \ge 1000$/nhánh sau warm-up, tải thấp hơn trần `15/15m/IP` & `10/15m/email`) để **loại trừ `429`** và **không làm trôi trạng thái OTP giữa các lần request**:
     - **Bước 1**: so `POST /request` khỏe vs lỗi Notification Pha B vs `POST /resend` (tồn tại vs không tồn tại vs `LOCKED`).
     - **Bước 2 `verify-otp` (`400 INVALID_OR_EXPIRED_OTP`) — Đủ 9 nhóm từ chối**: (1) sai `1..4`, (2) **chuyển tiếp lần sai thứ `5` (`4 → 5 REVOKED`)**, (3) quá hạn `15m`, (4) `CONSUMED`, (5) **`REVOKED` sẵn có**, (6) `SUPERSEDED`, (7) email chưa tồn tại / chưa có OTP, (8) `LOCKED`/`DELETED`/OTP trước lần khóa, (9) **đổi email vòng `E1 → E2 → E1` (`email_version` lệch)**.
   - Cả hai bước đạt $\frac{|p50_A - p50_B|}{\min(p50_A, p50_B)} \le 0.15$, $\frac{|p95_A - p95_B|}{\min(p95_A, p95_B)} \le 0.15$ và Mann-Whitney U / KS ($\alpha = 0.05$).

### Kịch bản 3 — `SUPERSEDED` Tách Bạch (`M3`), `payload_mac` Notification (`H2`) & Webhook/Retry (`M2`, `SC-003`)

1. **Hai fixture tách biệt cho mốc `SUPERSEDED` ở CẢ `request` (Bước 1) VÀ `resend` (Bước 2) (`M3`, `Finding #3`) & Chống trùng OTP deterministic RNG (`R7`)**:
   - *(Fixture 3.1A — Thay thế OTP `PENDING` chưa tiêu thụ)*: Phát hành OTP `P1 (PENDING)` + Claim Check `C1 (ACTIVE)` (chưa có grant). Gọi **`POST /request`** (ca A1) hoặc **`POST /resend`** (ca A2): trong tx phát hành OTP `P2`, `P1 → 'SUPERSEDED'`, `C1 → 'REVOKED' (encrypted_payload = NULL)`, thử `verify-otp` với OTP 1 trả `400 INVALID_OR_EXPIRED_OTP`.
   - *(Fixture 3.1B — Thay thế `grant ACTIVE` mà KHÔNG ghi đè `OTP CONSUMED`)*: Xác thực OTP `P1` để có `P1 (CONSUMED)` + **`grant G1 (ACTIVE)`**. Gọi **`POST /request`** (ca B1) hoặc **`POST /resend`** (ca B2): xác nhận trong tx phát hành `P2`, **`P1` GIỮ NGUYÊN `'CONSUMED'`** (bảo toàn lịch sử tiêu thụ), **`G1 → 'SUPERSEDED'`**, thử `confirm` với `G1` trả `400 INVALID_OR_EXPIRED_RESET_GRANT`.
   - *(Fixture 3.1C — Chống trùng mã OTP 6 chữ số với RNG deterministic cho CẢ `request` & `resend` `R7`)*: Giả lập `drawCandidateOtp()` trả đúng mã trùng `"012345"` của chu kỳ còn trong `otpDedupWindow = 24h` ở lượt RNG #1 rồi `"654321"` ở lượt #2 → xác nhận bỏ qua `"012345"` và phát hành `"654321"` kèm `otp_hmac_key_id` (**0 lưu OTP thô / unkeyed hash**); thêm ca cạn `8` lượt trùng / thiếu key lịch sử → hủy phát hành an toàn (`FAILED_TERMINAL`), giữ nguyên `P1`/`G1`, Step 1 giữ `200 OK`.
   - *Đối chứng*: yêu cầu tới `LOCKED`/chưa tồn tại/`429` cooldown hoặc retry mail Notification **không** vô hiệu hóa `P1`/`G1` hiện hành.
2. **Mỗi lượt retry `1..5` lấy mới Claim Check, dựng lại canonical Resend payload & kiểm `payload_mac` (`H2`, `Finding #6`)**:
   - Lượt `1/5` gọi `GET /claim-check/:claimId` thành công lấy `otpCode`, kiểm **`evaluateNotificationPayloadMacCheck`** khớp `payload_mac_version = 'hmac-sha256-v1'`, `payload_mac_key_id`, `payload_mac` trên `buildCanonicalNotificationDispatchString`, nhưng Resend gặp `5xx` (`TRANSIENT_ERROR`).
   - Trước lượt `2/5`:
     - *(Mất kết nối Identity giữa retry)*: Ngắt `/internal/claim-check/:claimId` → Worker ở lượt `2/5` **không được dùng lại `otpCode` từ RAM lượt cũ**, dừng với `TRANSIENT_ERROR` (`0` gọi Resend). Khi Identity hồi phục ở lượt `3/5` mới lấy lại Claim Check, kiểm MAC và gửi đúng 1 email giữ nguyên `idempotencyKey`, `senderIdentity`, `tags`, `subject`, `html`, `text`, OTP `"012345"`.
     - *(Luân chuyển khóa `NOTIFICATION_PAYLOAD_MAC_KEYS` `kid-v1 → kid-v2` trong thời hạn retry)*: Intent tạo bằng `kid-v1` khi deployer bật khóa mới `kid-v2` (vẫn giữ `kid-v1 >= 120m` trong env) → lượt `2/5` giải kiểm **`VALID` bằng `kid-v1`**, phát thành công; intent mới dùng `kid-v2`.
     - *(Thiếu khóa MAC / `kid` bị gỡ)*: gỡ `kid-v1` khỏi `NOTIFICATION_PAYLOAD_MAC_KEYS` → dừng gửi, **`0` gọi Resend**, ghi trạng thái lỗi cấu hình / `DELIVERY_UNCERTAIN`.
     - *(Lệch MAC `MAC_MISMATCH`)*: sửa 1 byte `payload_mac` hoặc `subject` → dừng vĩnh viễn **`FAILED_INVARIANT_MISMATCH`** + **`delivery_outcome = 'DELIVERY_UNCERTAIN'`**, `0` gọi Resend.
     - *(Kiểm fixture tổng hợp `detectForbiddenOtpOrUnkeyedHashExposure`)*: Quét Notification DB (`email_dispatch_intents`), outbox và telemetry bảo đảm **`0` chứa raw `otpCode`, `0` chứa `SHA-256(otp)`, `0` dấu kiểm OTP không khóa** (còn hash 256-bit của `resetGrantToken` giữ nguyên chuẩn SHA-256 ở `password_recovery_reset_grants`).
     - *(Bị thu hồi giữa retry)*: Revoke OTP giữa lượt `1` và `2` → lượt `2/5` nhận `410 GONE` → `CANCELLED_BY_SOURCE`, `0` gọi Resend.
3. **Webhook `email.failed` & Bảo toàn quy tắc Retry tối đa 5 lượt (`M2`, `v0.3.0`)**:
   - Tách bạch kết quả HTTP tiếp nhận intent (`email_delivery_attempts` / `status` / lý do dừng) khỏi **`delivery_outcome`**.
   - Kiểm đủ **9 ca Svix webhook**, nhấn mạnh:
     - *`email.failed` hợp lệ*: chuyển `delivery_outcome` từ `'PENDING' | 'ACCEPTED_BY_PROVIDER' | 'DELAYED' → 'PROVIDER_FAILED'` (KHÔNG hạ cấp `'DELIVERED'` / `'BOUNCED'`), **GIỮ NGUYÊN lịch sử HTTP ACK/attempt và lý do dừng** (`CANCELLED_BY_SOURCE` / `EXPIRED`), **tuyệt đối KHÔNG mở lại lượt gửi (tối đa `5` attempts, `0` gửi lần thứ `6`)**;
     - *Webhook đến muộn sau `410` / TTL* (`CANCELLED_BY_SOURCE` / `EXPIRED`): đối soát cập nhật `delivery_outcome`, không sinh retry;
     - *Gắn `attempt_id`*: chỉ gán khi tìm được **đúng `1` ứng viên có bằng chứng khớp** (`provider_message_id` / `attempt_ref_tag`; `0` hoặc `> 1` ứng viên giữ `attempt_id = NULL`);
     - *Trùng `svix-id` & Đảo thứ tự* (`email.delivered` đến trước `email.sent` hoặc đến trước Reaper);
     - *Replay `200` thiếu `idempotent-replayed: true`* (cùng `idempotencyKey` & canonical body), *`409 concurrent_idempotent_requests` vs `409 invalid_idempotent_request`*, và *mất ACK tại `attempt #5` (hoặc `#2 AMBIGUOUS_TIMEOUT`)* → giữ **`DELIVERY_UNCERTAIN`** và **`attempts_count <= 5`** (`0` phát sinh lượt 6);
     - Kafka replay `UNIQUE(source_event_id)`, Zombie `worker_epoch`, `GET` quá hạn trước sweep (`UPDATE EXPIRED + NULL → 410` và lỗi `UPDATE → 503`), và hai phía mốc xóa cứng `+60m` (`410` → `404 CLAIM_PURGED_OR_UNKNOWN`, giữ nguyên `A-02`/`A-04`).
4. **Worker Dọn Cho Cả Hai Bảng `intake` (`RecoveryIntakeCleanupWorker` — `password_recovery_intake_requests` & `password_recovery_verify_intakes`, `R10`)**:
   - *`password_recovery_intake_requests`*: Tạo dòng `'ACCEPTED'` & `'PROCESSING'` quá hạn `expires_at <= clock_timestamp()` + `encrypted_email != NULL`, chạy sweep & catch-up lúc startup → chuyển sang `'EXPIRED'` + `encrypted_email = NULL` (chỉ chạm `A-05`); kiểm tranh chấp khi Pha B đang giữ khóa (`SKIP LOCKED`) & Pha B thấy `'EXPIRED'` dừng an toàn; chạy lại worker lần 2 → idempotent (`0` lỗi).
   - *`password_recovery_verify_intakes`*: Tạo dòng `'RECEIVED'`/`'RESOLVED'` quá hạn và dòng `'PROCESSING_OTP'` / `'QUARANTINED'` (cộng dòng gắn OTP `PENDING` chưa hết hạn) → xác nhận worker **tuyệt đối KHÔNG xóa dòng `'PROCESSING_OTP'`/`'QUARANTINED'` hay dòng gắn OTP còn `'PENDING'`**, chỉ purge sau khi đã đối soát & chu kỳ OTP kết thúc (`R2` safety), giữ nguyên gate `+60m` của `ClaimCheckCleanupWorker`.

### Kịch bản 4 — Ngưỡng 5 Sai Đồng Thời, Đổi Email `E1 → E2 → E1` & `LOCKED Q4` ở CẢ Bước 2 và Bước 3 (`SC-003`, `SC-005`)

1. **Thử sai OTP quanh ngưỡng 5 lần — Tuần tự & Đồng thời (`Finding #1`)**:
   - *Tuần tự*: 4 lần sai + đúng `"012345"` ở lần `5` → thành công `200`. Chu kỳ khác: 5 lần sai → `status = 'REVOKED'`, `revocation_reason = 'ATTEMPTS_EXCEEDED'`, `password_recovery_claim_check_payloads.encrypted_payload = NULL`; gửi `"012345"` đúng sau lần 5 → `400 INVALID_OR_EXPIRED_OTP`.
   - *Đồng thời quanh lần 4/5*: Đưa OTP tới `attempt_count = 4`, phát đồng thời 2 HTTP request `POST /verify-otp`: (a) `{ wrongOtp }` + `{ rightOtp "012345" }`, và (b) 2 request `{ wrongOtp }` đồng thời (kiểm từ `attempt_count = 3`). Xác nhận khóa `users FOR UPDATE` tuần tự hóa sạch sẽ: khi lần sai 5 đóng `'REVOKED'`, request đúng đồng thời không bao giờ lọt qua; ngược lại 2 lỗi đồng thời ở 4 không đếm trùng bỏ sót ngưỡng 5.
2. **Đổi email vòng `E1 → E2 → E1` (`A-04`) ở CẢ Bước 2 LẪN Bước 3**:
   - Phát hành OTP cho `E1 (email_version = 1)`. Kiểm 2 biến thể: (a) chạy `A-04` đổi `E1 → E2 → E1 (version = 3)` TRƯỚC Bước 2 `verify-otp` → từ chối `400`, revoke OTP/Claim Check; (b) vượt Bước 2 ở `version = 1` lấy `resetGrantToken`, rồi chạy `A-04` đổi `E1 → E2 → E1 (version = 3)` TRƯỚC Bước 3 `confirm` → từ chối `400 INVALID_OR_EXPIRED_RESET_GRANT`, revoke grant, mật khẩu & phiên giữ nguyên.
3. **Hết hạn lúc chờ khóa theo `clock_timestamp()` ở CẢ Step 2, Step 3 (`5m`) & Claim Check GET**:
   - Cho tx phụ giữ `users FOR UPDATE`, đặt `POST /verify-otp` (`expires_at` 15m), hoặc `POST /confirm` (`grantExpiresAt` 5m), hoặc `GET /claim-check` **`BEGIN` lúc `clock_timestamp() < expires_at`** (`NOW() < expires_at`) rồi đứng chờ khóa qua ranh giới hết hạn → ngay khi nhận khóa, `clock_timestamp()` từ chối (`400` / `410`), không bao giờ cho lọt nhờ `NOW()`.
4. **Khóa `LOCKED` (`Q4`), Hậu Mở Khóa, Chống Deadlock & Pha B Đảo Thứ Tự**:
   - Chuyển user sang `LOCKED`/`DELETED` trước Bước 2 **hoặc** giữa Bước 2 và Bước 3 → từ chối `400`, thu hồi OTP/Claim Check/grant đang chờ, giữ MFA & trạng thái khóa. Mở khóa user xong → OTP hoặc `resetGrantToken` đã phát hành **trước lúc khóa** vẫn bị chặn (`issued_at <= COALESCE(users.security_locked_at, '-infinity')`), phải xin OTP mới sau mở khóa.
   - Bắn đồng thời `request` + `resend` + `verify-otp` + `confirm` + `security_lock` + `A-04` → **`0` lỗi deadlock `40P01`** nhờ thứ tự khóa `(1) users → (2) verifications → (3) password_recovery_claim_check_payloads → (4) password_recovery_reset_grants → (5) accounts → (6) two_factor_challenges`. Kiểm thêm Pha B đảo `intake_seq` (`I2` chạy trước `I1` → `I1` thành `STALE_SUPERSEDED`) & bảo toàn `A-02`/`A-04`.

### Kịch bản 5 — Tách Validator `PWD-001…004`, Fail-Secure 503 & Tương thích `A-03` (`SC-004`)

1. **Tách Validator & Fail-secure `503`**: Kiểm tra tĩnh/unit: `validateResetPasswordPairClient` chỉ kiểm NFC pair + 15..128 code points; `validateResetPasswordPairServer` thiếu `checkBlocklist` lỗi compile TypeScript (runtime trả `503`). Làm sai SHA-256 `10-million-password-list-top-100000.txt` → `POST /confirm` trả **`503 SERVICE_UNAVAILABLE`**, xác nhận DB **giữ nguyên mật khẩu cũ VÀ giữ `password_recovery_reset_grants.status = 'ACTIVE'`**; khôi phục file đúng checksum rồi gọi lại `confirm` bằng chính `resetGrantToken` đó → thành công `200`.
2. Kiểm biên NFC/NFD (`"e\u0301".repeat(128)`), khoảng trắng đầu/cuối (`" a b c d e f g "`), `14`/`129` code points, và từ khóa `123456789123456789`, `matkhau123456789`.
3. **Harness `Better Auth drizzleAdapter` của `A-03` đọc được CẢ `007` (PHC trần) và `008` (`pwd2-nfc:`)**:
   - Đọc qua `betterAuth({ database: drizzleAdapter(...), account: { fields: { password: 'password_hash' } } })` với `verifyCustomerPassword` trên cả hash `$argon2id$...` (`007`) lẫn `pwd2-nfc:...` (`008`) kèm Negative Adapter Mapping Test.

### Kịch bản 6 — Core Freshness (`M4`), `logout sid`, Backfill & ACK Lịch sử Thu hồi (`H5`, `NFR-SEC-01 §9.14.11–15`, `SES-02…SES-06`, `AUD-01/03`, `SC-005`)

*(Bảo toàn đầy đủ từ bộ kiểm `v0.3.0`, kích hoạt khi Bước 3 `confirm` hoặc `logout-current` thực thi)*:
1. **Độ mới tuyến CDC/Kafka (`Identity DB → Debezium CDC → Kafka → Core Projection`), Heartbeat Nguồn & Đủ `4` Điều kiện Hồi phục (`M4`, `R9`)**:
   - *Khi khỏe với `0` sự kiện thu hồi mới (chỉ có heartbeat nguồn `5s` không tăng `last_seq`)*: Core nhận `REVOCATION_STREAM_HEARTBEAT` (`sourceEmittedAt <= 15s`) và giữ `'HEALTHY'` (`watermark.last_seq` đứng nguyên).
   - *Khi khỏe sau reset ($\le 5\text{ s}$)*: Sau Bước 3 `confirm`, đo thời gian end-to-end tới mọi instance Core từ chối `401 SESSION_REVOKED` ($\le 5\text{ s}$), giữ `CTRL_ACTIVE`.
   - *Các ca giữ `'DEGRADED_SYNCING'` & kiểm `4` điều kiện hồi phục (`PASSWORD_RECOVERY_CORE_HEALTH_RECOVERY_FIXTURES`)*:
     - **Dừng Debezium CDC khi Kafka broker vẫn UP**: quá `15s` không có `sourceEmittedAt` mới → tự chuyển `DEGRADED_SYNCING` (`503`); bơm event có `sourceEmittedAt` cũ (`> 15s`) bị từ chối đánh dấu tươi;
     - **Lỗi `POST /revocations/ack`**: dù Core đã commit DB projection vẫn giữ `'DEGRADED_SYNCING'` tới khi ACK thành công;
     - **Instance cache phụ cập nhật chậm**: chưa chuyển `'HEALTHY'` tới khi mọi instance Core cập nhật cache;
     - **Vướng `410` chưa reseed**: giữ `'DEGRADED_SYNCING'`;
     - Chỉ chuyển lại **`HEALTHY`** khi thỏa **đồng thời đủ `4` điều kiện**: (1) `last_applied_source_seq >= target_source_watermark`, (2) heartbeat nguồn CDC `<= 15s`, (3) cache mọi instance Core cập nhật + `POST /revocations/ack` bền vững, (4) `0` sự cố `410` chưa reseed.
2. **Rollback không tạo gap watermark**: Rollback tx `confirm` → `identity_revocation_watermarks.last_seq` giữ nguyên, tx sau nhận `prev + 1`.
3. **Backfill Offline Dài hạn (`identity_revocation_consumer_checkpoints`), ACK hợp lệ/bất thường (`H5`) & `410 REVOCATION_HISTORY_PRUNED`**:
   - Core khởi động/restart ở `DEGRADED_SYNCING` (`503` cho yêu cầu mới chưa thấy thu hồi); Core chỉ gọi `POST /api/v1/internal/revocations/ack` **sau khi DB Core đã `COMMIT` projection + `last_applied_source_seq`**.
   - **Kiểm ma trận `POST /api/v1/internal/revocations/ack` (`PASSWORD_RECOVERY_ACK_RULES_FIXTURES`)**:
     - *ACK tương lai (`ackedContiguousSeq > watermark.last_seq`)* → từ chối **`409 ACK_SEQ_AHEAD_OF_SOURCE`**, không cập nhật checkpoint;
     - *ACK cũ / ACK lặp / mất phản hồi ACK rồi gửi lại* → idempotent **`200 OK`**, giữ `GREATEST`;
     - *Consumer lạ (`UNKNOWN_CONSUMER`)* → **`404`**; *sai `service_principal` (`mTLS`/key không khớp)* → **`403 UNAUTHORIZED_CONSUMER`**; *consumer `'RETIRED'`* → **`409 CONSUMER_RETIRED`**;
     - *Consumer `'ACTIVE'` offline `> 24h`*: giữ nguyên `'ACTIVE'`, job dọn **không** xóa outbox quá `MIN(last_acked_contiguous_seq)`, bảo toàn `earliest_retained_seq`;
     - *Hở lịch sử `410`*: `afterSeq < earliest_retained_seq - 1` nhận `410 REVOCATION_HISTORY_PRUNED` **bắt buộc giữ `DEGRADED_SYNCING`** cho tới khi hoàn tất reseed được duyệt (`0` tự quay lại `HEALTHY`).
   - Đảo thứ tự `N+2` trước `N+1` giữ **`401` trước `503`**; sai `iss`/`aud`/epoch tương lai `401 INVALID_AUTH_CLAIM`; race `issue-core-assertion` khóa `FOR SHARE` thấy vắng `S1` → `401`.
4. **Thiếu căn cứ (`SES-06`) & Thu hồi đầu tiên `pg_advisory_xact_lock` (`SES-05`)**: 2 thứ tự tranh chấp giữa consumer `INSERT` và `CREATE_HOLD`, giữ tra cứu công khai / QR offline / webhook thanh toán.
5. **Tách riêng phép đo `logout-current` $\le 5\text{ s}$ & Audit `SESSION_LOGOUT_COMPLETED` (`M4`, `006`)**:
   - Đo riêng thời gian end-to-end từ `POST /api/auth/logout-current` xóa riêng `S1` tới lúc mọi instance Core từ chối `401 SESSION_REVOKED` cho **`S1` ($\le 5\text{ s}$)** trong khi **`S2` vẫn hợp lệ**, **`users.session_epoch` không tăng**, và **trong CÙNG tx** Identity ghi `SESSION_SID_REVOKED` + bump `last_seq` + `SESSION_LOGOUT_COMPLETED` (`503 LOGOUT_UNCONFIRMED` nếu lỗi DB nguồn; collector down bù sau; retry `0` rows idempotent `0` trùng event; dọn `24h` tại Core độc lập ACK).

### Kịch bản 7 — Audit Nguồn Bước 2 & Bước 3 (`NFR-SEC-02`), F4 Bước 2/Bước 3 & Chống Rò Sentinel (`SC-006`)

1. **Audit bắt buộc tại nguồn ở CẢ Bước 2 (`PASSWORD_RESET_OTP_VERIFIED`) LẪN Bước 3 (`PASSWORD_RESET_COMPLETED`)**:
   - *Bước 2*: Bơm lỗi ghi `password_recovery_audit_outbox_events` (`REVOKE INSERT` / fault injection) khi nhập đúng `"012345"` → **ROLLBACK toàn tx Bước 2** (`verifications.status` giữ `'PENDING'`, **`0` grant sinh ra**), trả đồng nhất **`503 SERVICE_UNAVAILABLE`**. Collector ngoài down sau `COMMIT` → Bước 2 vẫn trả `200`, relay đẩy bù giữ `occurred_at` & `30d`. Nhánh từ chối OTP sai khi audit lỗi vẫn trả `400` + log khoảng trống `AUD-03`.
   - *Bước 3*: Lỗi nguồn `password_recovery_audit_outbox_events` → rollback toàn tx (`503 AUDIT_PERSISTENCE_UNAVAILABLE`, giữ `grant = 'ACTIVE'`, mật khẩu cũ, `last_seq`); collector down → `confirm` vẫn `200` & bù sau.
2. **Mất phản hồi Bước 2 (`F4`, gồm `F4-3` tại ranh giới `COMMIT`) & Hàng rào `recoveryFlowSeq` (`M3`, `Finding #5`)**:
   - *Timeout / mất ACK ở `POST /verify-otp`*: Client hiện lỗi trung thực chưa xác minh được kết quả, giữ `enteredEmail`, **chỉ cho bấm gửi lại thủ công** theo cooldown (`0` auto-resend ngầm).
   - *`F4-3` Bước 2 (ngắt ACK ngay tại ranh giới `COMMIT` của `POST /verify-otp`)*: Mở kết nối DB mới kiểm nguyên tử **cả hai kết cục**:
     - *(Nếu server đã `COMMIT`)*: `verifications` → `'CONSUMED'`, Claim Check → `'REVOKED'` + `encrypted_payload = NULL`, **đúng `1` dòng `password_recovery_reset_grants ('ACTIVE')`**, `password_recovery_audit_outbox_events (PASSWORD_RESET_OTP_VERIFIED)` đã ghi bền, mật khẩu/phiên cũ giữ nguyên; gửi lại OTP cũ trả `400 INVALID_OR_EXPIRED_OTP` (**0 grant thứ 2**);
     - *(Nếu server đã `ROLLBACK`)*: `verifications` giữ `'PENDING'`, `0` grant, thử lại OTP đúng thành công `200` một lần.
   - *Phản hồi trễ giữa chu kỳ (`recoveryFlowSeq`)*: Đang gửi `verify-otp` chu kỳ `1` (`sentFlowSeq = 1`, đóng băng response trên mạng), user bấm *"Gửi lại mã OTP"* hoặc *"Thay đổi địa chỉ email"* (`recoveryFlowSeq = 2`) → mở khóa response `200` của chu kỳ `1`: client loại bỏ hoàn toàn (`sentFlowSeq !== recoveryFlowSeq`), **không nhảy nhầm sang Bước 3**.
3. **Đủ 3 trạng thái F4 Bước 3 (`confirm`), `429 Retry-After` (`M3`) & F4-3 nguyên tử trên 9 nhóm thực thể DB**:
   - *`429` Bucket `confirm` độc lập TTL `< 5m` cho cả `IP` và `grantPrefix` (`M3`)*: Cấu hình/seed **bucket quota có `TTL < 5m`** (ví dụ `60s` trên đồng hồ test) **trước khi phát hành `resetGrantToken`** để thời điểm hết `429` vẫn nằm gọn trong cửa sổ `5m` của `grant`. Kiểm **độc lập cả 2 chiều**: (a) bucket **`IP`** (`5 req/15m/IP`) dùng `grant` sai hoặc lặp rồi gửi `grant` thật từ cùng IP → `429`; (b) bucket **`grantPrefix`** (`5 req/15m/HMAC(grantPrefix)`) xoay IP mới cho lần thứ 6 → vẫn bị `429` + `Retry-After` chuẩn xác. Xác nhận ở **`429`**: **DB không thay đổi (`grant` giữ `'ACTIVE'`, mật khẩu/epoch/sessions giữ nguyên)**; chờ hết TTL ngắn của bucket (vẫn trước mốc `grantExpiresAt`, kiểm `expires_at > clock_timestamp()`) rồi gọi lại `1` lần → `200 OK`.
   - *F4-3 ngắt ACK ngay lúc `COMMIT;` Bước 3*: Mở kết nối DB độc lập kiểm nguyên tử cả **9 nhóm thực thể DB**: (1) `accounts`, (2) `verifications` (`CONSUMED`), (3) `password_recovery_claim_check_payloads` (`REVOKED` + `encrypted_payload = NULL`), (4) **`password_recovery_reset_grants`** (`status = 'CONSUMED'`, `consumed_at`), (5) `sessions` (`0` rows), (6) `two_factor_challenges` + `two_factors`, (7) `users` (`session_epoch`, `version`), (8) `identity_revocation_watermarks.last_seq`, (9) `outbox_events` + `password_recovery_audit_outbox_events`. Retry với cùng `resetGrantToken` sau khi đã commit → `400 INVALID_OR_EXPIRED_RESET_GRANT` (`0` bump epoch lại); nếu đã rollback → retry thành công 1 lần.
4. **Hợp đồng `grantExpiresAt` (`M5`), Zero-Leakage Telemetry & Sentinel trong HTTP Output**:
   - Kiểm **`PASSWORD_RECOVERY_TIMESTAMP_FIXTURES`** và `parseStrictIsoUtcTimestamp`: chấp nhận năm nhuận hợp lệ (`2024-02-29T23:59:59.999Z`), từ chối `2026-02-29T00:00:00.000Z`, `2026-04-31T00:00:00.000Z`, thiếu `.SSSZ` hoặc lệch offset; xác nhận **Web BFF fail-safe `500 INTERNAL_ERROR`** nếu upstream `verify-otp 200` trả timestamp sai lịch dù khớp regex bề mặt (`0` rò sentinel).
   - Dùng sentinel `otpCode = "012345"` (kèm `"999999"`), `resetGrantToken = "SENTINEL_GRANT_TOKEN..."`, `SENTINEL_PASSWORD`, mock upstream `502` / `400`/`429`/`503` gài sentinel & header `Retry-After: 60\r\nX-Injected: evil`, và `200 OK` (`accepted`, `verifyOtp` gài thêm trường thừa `internalDebugLeak: 'SENTINEL...'`, `confirm`): kiểm `resetGrantToken` chỉ xuất hiện duy nhất ở field `resetGrantToken` của `verify-otp 200`, Web BFF (`resolveRecoveryBffSuccessDispatch`, `resolveRecoveryBffErrorDispatch`, `normalizeRetryAfterHeader`) xuất **`0` sentinel** trong HTTP response, Edge/Next access logs, OTel spans, Kafka, Mobile Sentry hay `password_recovery_audit_outbox_events`.

### Kịch bản 8 — Chặn Tuyến Link Cũ, Edge Signer, Web `S31` + Reflow `320px`/Zoom `200%` + Mobile Mail Recovery (`SC-007`, `SC-008`)

1. **Chặn route cũ (`404`), Chuẩn hóa Chứng cứ IP Caddy → Edge Signer → BFF (`H6`) & Ma trận Hợp đồng**:
   - Gọi `GET /reset-password/sample`, `GET /api/auth/reset-password/sample`, `GET /auth/forgot-password/reset?token=sample`, `POST /api/auth/request-password-reset`, `POST /api/auth/forget-password` → đều trả **`404`**, `0` flow đặt lại qua URL token.
   - Kiểm đủ chuỗi **`X-Caddy-Verified-Client-IP` → Edge Signer (`EDGE_PROXY_HMAC_SECRET`, `normalizeCanonicalIpLiteral`) → Web BFF (`validateEdgeProxyProofMetadata`) → Identity Redis Quota** cho **toàn bộ 4 route OTP**: `/request`, `/resend`, `/verify-otp`, `/confirm` — gồm:
     - Gửi giả mạo `X-Caddy-Verified-Client-IP` / `X-Forwarded-For` từ internet bị Caddy ghi đè/xóa sạch; gửi tới Edge Signer từ peer ngoài `EDGE_SIGNER_ALLOWED_PEER_CIDRS` hoặc thiếu/đa trị `X-Caddy-Verified-Client-IP` → **`503` + `0` forward BFF**;
     - `direct-to-BFF` thiếu/đa trị/sai dạng header, timestamp `-1s`/`31s` vs biên `0s`/`30s` → **`503 SERVICE_UNAVAILABLE` + `0` gọi Identity trên cả 4 route** + `0` log secret;
     - **Kiểm thực tế IP đi vào cùng khóa quota Redis ở Identity (`H6`)**: bắn xen kẽ `198.51.100.10` và `::ffff:198.51.100.10` (và cặp `2001:0db8:0000:0000:0000:0000:0000:0001` vs `2001:db8::1` theo `PASSWORD_RECOVERY_IP_NORMALIZATION_FIXTURES`) tới `POST /request` / `verify-otp` / `confirm` → xác minh Redis chỉ ghi nhận **cùng một key `HMAC(REDIS_KEY_PEPPER, canonicalIp)`**, chạm trần `429` đúng tổng lượt gộp và chặn không cho tách đôi bucket.
   - Chạy kiểm toàn bộ **`PASSWORD_RECOVERY_CONTRACT_FIXTURES`** (`Request`, `Resend`, `VerifyOtp` gồm `'012345'`, `Confirm`, Draft-07 từ cả `exportPasswordRecoveryJsonSchemas()` và `exportInternalServiceJsonSchemas()`, chuẩn tương đương Python 3.13/Pydantic), **`PASSWORD_RECOVERY_BFF_DISPATCH_FIXTURES`**, **`PASSWORD_RECOVERY_BFF_SUCCESS_FIXTURES`**, **`PASSWORD_RECOVERY_TIMESTAMP_FIXTURES`**, **`PASSWORD_RECOVERY_IP_NORMALIZATION_FIXTURES`**, **`PASSWORD_RECOVERY_CORE_AUTHORIZE_FIXTURES`**, **`PASSWORD_RECOVERY_ACK_RULES_FIXTURES`**, **`PASSWORD_RECOVERY_OTP_DEDUP_FIXTURES`** (`R7`), **`PASSWORD_RECOVERY_CORE_HEALTH_RECOVERY_FIXTURES`** (`R9`), và `PASSWORD_RECOVERY_NOTIFICATION_MAC_SAMPLE` (`H2`).
2. **Web UI `S31`, Quy tắc Sản phẩm `Q1–Q5`, Zero Storage Secrets & Trợ năng Đầy đủ (`M6`, `Gate 1`, `Findings #7, #8`)**:
   - `/auth/forgot-password` trả `Referrer-Policy: no-referrer`, `Cache-Control: no-store...`, header giữ nguyên trạng thái chưa đăng nhập (`ACT-GUEST`).
   - *Bước 1*: Chỉ ô Email (không SĐT, không prefill), card **Hotline CSKH `1900-CINORA`** cố định theo `Q5` + nội dung hướng dẫn `Q163` không gợi ý mở khóa khẩn cấp trái quy chuẩn; nút gửi OTP disabled khi sai cú pháp hoặc đang gửi.
   - *Bước 2*: Hiện lại `enteredEmail` từ state Bước 1, *"Thay đổi địa chỉ email"*, nút ***"Khám phá phim với tư cách Khách"*** mở `/` hoặc `/movies` (`D-01` chỉ xem phim/lịch chiếu, kiểm xác nhận **không thể giữ ghế / đặt vé E2E ở tư cách Khách** mà buộc chuyển sang đăng nhập `BR-02`), cooldown `60s` tách riêng hạn ước tính/máy chủ `15m`, 6 ô OTP chuỗi giữ số `0` đầu (`"012345"`), **dán `"012345"` và `"012-345"` một thao tác giữ đủ 6 số**, `Arrows`/`Backspace`/`Tab`.
   - *Bước 3*: `resetGrantToken` giữ chỉ trong React RAM (kiểm DOM URL, `document.cookie`, `localStorage`, `sessionStorage` đều **`0` chứa OTP/`resetGrantToken`/password** sau mọi bước!), đúng quy tắc `PWD-001…004` (`15–128` NFC, không thanh 3 nấc/8 ký tự cũ), thông báo thu hồi toàn bộ phiên cũ, nút **"Lưu mật khẩu mới"** → màn hình hoàn tất với liên kết sang `/auth/login` (`A-03`).
   - *Kiểm Trợ năng Tách biệt Phép đo & Đủ Rule Set WCAG 2.0–2.2 AA (`M6`, `Finding #8`)*:
     - `@axe-core/playwright` cấu hình **đủ bộ tags kế thừa `['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa']`** trên mọi trạng thái 3 bước (bảo đảm kiểm đầy đủ **`label`** và **`color-contrast`** vốn thuộc WCAG 2.0 AA);
     - Tách biệt hai phép đo layout: **(1) Reflow `320 CSS px`** (0 cuộn ngang, 0 cắt chữ/đè nút across 3 bước & card Hotline) và **(2) Thu phóng trình duyệt `200%`** trên viewport chuẩn (0 tràn/che khuất 6 ô OTP, nhãn, lỗi);
     - Kiểm thủ công **dán `"012345"` / `"012-345"`**, **di chuyển focus** bàn phím across 6 ô OTP (`Arrows`/`Backspace`/`Tab`), **`aria-live="polite"`** chỉ công bố lỗi & mốc hết cooldown (`60s` → bật gửi lại, không đọc từng giây) trên Chrome, **Narrator + Edge Windows**, và **Safari + VoiceOver trên iPhone 11 Pro Max thật**.
3. **Đợt 2 Customer Mobile Native — Thuộc tính OS, Tách Đồng hồ, Vòng đời Mail, Gate 2 & Trợ năng Mobile (`M1`, `M6`, `Findings #7, #8`)**:
   - *Không dùng Universal/App Links chứa `?token=`* cho `A-05`.
   - *Thuộc tính Native từng bước & Tránh autofill nhầm*: Bước 1 `emailAddress`; Bước 2 `number-pad` / `oneTimeCode` + 6 ô chuỗi không kích hoạt gợi ý lưu/điền mật khẩu; Bước 3 `newPassword` (`autoComplete="new-password"`) cho phép OS gợi ý lưu mật khẩu mới đúng chỗ; kiểm `MMKV` / `SecureStore` / `AsyncStorage` / Sentry breadcrumbs có **`0` OTP, `0 resetGrantToken`, `0` mật khẩu thô**.
   - *Tách đồng hồ cooldown vs ước tính `15 phút` + Ma trận vòng đời Mail, Phát hành trễ, Đổi đồng hồ thiết bị & OS kill (`M1`)*:
     - Nhập email → gửi OTP → chuyển sang Mail đọc `"012345"` → kiểm đủ **4 ca Mail**: **(a) `AppState` resume trước 15m**, **(b) `AppState` resume sau 15m**, **(c) OS kill & khởi động lại trước 15m**, **(d) OS kill & khởi động lại sau 15m**:
       - Khôi phục đúng `{ flowStep: 'EMAIL' | 'OTP', emailInput, resendAvailableAtMs, estimatedOtpWindowEndMs }` (0 bí mật), tính lại bộ đếm từ `Date.now()` (**không đặt lại về 60s/15m**);
       - Khi quá `estimatedOtpWindowEndMs`: chỉ hiện thông báo trung tính gợi ý hết cửa sổ ước tính, **tuyệt đối vẫn cho nhập và gửi `POST /verify-otp`** để server (`clock_timestamp()`) phán quyết;
     - *Kiểm thêm 4 ca biên thực tế (`M1`)*: **(1) OTP phát hành trễ ở Pha B** (vẫn xác thực thành công khi chưa quá 15m từ `issued_at`), **(2) ca không phát hành OTP (email lạ / `LOCKED`)** giữ UI y hệt & vẫn bấm gửi trả `400 INVALID_OR_EXPIRED_OTP` chuẩn parity, **(3) đổi đồng hồ thiết bị tiến/lùi** khi ở Bước 2 vẫn không khóa submit sai lệch, **(4) OS kill tại Bước 3** hạ cánh an toàn về Bước 2 giữ `emailInput` (`0` lưu `resetGrantToken`/mật khẩu trên disk).
   - *Nhóm test E2E Native → Mobile API Gateway (`R11` dependency) → Identity, Gate 2 & Trợ năng Native (`M1`, `M6`, `T050`–`T052`)*:
     - Kiểm đầy đủ đường đi **`Native App → Mobile API Gateway → Identity (node:http)`** *(nằm gọn trong Gate 2 sau Gate 1 `T046` & `T047 < T049`)*: Gateway chuẩn hóa IP (`normalizeCanonicalIpLiteral`) gắn `X-Original-Client-IP` (`mTLS + Key + CIDR`), Native gửi credential `SecureStore` lên `/confirm` (kiểm cả credential hợp lệ/không hợp lệ), Identity đối chiếu `DELETE ... RETURNING id, token` trả nội bộ `revokedClientSessionMatched`, **Mobile Gateway dựng lại cờ công khai `currentClientSessionInvalidated` (`true`/`false` và `500` nếu thiếu cờ, `0 Set-Cookie`)**, và Native chỉ dọn đúng namespace **`user_{uid}_session_{sid}`** trong `SecureStore` & encrypted `MMKV` (giữ nguyên 100% Tài khoản `B` và phiên mới `A_new`).
     - Kiểm **xoay màn hình ngang/dọc (orientation)** 3 bước, **iOS Dynamic Type** + **VoiceOver** trên **iPhone 11 Pro Max thật**, **Android Font Scaling** + **TalkBack** trên Emulator (công bố minh bạch cấu hình emulator & **khoảng trống chưa đo trên thiết bị Android thật cho `NFR-PERF-02`**).

---

## 3. Điều kiện bàn giao và phạm vi tách đợt

- **Gate 1 (Web + Backend MVP)**: Chỉ kích hoạt triển khai sau khi `tasks.md v0.4.1` được duyệt cùng các cổng mở (`H1` chỉ PO & Security Lead mở `spec.md:222`, `R7` `24h`, `Bảng A`, `Q4`, `Core authorize/ack/reseed`, Claim Check `+60m`); nghiệm thu Kịch bản 1–8 cho Backend + Customer Web (sau khi Figma `S31` hoàn tất 7 điểm [sources.md](sources.md) và có dependency **3 Core handlers `R5`** cho `T045`), kèm benchmark `Low` (`T001`) trong báo cáo PR/Gate 1 và regression `apps/customer-web` (`npm test` / `npm run test:all`).
- **Đợt 2 (Mobile Native)**: Chỉ mở sau khi hoàn tất Gate 1 (`T046`), có **dependency `Mobile API Gateway` (`R11`)** và chốt 4 đầu vào Gate 2 Mobile; nghiệm thu `Expo SDK 58.x`, Figma Mobile (`T047 < T049`), native 3 bước OTP, ma trận vòng đời Mail + đổi đồng hồ + OS kill Bước 3, Native→Gateway→Identity `SecureStore`/`MMKV` Fence và Dynamic Type / Font Scaling / xoay màn hình / VoiceOver / TalkBack.
- Bất kỳ sai khác phiên bản dependency hoặc thất bại kiểm thử trên môi trường thật (bao gồm khoảng trống thiết bị Android thật `NFR-PERF-02`) phải được báo cáo trung thực kèm bằng chứng log/ảnh chụp trước khi đóng Issue/PR.
