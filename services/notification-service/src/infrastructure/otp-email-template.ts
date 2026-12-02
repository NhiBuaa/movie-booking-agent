import type { ClaimCheckSenderIdentity } from '@platform/contracts';

export interface RenderedOtpEmail {
  subject: string;
  html: string;
  text: string;
}

export interface PasswordResetOtpEmailInput {
  senderIdentity: ClaimCheckSenderIdentity;
  userName: string;
  otpCode: string;
  issuedAt?: string;
  expiresAt?: string;
}

const VN_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatDeterministicVnTime(isoTimestamp?: string): string | null {
  if (!isoTimestamp) return null;
  const parsedMs = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsedMs)) return null;
  const vnDate = new Date(parsedMs + VN_UTC_OFFSET_MS);
  const hh = String(vnDate.getUTCHours()).padStart(2, '0');
  const mm = String(vnDate.getUTCMinutes()).padStart(2, '0');
  const dd = String(vnDate.getUTCDate()).padStart(2, '0');
  const mo = String(vnDate.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = vnDate.getUTCFullYear();
  return `${hh}:${mm} (${dd}/${mo}/${yyyy}, UTC+7)`;
}

/**
 * Pure email-table geometric approximation of the approved Cinoragent C-aperture mark (`#ffffff` frame
 * with `#da291c` Rosso Corsa corner cut) so Gmail, Outlook, and Apple Mail render without external URLs
 * or stripped inline SVG.
 */
function renderEmailBrandMarkHtml(): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="26" style="border-collapse:collapse;mso-table-lspace:0pt;mso-table-rspace:0pt;">
  <tr>
    <td width="6" height="5" bgcolor="#ffffff" style="width:6px;height:5px;font-size:1px;line-height:1px;background-color:#ffffff;">&nbsp;</td>
    <td width="11" height="5" bgcolor="#ffffff" style="width:11px;height:5px;font-size:1px;line-height:1px;background-color:#ffffff;">&nbsp;</td>
    <td width="2" height="5" bgcolor="#181818" style="width:2px;height:5px;font-size:1px;line-height:1px;background-color:#181818;">&nbsp;</td>
    <td width="7" height="5" bgcolor="#da291c" style="width:7px;height:5px;font-size:1px;line-height:1px;background-color:#da291c;">&nbsp;</td>
  </tr>
  <tr>
    <td width="6" height="12" bgcolor="#ffffff" style="width:6px;height:12px;font-size:1px;line-height:1px;background-color:#ffffff;">&nbsp;</td>
    <td width="11" height="12" bgcolor="#181818" style="width:11px;height:12px;font-size:1px;line-height:1px;background-color:#181818;">&nbsp;</td>
    <td width="2" height="12" bgcolor="#181818" style="width:2px;height:12px;font-size:1px;line-height:1px;background-color:#181818;">&nbsp;</td>
    <td width="7" height="12" bgcolor="#181818" style="width:7px;height:12px;font-size:1px;line-height:1px;background-color:#181818;">&nbsp;</td>
  </tr>
  <tr>
    <td width="6" height="5" bgcolor="#ffffff" style="width:6px;height:5px;font-size:1px;line-height:1px;background-color:#ffffff;">&nbsp;</td>
    <td width="11" height="5" bgcolor="#ffffff" style="width:11px;height:5px;font-size:1px;line-height:1px;background-color:#ffffff;">&nbsp;</td>
    <td width="2" height="5" bgcolor="#ffffff" style="width:2px;height:5px;font-size:1px;line-height:1px;background-color:#ffffff;">&nbsp;</td>
    <td width="7" height="5" bgcolor="#181818" style="width:7px;height:5px;font-size:1px;line-height:1px;background-color:#181818;">&nbsp;</td>
  </tr>
</table>`;
}

export function renderPasswordResetOtpEmail(
  params: PasswordResetOtpEmailInput
): RenderedOtpEmail {
  const brandRaw = params.senderIdentity.brandName.trim() || 'CINORAGENT';
  const safeNameRaw = params.userName.trim() || 'Quý khách';
  const replyToRaw = params.senderIdentity.replyTo?.trim() || null;

  const escapedBrand = escapeHtml(brandRaw);
  const escapedName = escapeHtml(safeNameRaw);
  const escapedOtp = escapeHtml(params.otpCode);
  const escapedReplyTo = replyToRaw ? escapeHtml(replyToRaw) : null;
  const expiryTimeVn = formatDeterministicVnTime(params.expiresAt);
  const escapedExpiryTimeVn = expiryTimeVn ? escapeHtml(expiryTimeVn) : null;

  const subject = `[${brandRaw}] Mã xác thực OTP khôi phục mật khẩu`;

  const expiryCopyText = expiryTimeVn
    ? `Hiệu lực trong 15 phút (tới ${expiryTimeVn}).`
    : 'Hiệu lực trong 15 phút kể từ lúc phát hành.';

  const expiryLineHtml = escapedExpiryTimeVn
    ? `Hiệu lực trong <strong style="color:#d97706;font-weight:600;">15 phút</strong> &middot; Hết hạn lúc <span style="white-space:nowrap;font-variant-numeric:tabular-nums;color:#d97706;">${escapedExpiryTimeVn}</span>`
    : `Hiệu lực trong <strong style="color:#d97706;font-weight:600;">15 phút</strong> kể từ lúc phát hành`;

  const supportLineText = replyToRaw
    ? `Hỗ trợ chung: ${replyToRaw} | Tổng đài CSKH: 1900-CINORA.`
    : 'Tổng đài CSKH hỗ trợ chung: 1900-CINORA.';

  const supportFooterHtml = escapedReplyTo
    ? `Cần hỗ trợ chung? Liên hệ <a href="mailto:${escapedReplyTo}" class="cinora-footer-link" style="color:#d2d2d2;text-decoration:underline;text-underline-offset:3px;">${escapedReplyTo}</a> hoặc tổng đài <span style="color:#d2d2d2;">1900-CINORA</span>.`
    : 'Tổng đài CSKH hỗ trợ chung: <span style="color:#d2d2d2;">1900-CINORA</span>.';

  // Deliberately omit raw 6-digit OTP from lock-screen preview preheader to prevent shoulder-surfing
  const preheaderText = `Mã xác thực một lần (OTP) để khôi phục mật khẩu tài khoản ${escapedBrand} của bạn. Hiệu lực 15 phút.`;

  const html = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="dark" />
  <meta name="supported-color-schemes" content="dark" />
  <title>${escapeHtml(subject)}</title>
  <style>
    @keyframes cinoraSheetEnter {
      from {
        opacity: 0.94;
        transform: translateY(6px);
      }
      to {
        opacity: 1;
        transform: translateY(0);
      }
    }
    @keyframes cinoraShutter {
      from {
        transform: scaleX(0.35);
      }
      to {
        transform: scaleX(1);
      }
    }
    @keyframes cinoraCodeSettle {
      from {
        opacity: 0.94;
        transform: scale(0.985);
      }
      to {
        opacity: 1;
        transform: scale(1);
      }
    }
    .cinora-sheet {
      animation: cinoraSheetEnter 260ms cubic-bezier(0.23, 1, 0.32, 1);
    }
    .cinora-shutter {
      transform-origin: left center;
      animation: cinoraShutter 280ms cubic-bezier(0.25, 1, 0.5, 1);
    }
    .cinora-otp-plate {
      animation: cinoraCodeSettle 240ms cubic-bezier(0.23, 1, 0.32, 1);
      transition: border-color 180ms cubic-bezier(0.23, 1, 0.32, 1), transform 160ms cubic-bezier(0.23, 1, 0.32, 1);
    }
    .cinora-footer-link {
      transition: color 180ms cubic-bezier(0.23, 1, 0.32, 1);
    }
    @media (hover: hover) and (pointer: fine) {
      .cinora-otp-plate:hover {
        border-color: #da291c !important;
      }
      .cinora-otp-plate:active {
        transform: scale(0.99);
      }
      .cinora-footer-link:hover {
        color: #ffffff !important;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .cinora-sheet,
      .cinora-shutter,
      .cinora-otp-plate,
      .cinora-footer-link {
        animation: none !important;
        transition: none !important;
        transform: none !important;
      }
    }
    @media only screen and (max-width: 480px) {
      .cinora-outer-pad {
        padding: 16px 12px !important;
      }
      .cinora-pad-x {
        padding-left: 20px !important;
        padding-right: 20px !important;
      }
      .cinora-otp-plate-pad {
        padding: 22px 16px !important;
      }
      .cinora-h1 {
        font-size: 21px !important;
      }
      .cinora-otp-code {
        font-size: 28px !important;
        letter-spacing: 0.2em !important;
      }
      .cinora-meta-col {
        display: block !important;
        width: 100% !important;
        padding-bottom: 12px !important;
      }
      .cinora-header-right {
        display: none !important;
      }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#000000;color:#ffffff;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;" bgcolor="#000000">
  <div style="display:none;font-size:1px;color:#000000;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;mso-hide:all;">${preheaderText}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="#000000" style="width:100%;background-color:#000000;border-collapse:collapse;">
    <tr>
      <td align="center" class="cinora-outer-pad" style="padding:36px 20px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="cinora-sheet" bgcolor="#181818" style="max-width:580px;width:100%;background-color:#181818;border:1px solid #303030;border-radius:0px;border-collapse:collapse;">
          <!-- Signature Rosso Corsa shutter bar -->
          <tr>
            <td bgcolor="#da291c" class="cinora-shutter" height="3" style="height:3px;font-size:1px;line-height:1px;background-color:#da291c;">&nbsp;</td>
          </tr>

          <!-- Editorial Brand Header -->
          <tr>
            <td class="cinora-pad-x" style="padding:26px 32px 22px;border-bottom:1px solid #303030;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;">
                <tr>
                  <td align="left" valign="middle">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
                      <tr>
                        <td valign="middle" style="padding-right:12px;">${renderEmailBrandMarkHtml()}</td>
                        <td valign="middle" style="font-size:16px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#ffffff;line-height:1;">${escapedBrand}</td>
                      </tr>
                    </table>
                  </td>
                  <td align="right" valign="middle" class="cinora-header-right" style="font-size:12px;font-weight:500;letter-spacing:0.06em;text-transform:uppercase;color:#8f8f8f;white-space:nowrap;">Bảo mật tài khoản</td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Greeting & Primary Headline -->
          <tr>
            <td class="cinora-pad-x" style="padding:32px 32px 24px;">
              <h1 class="cinora-h1" style="margin:0 0 14px 0;font-size:24px;font-weight:700;line-height:1.25;letter-spacing:-0.02em;color:#ffffff;">Mã xác thực khôi phục mật khẩu</h1>
              <p style="margin:0 0 10px 0;font-size:15px;line-height:1.6;color:#d2d2d2;">Xin chào <strong style="color:#ffffff;font-weight:600;">${escapedName}</strong>,</p>
              <p style="margin:0;font-size:15px;line-height:1.6;color:#d2d2d2;">Nhập chính xác mã OTP 6 chữ số bên dưới tại màn hình Khôi phục mật khẩu để xác nhận yêu cầu đặt lại mật khẩu của bạn.</p>
            </td>
          </tr>

          <!-- Sharp Focal OTP Specimen Plate -->
          <tr>
            <td class="cinora-pad-x" style="padding:0 32px 28px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="cinora-otp-plate" bgcolor="#000000" style="width:100%;background-color:#000000;border:1px solid #303030;border-radius:0px;border-collapse:collapse;">
                <tr>
                  <td align="center" class="cinora-otp-plate-pad" style="padding:26px 24px;">
                    <div style="font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#8f8f8f;margin-bottom:12px;">Mã xác thực một lần (OTP)</div>
                    <div class="cinora-otp-code" style="font-family:ui-monospace,'SFMono-Regular',Menlo,Consolas,'Liberation Mono',monospace;font-size:36px;font-weight:800;letter-spacing:0.28em;line-height:1.15;color:#ffffff;font-variant-numeric:tabular-nums;user-select:all;-webkit-user-select:all;padding-left:0.28em;">${escapedOtp}</div>
                    <div style="margin-top:14px;font-size:13px;line-height:1.5;color:#d2d2d2;">${expiryLineHtml}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Transaction Guardrails & Operational Rules -->
          <tr>
            <td class="cinora-pad-x" style="padding:22px 32px 24px;border-top:1px solid #303030;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;">
                <tr>
                  <td width="50%" valign="top" class="cinora-meta-col" style="padding-bottom:16px;padding-right:12px;">
                    <div style="font-size:12px;font-weight:500;color:#8f8f8f;margin-bottom:4px;">Số lần thử tối đa</div>
                    <div style="font-size:14px;font-weight:600;color:#ffffff;">5 lần nhập sai cho mỗi mã</div>
                  </td>
                  <td width="50%" valign="top" class="cinora-meta-col" style="padding-bottom:16px;">
                    <div style="font-size:12px;font-weight:500;color:#8f8f8f;margin-bottom:4px;">Tổng đài hỗ trợ chung</div>
                    <div style="font-size:14px;font-weight:600;color:#ffffff;">1900-CINORA</div>
                  </td>
                </tr>
              </table>

              <p style="margin:0 0 12px 0;font-size:13px;line-height:1.6;color:#d2d2d2;">
                <strong style="color:#ff6961;font-weight:600;">Lưu ý bảo mật:</strong> Tuyệt đối không chia sẻ mã OTP này với bất kỳ ai, kể cả nhân viên ${escapedBrand}. Chúng tôi không bao giờ gửi liên kết đặt lại mật khẩu qua email hay yêu cầu cung cấp mã qua điện thoại.
              </p>
              <p style="margin:0;font-size:13px;line-height:1.6;color:#8f8f8f;">
                Nếu bạn không thực hiện yêu cầu này, vui lòng bỏ qua email — mật khẩu và phiên đăng nhập hiện tại của bạn vẫn an toàn.
              </p>
            </td>
          </tr>

          <!-- Editorial Footer -->
          <tr>
            <td class="cinora-pad-x" bgcolor="#181818" style="padding:20px 32px 24px;background-color:#181818;border-top:1px solid #303030;">
              <p style="margin:0 0 6px 0;font-size:12px;line-height:1.5;color:#d2d2d2;font-weight:600;">${escapedBrand} &middot; Hệ thống đặt vé điện ảnh &amp; Trợ lý Buaa AI</p>
              <p style="margin:0;font-size:12px;line-height:1.6;color:#8f8f8f;">${supportFooterHtml}</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `${brandRaw} - Mã xác thực khôi phục mật khẩu`,
    '',
    `Xin chào ${safeNameRaw},`,
    `Mã OTP 6 chữ số của bạn là: ${params.otpCode}`,
    expiryCopyText,
    'Mỗi mã cho phép nhập sai tối đa 5 lần.',
    '',
    `Lưu ý bảo mật: Tuyệt đối không chia sẻ mã này với bất kỳ ai, kể cả nhân viên ${brandRaw}. ${brandRaw} không bao giờ gửi liên kết đặt lại mật khẩu hay yêu cầu đọc mã qua điện thoại.`,
    'Nếu bạn không thực hiện yêu cầu này, vui lòng bỏ qua email này.',
    supportLineText,
  ].join('\n');

  return {
    subject,
    html,
    text,
  };
}
