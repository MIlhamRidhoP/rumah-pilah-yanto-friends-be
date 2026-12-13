/**
 * Normalisasi nomor untuk tautan `wa.me` (PR 4). Hanya nomor Indonesia: awalan 0 menjadi 62, spasi/tanda hubung/titik/kurung dan `+`
 * di awal dibuang; `00` internasional dan nomor tanpa 0 awal (8xx) juga dikenali. Karakter lain (huruf, "ext") atau panjang di luar
 * 11 sampai 15 digit menghasilkan `null`, dan `null` berarti tombol WhatsApp disembunyikan.
 */
const ALLOWED = /^\+?[0-9\s().-]+$/;

export function normalizeWaNumber(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !ALLOWED.test(trimmed)) return null;
  let digits = trimmed.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  else if (digits.startsWith('8')) digits = `62${digits}`;
  return /^62[0-9]{9,13}$/.test(digits) ? digits : null;
}

/** `https://wa.me/<nomor>` atau `null` bila nomor kosong/tidak sah. Tanpa parameter teks (tidak ada data pesanan di tautan). */
export function waUrl(raw: string | null | undefined): string | null {
  const number = normalizeWaNumber(raw);
  return number ? `https://wa.me/${number}` : null;
}
