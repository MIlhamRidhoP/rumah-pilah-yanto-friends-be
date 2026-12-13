import { Transform } from 'class-transformer';
import { registerDecorator, type ValidationOptions } from 'class-validator';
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
