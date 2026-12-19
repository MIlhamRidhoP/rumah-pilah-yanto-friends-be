import { Transform } from 'class-transformer';
import { registerDecorator, ValidateIf, type ValidationOptions } from 'class-validator';
import { normalizeWaNumber } from '../market/market-phone';

/** Batas atas kolom Postgres `integer` (int4). Nilai di atasnya membuat Prisma melempar galat 500 (C20). */
export const INT4_MAX = 2_147_483_647;

/** Batas atas kolom `Decimal(12, 2)` (harga katalog) dalam rupiah bulat. */
export const DECIMAL_12_2_MAX = 9_999_999_999;

/** Dekorator DTO: pangkas spasi di awal dan akhir teks SEBELUM divalidasi (ValidationPipe memakai `transform: true`). */
export function Trim(): PropertyDecorator {
  return Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
}

/**
 * K3: nama (profil, komunitas, produk, hadiah, event) tidak boleh memuat `<` atau `>`, supaya tag HTML/skrip tidak tersimpan di data
 * dan ekspor. Isi post/komentar sengaja dibiarkan (FE meng-escape). Null/undefined/bukan-string diserahkan ke validator lain.
 */
export function TanpaTandaKurung(options?: ValidationOptions): PropertyDecorator {
  return (target: object, propertyName: string | symbol) => {
    registerDecorator({
      name: 'tanpaTandaKurung',
      target: target.constructor,
      propertyName: propertyName as string,
      options: { message: 'Nama tidak boleh memuat karakter < atau >', ...options },
      validator: {
        validate(value: unknown) {
          return typeof value !== 'string' || !/[<>]/.test(value);
        }
      }
    });
    // B-10: nama juga tidak boleh memuat karakter kendali, pengarah teks (bidi), atau karakter lebar-nol yang menyamarkan nama.
    registerDecorator({
      name: 'tanpaKarakterTakTampak',
      target: target.constructor,
      propertyName: propertyName as string,
      options: { message: 'Nama tidak boleh memuat karakter kendali atau karakter tak terlihat', ...options },
      validator: {
        validate(value: unknown) {
          return typeof value !== 'string' || (!KARAKTER_TAK_TAMPAK.test(value) && !variationSelectorMenyamar(value));
        }
      }
    });
  };
}

/**
 * Karakter kendali C0/C1, bidi (U+202A-202E, U+2066-2069, U+200E/200F, U+061C), lebar-nol (U+200B-200D, U+FEFF), dan karakter tak
 * terlihat lain yang dipakai menyamarkan nama (N-4): U+2060-2064 (word joiner dan operator tak terlihat), U+00AD (soft hyphen),
 * U+180E, U+3164/U+115F/U+1160/U+FFA0 (pengisi Hangul), U+2800 (braille kosong), U+034F (combining grapheme joiner),
 * tag Unicode U+E0000-E007F, dan variation selector tambahan U+E0100-E01EF.
 * Variation selector U+FE00-FE0E ditolak. U+FE0F (dipakai emoji, mis. hati merah) hanya diizinkan tepat setelah piktograf emoji atau dasar
 * keycap (0-9, #, *); selain itu ditolak (lihat `variationSelectorMenyamar`), jadi nama yang hanya berisi FE0F juga ditolak.
 */
export const KARAKTER_TAK_TAMPAK =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u2800\u3164\uFEFF\uFFA0\u{E0000}-\u{E007F}]|\u034F|[\uFE00-\uFE0E]|[\u{E0100}-\u{E01EF}]/u;

/** True bila ada U+FE0F yang TIDAK menempel pada piktograf emoji/dasar keycap: dipakai menyamarkan nama atau membuatnya tampak kosong. */
export function variationSelectorMenyamar(s: string): boolean {
  if (!s.includes('\uFE0F')) return false;
  return s.replace(/(?:\p{Extended_Pictographic}|[0-9#*])\uFE0F/gu, '').includes('\uFE0F');
}

/**
 * Pengganti `@IsOptional()` untuk kolom yang TIDAK boleh null: hanya `undefined` yang berarti "tidak diisi". `@IsOptional()` juga
 * meloloskan `null` sehingga validator lain dilewati dan Prisma menulis null ke kolom wajib (500). Pakai `@IsOptional()` hanya bila
 * null memang berarti "kosongkan".
 */
export function OptionalNotNull(): PropertyDecorator {
  return ValidateIf((_o, value) => value !== undefined);
}

/**
 * Nomor telepon Indonesia (D21): kosong atau null tetap boleh (artinya dikosongkan); selain itu harus bisa dinormalkan ke nomor
 * `62...` oleh `normalizeWaNumber` (aturan yang sama dengan tombol WhatsApp), jadi "abc" atau "123" ditolak.
 */
export function IsPhoneId(options?: ValidationOptions): PropertyDecorator {
  return (target: object, propertyName: string | symbol) => {
    registerDecorator({
      name: 'isPhoneId',
      target: target.constructor,
      propertyName: propertyName as string,
      options: { message: 'Nomor telepon tidak valid. Gunakan nomor Indonesia, mis. 081234567890', ...options },
      validator: {
        validate(value: unknown) {
          if (value === null || value === undefined) return true;
          if (typeof value !== 'string') return false;
          if (value.trim() === '') return true;
          return normalizeWaNumber(value) !== null;
        }
      }
    });
  };
}
