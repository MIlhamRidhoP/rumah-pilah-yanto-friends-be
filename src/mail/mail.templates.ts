/**
 * HTML email templates for Rumah Pilah.
 *
 * Written with table-based layout and inline styles because that is the only
 * markup Outlook/Gmail render consistently — no flexbox, grid, or <style> rules
 * that clients are free to strip. The logo is referenced as `cid:LOGO_CID` and
 * attached by MailService, which keeps the HTML body well under Gmail's ~102KB
 * clipping threshold (a base64 data URI would blow past it).
 */

export const LOGO_CID = 'logo-rumah-pilah';

const COLOR = {
  ink: '#0F1F14',
  ink2: '#2D3A33',
  muted: '#6B7B72',
  border: '#E8EFE9',
  surface: '#F4F7F3',
  card: '#FFFFFF',
  primary: '#1A5C2E',
  primary600: '#2D7A40',
  primary50: '#E8F2EC',
  gold: '#F4B324',
  goldSoft: '#FFF4D9',
  goldDeep: '#8A5B00',
  danger: '#D14343',
  dangerSoft: '#FBE8E8'
};

const FONT = "'Plus Jakarta Sans','Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const FONT_MONO = "'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace";

const SUPPORT_EMAIL = 'info@rumahpilah.org';

export interface MailContent {
  subject: string;
  html: string;
  text: string;
}

interface Notice {
  tone: 'warning' | 'danger';
  title: string;
  body: string;
}

interface LayoutOptions {
  /** Shown in the inbox preview line, right after the subject. */
  preheader: string;
  heading: string;
  /** Paragraphs of body copy, rendered above the code/notice blocks. */
  intro: string[];
  code?: { value: string; caption: string; expiryNote: string };
  notice?: Notice;
  /** Paragraphs rendered after the notice block. */
  outro?: string[];
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * One boxed character per digit — reads far better than a letter-spaced string.
 * Cells are deliberately narrow: a table cannot shrink below its min-content
 * width, so oversized boxes would force the whole email to scroll sideways on a
 * phone. Six cells at 46px total keep the block inside a 360px viewport, and the
 * `otp-cell` class lets the media query tighten it further on smaller screens.
 */
function renderCodeCells(code: string): string {
  return code
    .split('')
    .map(
      (char) => `
                <td align="center" style="padding:0 3px;">
                  <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                    <tr>
                      <td class="otp-cell" align="center" width="38" style="width:38px;height:52px;background-color:${COLOR.card};border:1px solid ${COLOR.primary50};border-radius:10px;font-family:${FONT_MONO};font-size:22px;line-height:52px;font-weight:700;color:${COLOR.primary};">${escapeHtml(char)}</td>
                    </tr>
                  </table>
                </td>`
    )
    .join('');
}

function renderCodeBlock(code: { value: string; caption: string; expiryNote: string }): string {
  return `
          <tr>
            <td class="side-pad" style="padding:8px 24px 0 24px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${COLOR.primary50};border-radius:16px;">
                <tr>
                  <td align="center" style="padding:24px 8px 8px 8px;font-family:${FONT};font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:${COLOR.primary600};">
                    ${escapeHtml(code.caption)}
                  </td>
                </tr>
                <tr>
                  <td align="center" style="padding:8px 4px 0 4px;">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                      <tr>${renderCodeCells(code.value)}
                      </tr>
                    </table>
                  </td>
                </tr>
                <tr>
                  <td align="center" style="padding:16px 16px 24px 16px;font-family:${FONT};font-size:13px;line-height:20px;color:${COLOR.muted};">
                    ${escapeHtml(code.expiryNote)}
                  </td>
                </tr>
              </table>
            </td>
          </tr>`;
}

function renderNotice(notice: Notice): string {
  const isDanger = notice.tone === 'danger';
  const bg = isDanger ? COLOR.dangerSoft : COLOR.goldSoft;
  const accent = isDanger ? COLOR.danger : COLOR.gold;
  const titleColor = isDanger ? COLOR.danger : COLOR.goldDeep;

  return `
          <tr>
            <td class="side-pad" style="padding:24px 24px 0 24px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${bg};border-radius:12px;">
                <tr>
                  <td width="4" style="width:4px;background-color:${accent};border-radius:12px 0 0 12px;">&nbsp;</td>
                  <td style="padding:16px 18px;">
                    <div style="font-family:${FONT};font-size:13px;line-height:18px;font-weight:700;color:${titleColor};padding-bottom:4px;">${escapeHtml(notice.title)}</div>
                    <div style="font-family:${FONT};font-size:13px;line-height:20px;color:${COLOR.ink2};">${escapeHtml(notice.body)}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>`;
}

function renderParagraphs(paragraphs: string[], topPadding: number): string {
  return paragraphs
    .map(
      (paragraph, index) => `
          <tr>
            <td class="side-pad" style="padding:${index === 0 ? topPadding : 12}px 24px 0 24px;font-family:${FONT};font-size:15px;line-height:24px;color:${COLOR.ink2};">
              ${escapeHtml(paragraph)}
            </td>
          </tr>`
    )
    .join('');
}

function renderLayout(options: LayoutOptions): string {
  const year = new Date().getFullYear();

  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="x-apple-disable-message-reformatting" />
  <meta name="color-scheme" content="light" />
  <meta name="supported-color-schemes" content="light" />
  <title>${escapeHtml(options.heading)}</title>
  <style>
    /* Progressive enhancement only: clients that strip <style> still get a layout
       that fits a 360px viewport from the inline styles alone. */
    @media only screen and (max-width: 420px) {
      .side-pad { padding-left: 12px !important; padding-right: 12px !important; }
      .otp-cell { width: 34px !important; font-size: 19px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:${COLOR.surface};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  <div style="display:none;font-size:1px;color:${COLOR.surface};line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${escapeHtml(options.preheader)}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${COLOR.surface};">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">

          <!-- Logo -->
          <tr>
            <td align="center" style="padding:0 0 24px 0;">
              <img src="cid:${LOGO_CID}" width="176" alt="Rumah Pilah" style="display:block;width:176px;max-width:176px;height:auto;border:0;outline:none;text-decoration:none;" />
            </td>
          </tr>

          <!-- Card -->
          <tr>
            <td>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${COLOR.card};border:1px solid ${COLOR.border};border-radius:20px;">

                <!-- Brand accent bar -->
                <tr>
                  <td height="5" style="height:5px;line-height:5px;font-size:0;background-color:${COLOR.primary};background-image:linear-gradient(135deg,${COLOR.primary} 0%,${COLOR.primary600} 55%,#57A56B 100%);border-radius:20px 20px 0 0;">&nbsp;</td>
                </tr>

                <tr>
                  <td class="side-pad" style="padding:32px 24px 0 24px;font-family:${FONT};font-size:22px;line-height:30px;font-weight:700;color:${COLOR.ink};">
                    ${escapeHtml(options.heading)}
                  </td>
                </tr>
${renderParagraphs(options.intro, 16)}
${options.code ? renderCodeBlock(options.code) : ''}
${options.notice ? renderNotice(options.notice) : ''}
${options.outro ? renderParagraphs(options.outro, 24) : ''}

                <!-- Sign-off -->
                <tr>
                  <td class="side-pad" style="padding:28px 24px 32px 24px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td height="1" style="height:1px;line-height:1px;font-size:0;background-color:${COLOR.border};">&nbsp;</td>
                      </tr>
                    </table>
                    <div style="padding-top:20px;font-family:${FONT};font-size:14px;line-height:22px;color:${COLOR.muted};">
                      Butuh bantuan? Balas pesan ini atau hubungi kami di
                      <a href="mailto:${SUPPORT_EMAIL}" style="color:${COLOR.primary600};text-decoration:none;font-weight:600;">${SUPPORT_EMAIL}</a>.
                    </div>
                    <div style="padding-top:16px;font-family:${FONT};font-size:14px;line-height:22px;color:${COLOR.ink2};">
                      Salam hangat,<br /><strong style="color:${COLOR.primary};">Tim Rumah Pilah</strong>
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td align="center" style="padding:24px 16px 8px 16px;font-family:${FONT};font-size:12px;line-height:19px;color:${COLOR.muted};">
              Email ini dikirim otomatis oleh sistem Rumah Pilah.<br />
              Jika Anda tidak merasa melakukan permintaan ini, Anda dapat mengabaikannya dengan aman.
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:0 16px 8px 16px;font-family:${FONT};font-size:12px;line-height:19px;color:${COLOR.muted};">
              &copy; ${year} Rumah Pilah &middot; Kelola sampah komunitas dengan lebih rapi
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/** Plain-text alternative — some clients and spam filters read this instead of the HTML. */
function renderText(lines: string[]): string {
  return [
    ...lines,
    '',
    '—',
    'Tim Rumah Pilah',
    `Butuh bantuan? Hubungi ${SUPPORT_EMAIL}`,
    'Email ini dikirim otomatis, mohon jangan dibalas dengan informasi sensitif.'
  ].join('\n');
}

export function verificationEmail(otp: string, ttlMinutes = 10): MailContent {
  return {
    subject: 'Kode verifikasi email Rumah Pilah',
    html: renderLayout({
      preheader: `${otp} adalah kode verifikasi email Anda. Berlaku ${ttlMinutes} menit.`,
      heading: 'Satu langkah lagi, akun Anda siap',
      intro: [
        'Terima kasih sudah bergabung dengan Rumah Pilah. Masukkan kode di bawah ini pada halaman verifikasi untuk mengaktifkan akun Anda.'
      ],
      code: {
        value: otp,
        caption: 'Kode verifikasi email',
        expiryNote: `Kode berlaku selama ${ttlMinutes} menit sejak email ini dikirim dan hanya dapat digunakan satu kali.`
      },
      notice: {
        tone: 'warning',
        title: 'Jaga kerahasiaan kode Anda',
        body: 'Tim Rumah Pilah tidak pernah meminta kode ini melalui telepon, WhatsApp, atau pesan lainnya. Jangan bagikan kepada siapa pun.'
      },
      outro: ['Setelah terverifikasi, Anda bisa langsung mencatat setoran sampah dan memantau kontribusi komunitas Anda.']
    }),
    text: renderText([
      'Satu langkah lagi, akun Anda siap.',
      '',
      'Terima kasih sudah bergabung dengan Rumah Pilah. Masukkan kode berikut pada halaman verifikasi untuk mengaktifkan akun Anda.',
      '',
      `Kode verifikasi email: ${otp}`,
      '',
      `Kode berlaku selama ${ttlMinutes} menit sejak email ini dikirim dan hanya dapat digunakan satu kali.`,
      '',
      'Jaga kerahasiaan kode Anda. Tim Rumah Pilah tidak pernah meminta kode ini melalui telepon, WhatsApp, atau pesan lainnya.'
    ])
  };
}

export function passwordResetEmail(otp: string, ttlMinutes = 10): MailContent {
  return {
    subject: 'Kode reset kata sandi Rumah Pilah',
    html: renderLayout({
      preheader: `${otp} adalah kode reset kata sandi Anda. Berlaku ${ttlMinutes} menit.`,
      heading: 'Atur ulang kata sandi Anda',
      intro: [
        'Kami menerima permintaan untuk mengatur ulang kata sandi akun Rumah Pilah Anda. Gunakan kode di bawah ini untuk melanjutkan.'
      ],
      code: {
        value: otp,
        caption: 'Kode reset kata sandi',
        expiryNote: `Kode berlaku selama ${ttlMinutes} menit sejak email ini dikirim dan hanya dapat digunakan satu kali.`
      },
      notice: {
        tone: 'warning',
        title: 'Tidak merasa meminta ini?',
        body: 'Abaikan email ini dan kata sandi Anda akan tetap aman. Untuk berjaga-jaga, pertimbangkan mengganti kata sandi Anda secara berkala.'
      }
    }),
    text: renderText([
      'Atur ulang kata sandi Anda.',
      '',
      'Kami menerima permintaan untuk mengatur ulang kata sandi akun Rumah Pilah Anda. Gunakan kode berikut untuk melanjutkan.',
      '',
      `Kode reset kata sandi: ${otp}`,
      '',
      `Kode berlaku selama ${ttlMinutes} menit sejak email ini dikirim dan hanya dapat digunakan satu kali.`,
      '',
      'Jika Anda tidak merasa meminta ini, abaikan email ini dan kata sandi Anda akan tetap aman.'
    ])
  };
}

export function passwordChangedEmail(): MailContent {
  return {
    subject: 'Kata sandi Rumah Pilah Anda telah diubah',
    html: renderLayout({
      preheader: 'Kata sandi akun Rumah Pilah Anda baru saja diperbarui.',
      heading: 'Kata sandi Anda berhasil diubah',
      intro: [
        'Kata sandi akun Rumah Pilah Anda baru saja diperbarui. Demi keamanan, semua sesi masuk sebelumnya di perangkat lain telah keluar otomatis. Anda kini dapat masuk menggunakan kata sandi yang baru.'
      ],
      notice: {
        tone: 'danger',
        title: 'Bukan Anda yang melakukannya?',
        body: `Segera hubungi petugas komunitas Anda atau kirim email ke ${SUPPORT_EMAIL} agar akun Anda dapat kami amankan.`
      },
      outro: ['Tips: gunakan kata sandi yang unik dan tidak dipakai di layanan lain untuk menjaga keamanan akun Anda.']
    }),
    text: renderText([
      'Kata sandi Anda berhasil diubah.',
      '',
      'Kata sandi akun Rumah Pilah Anda baru saja diperbarui. Demi keamanan, semua sesi masuk sebelumnya di perangkat lain telah keluar otomatis. Anda kini dapat masuk menggunakan kata sandi yang baru.',
      '',
      `Jika bukan Anda yang melakukannya, segera hubungi petugas komunitas Anda atau kirim email ke ${SUPPORT_EMAIL} agar akun Anda dapat kami amankan.`
    ])
  };
}
