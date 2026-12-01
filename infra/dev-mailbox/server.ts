import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

interface CapturedEmail {
  id: string;
  receivedAt: string;
  from: string;
  replyTo?: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  otpCode: string | null;
}

const MAX_STORED_EMAILS = 100;
const MAX_BODY_BYTES = 256 * 1024;

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function extractOtpCode(text: string, html: string): string | null {
  const fromText = /\b(\d{6})\b/.exec(text);
  if (fromText?.[1]) return fromText[1];
  const fromHtml = />(\d{6})</.exec(html);
  return fromHtml?.[1] ?? null;
}

async function readBoundedBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function renderHtmlDashboard(emails: readonly CapturedEmail[]): string {
  const cards =
    emails.length === 0
      ? '<p class="empty">Chưa có email nào được gửi. Hãy thử yêu cầu mã OTP tại <a href="http://localhost:3000/auth/forgot-password">localhost:3000/auth/forgot-password</a>.</p>'
      : emails
          .map(
            (mail) => `<article class="card">
  <header class="card-head">
    <div>
      <div class="subject">${escapeHtml(mail.subject)}</div>
      <div class="meta">Tới: <strong>${escapeHtml(mail.to.join(', '))}</strong> &middot; Từ: ${escapeHtml(mail.from)} &middot; ${escapeHtml(mail.receivedAt)}</div>
    </div>
    ${mail.otpCode ? `<div class="otp-box"><span>OTP:</span><code>${escapeHtml(mail.otpCode)}</code></div>` : ''}
  </header>
  <pre class="body">${escapeHtml(mail.text || mail.html)}</pre>
</article>`
          )
          .join('\n');

  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="3" />
  <title>Cinora Dev Mailbox (Mock Resend)</title>
  <style>
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #0d0d11; color: #f4f4f6; }
    main { max-width: 860px; margin: 0 auto; padding: 24px 16px 48px; }
    .top { display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; align-items: center; border-bottom: 1px solid #262632; padding-bottom: 16px; margin-bottom: 20px; }
    h1 { margin: 0; font-size: 20px; }
    .sub { color: #a1a1b5; font-size: 13px; margin-top: 4px; }
    .actions { display: flex; gap: 8px; }
    .btn { background: #1e1e28; color: #fff; border: 1px solid #38384a; padding: 8px 12px; border-radius: 8px; font-size: 13px; cursor: pointer; text-decoration: none; }
    .btn-danger { border-color: #7f1d1d; background: #2c1215; color: #fecaca; }
    .card { background: #15151d; border: 1px solid #272736; border-radius: 12px; padding: 16px; margin-bottom: 14px; }
    .card-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 10px; }
    .subject { font-weight: 700; font-size: 15px; }
    .meta { font-size: 12px; color: #a1a1b5; margin-top: 4px; }
    .otp-box { display: flex; align-items: center; gap: 8px; background: #291116; border: 1px solid #e11d48; border-radius: 8px; padding: 6px 12px; }
    .otp-box span { font-size: 12px; color: #fda4af; }
    .otp-box code { font-size: 22px; font-weight: 800; letter-spacing: 3px; color: #fff; user-select: all; }
    .body { margin: 0; white-space: pre-wrap; word-break: break-word; background: #0f0f15; padding: 12px; border-radius: 8px; border: 1px solid #232330; font-size: 13px; line-height: 1.5; color: #d4d4df; }
    .empty { color: #a1a1b5; background: #15151d; padding: 20px; border-radius: 12px; border: 1px dashed #323244; }
    .empty a { color: #fb7185; }
  </style>
</head>
<body>
  <main>
    <div class="top">
      <div>
        <h1>Cinora Dev Mailbox (Mock Resend API)</h1>
        <div class="sub">Tự làm mới mỗi 3 giây &middot; Hộp thư nội bộ chỉ dùng kiểm thử local (không gửi ra Internet)</div>
      </div>
      <div class="actions">
        <a class="btn" href="/">Làm mới</a>
        <form method="POST" action="/api/emails/clear" style="margin:0">
          <button class="btn btn-danger" type="submit">Xóa hộp thư</button>
        </form>
      </div>
    </div>
    ${cards}
  </main>
</body>
</html>`;
}

export async function startDevMailboxServer(port = 4025, bindHost = '127.0.0.1') {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('dev-mailbox must never run when NODE_ENV=production.');
  }

  const emails: CapturedEmail[] = [];
  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { status: 'ok', count: emails.length });
      return;
    }

    if (method === 'POST' && pathname === '/emails') {
      const raw = await readBoundedBody(req);
      if (raw === null) {
        sendJson(res, 413, { message: 'Payload too large' });
        return;
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { message: 'Invalid JSON' });
        return;
      }

      const id = `dev_resend_${crypto.randomUUID()}`;
      const to = Array.isArray(payload.to) ? payload.to.map(String) : [];
      const text = typeof payload.text === 'string' ? payload.text : '';
      const html = typeof payload.html === 'string' ? payload.html : '';

      emails.unshift({
        id,
        receivedAt: new Date().toISOString(),
        from: typeof payload.from === 'string' ? payload.from : 'Cinora <no-reply@cinora.vn>',
        replyTo: typeof payload.reply_to === 'string' ? payload.reply_to : undefined,
        to,
        subject: typeof payload.subject === 'string' ? payload.subject : '(no subject)',
        text,
        html,
        otpCode: extractOtpCode(text, html),
      });
      if (emails.length > MAX_STORED_EMAILS) emails.length = MAX_STORED_EMAILS;

      sendJson(res, 200, { id });
      return;
    }

    if (method === 'GET' && pathname === '/api/emails') {
      sendJson(res, 200, { emails });
      return;
    }

    if (method === 'POST' && pathname === '/api/emails/clear') {
      emails.length = 0;
      const accept = req.headers.accept ?? '';
      if (accept.includes('application/json')) {
        sendJson(res, 200, { cleared: true });
      } else {
        res.writeHead(303, { location: '/' });
        res.end();
      }
      return;
    }

    if (method === 'GET' && pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      });
      res.end(renderHtmlDashboard(emails));
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  });

  await new Promise<void>((resolve) => server.listen(port, bindHost, resolve));
  const addr = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://${bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const port = Number.parseInt(process.env.DEV_MAILBOX_PORT ?? '4025', 10);
  const bindHost = process.env.DEV_MAILBOX_BIND_HOST ?? '127.0.0.1';
  const started = await startDevMailboxServer(port, bindHost);
  console.info(JSON.stringify({ component: 'dev-mailbox', step: 'startup', baseUrl: started.baseUrl }));
}
