import { randomBytes } from 'node:crypto';
import { applyDecorators } from '@nestjs/common';
import { IsString, MaxLength, MinLength, registerDecorator, type ValidationOptions } from 'class-validator';

/** K5 (keputusan pemilik 17 Des, 9a): panjang sandi BARU. Login tidak memaksa akun lama berganti sandi. */
export const SANDI_MIN = 8;
export const SANDI_MAX = 128;

/** Daftar kecil sandi umum (huruf kecil). Cukup menolak tebakan paling murah; bukan pengganti pembatas laju. */
const SANDI_UMUM = new Set([
  '12345678',
  '123456789',
  '1234567890',
  '87654321',
  '11111111',
  '00000000',
  '12341234',
  '123123123',
  '1q2w3e4r',
  '1qaz2wsx',
  'qwertyui',
  'qwerty123',
  'qwertyuiop',
  'asdfghjk',
  'asdf1234',
  'abcd1234',
  'abc12345',
  'password',
  'password1',
  'password12',
  'password123',
  'passw0rd',
  'p@ssw0rd',
  'p@ssword',
  'iloveyou',
  'admin123',
  'admin1234',
  'welcome1',
  'letmein1',
  'rumahpilah',
  'rumahpilah1',
  'rumahpilah123',
  'rumahpilah2026',
  'banksampah',
  'banksampah123',
  'sampah123',
  'bandung123',
  'indonesia',
  'indonesia1',
  'indonesia123',
  'sandi123',
  'katasandi',
  'katasandi123'
]);

/** Kata dasar sandi umum: sandi = kata dasar + (angka/simbol di belakang) juga dianggap lemah (mis. Password1!, Admin2026). */
const KATA_DASAR_UMUM = new Set([
  'password',
  'passw0rd',
  'qwerty',
  'qwertyuiop',
  'admin',
  'administrator',
  'welcome',
  'letmein',
  'iloveyou',
  'rumahpilah',
  'banksampah',
  'sampah',
  'bandung',
  'indonesia',
  'sandi',
  'katasandi',
  'katakunci',
  'abc',
  'abcd',
  'abcdef',
  'monkey',
  'dragon',
  'master',
  'login',
  'user',
  'test',
  'asdf',
  'asdfgh',
  'zxcvbn',
  'zxcvbnm'
]);

const BARIS_PAPAN_KETIK = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1qaz2wsx', '1q2w3e4r'];

/** True bila setiap karakter berurutan naik atau turun satu kode (12345678, abcdefgh, 87654321). */
function deretanBerurutan(s: string): boolean {
  if (s.length < 4) return false;
  let naik = true;
  let turun = true;
  const angka = /^\d+$/.test(s);
  for (let i = 1; i < s.length; i++) {
    let d = s.charCodeAt(i) - s.charCodeAt(i - 1);
    // Deretan angka berputar (…890123…): selisih dihitung modulo 10.
    if (angka) d = ((d % 10) + 10) % 10 === 1 ? 1 : ((d % 10) + 10) % 10 === 9 ? -1 : d;
    if (d !== 1) naik = false;
    if (d !== -1) turun = false;
  }
  return naik || turun;
}

/**
 * True bila sandi lemah: sandi umum, kata dasar umum + ekor angka/simbol, satu karakter berulang, hanya 1-2 karakter berbeda
 * (Aaaa1111, abababab), deretan berurutan (12345678, abcdefgh), atau potongan baris papan ketik (qwertyui, asdfghjk; hanya bila seluruh sandi potongan itu, bukan sekadar awalan).
 */
export function sandiTerlaluUmum(sandi: string): boolean {
  const s = sandi.trim().toLowerCase();
  if (s.length === 0) return false;
  if (SANDI_UMUM.has(s)) return true;
  if (new Set(s).size <= 2) return true;
  if (deretanBerurutan(s)) return true;
  const dasar = s.replace(/[0-9!@#$%^&*._\-]+$/, '');
  // R2: papan ketik hanya bila SELURUH sandi (atau seluruhnya setelah ekor angka/simbol dibuang) adalah potongan satu baris, minimal
  // 6 karakter. Awalan saja tidak cukup: "Qwerty-Kuat-2026!" lolos, "qwertyui", "asdfghjk99" ditolak.
  if (BARIS_PAPAN_KETIK.some((baris) => (s.length >= 6 && baris.includes(s)) || (dasar.length >= 6 && baris.includes(dasar)))) return true;
  if (dasar !== s && KATA_DASAR_UMUM.has(dasar)) return true;
  // Ganti karakter "leet" umum (p@ssw0rd) lalu cek kata dasar lagi.
  const leet = dasar.replace(/@/g, 'a').replace(/0/g, 'o').replace(/1/g, 'i').replace(/\$/g, 's').replace(/3/g, 'e');
  return KATA_DASAR_UMUM.has(leet);
}

/** Dekorator DTO untuk SANDI BARU: string, 8-128 karakter, bukan sandi umum. */
export function SandiBaru(options?: ValidationOptions): PropertyDecorator {
  return applyDecorators(
    IsString({ message: 'Kata sandi wajib diisi' }),
    MinLength(SANDI_MIN, { message: `Kata sandi minimal ${SANDI_MIN} karakter` }),
    // Panjang efektif: spasi di pinggir tidak dihitung, jadi sandi yang hanya spasi atau kurang dari 8 setelah dipangkas ditolak.
    (target: object, propertyName: string | symbol) =>
      registerDecorator({
        name: 'sandiPanjangEfektif',
        target: target.constructor,
        propertyName: propertyName as string,
        options: { message: `Kata sandi minimal ${SANDI_MIN} karakter (spasi di awal/akhir tidak dihitung)`, ...options },
        validator: {
          validate(value: unknown) {
            return typeof value !== 'string' || value.trim().length >= SANDI_MIN;
          }
        }
      }),
    MaxLength(SANDI_MAX, { message: `Kata sandi maksimal ${SANDI_MAX} karakter` }),
    (target: object, propertyName: string | symbol) =>
      registerDecorator({
        name: 'sandiTidakUmum',
        target: target.constructor,
        propertyName: propertyName as string,
        options: { message: 'Kata sandi terlalu mudah ditebak. Pilih sandi lain yang lebih unik', ...options },
        validator: {
          validate(value: unknown) {
            return typeof value !== 'string' || !sandiTerlaluUmum(value);
          }
        }
      })
  );
}

/** Pemeriksa untuk jalur non-DTO (service atau skrip): true bila sandi baru memenuhi aturan. */
export function sandiBaruValid(sandi: string): boolean {
  return typeof sandi === 'string' && sandi.trim().length >= SANDI_MIN && sandi.length <= SANDI_MAX && !sandiTerlaluUmum(sandi);
}

/** Sandi sementara buatan sistem (base64url, 12 karakter); selalu memenuhi aturan sandi baru. */
export function buatSandiSementara(): string {
  for (;;) {
    const kandidat = randomBytes(9).toString('base64url');
    if (sandiBaruValid(kandidat)) return kandidat;
  }
}
