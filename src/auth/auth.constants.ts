export const OTP_TTL_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_REQUEST_MAX_PER_HOUR = 3;
// Total percobaan OTP salah per akun dalam satu jam, dijumlah lintas semua kode (lupa sandi dan verifikasi email dihitung terpisah).
// Dinaikkan ke 30 (B-5) supaya penyerang dari satu IP tidak bisa mengunci reset sandi korban; yang menahan penyerang adalah batas per IP.
export const OTP_MAX_FAILED_PER_HOUR = 30;
// Percobaan OTP salah per (akun + IP) per jam; harus lebih kecil daripada OTP_MAX_ATTEMPTS agar satu IP tidak menghanguskan OTP.
export const OTP_MAX_FAILED_PER_IP_PER_HOUR = OTP_MAX_ATTEMPTS - 1;
export const RESET_TOKEN_TTL = '10m';
// A07: token unggah foto pendaftaran komunitas (dikembalikan POST /komunitas/register). Scope khusus, terikat komunitasId.
export const KOMUNITAS_PHOTO_UPLOAD_SCOPE = 'komunitas_photo_upload';
export const KOMUNITAS_PHOTO_UPLOAD_TTL = '30m';

// Used in place of a random OTP while MailService has no RESEND_API_KEY configured,
// so email/OTP flows stay testable without real email delivery. Remove once email is set up.
export const DEV_STATIC_OTP = '123456';
