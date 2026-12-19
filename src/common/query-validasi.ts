import { applyDecorators, BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsOptional, IsString, Matches, MaxLength, Max, Min, registerDecorator } from 'class-validator';

/**
 * Dekorator DTO untuk query string. Tujuannya satu: nilai tak sah (enum tak dikenal, angka negatif/pecahan/raksasa, tanggal tak sah,
 * boolean aneh) ditolak 400 dengan pesan jelas di lapisan DTO, SEBELUM menyentuh Prisma (yang akan melempar PrismaClientValidationError).
 * Query kosong (`?page=`) dianggap tidak diisi, sama seperti perilaku lama (`page ? Number(page) : undefined`).
 */

/** Batas atas `page`: dengan pageSize <= 1000, skip = (page - 1) * pageSize tetap di bawah batas int4 Postgres. */
export const MAKS_HALAMAN = 100_000;
/** Batas atas `pageSize` untuk query yang tidak punya batas sendiri (service tetap boleh memotong lebih kecil). */
export const MAKS_UKURAN_HALAMAN = 1000;

const kosongJadiUndefined = (value: unknown): unknown => (typeof value === 'string' && value.trim() === '' ? undefined : value);

/** Teks bilangan bulat (opsional minus) menjadi number; selain itu NaN supaya `@IsInt` menolaknya (tanpa 0x10, 1e9, spasi). */
const keAngkaBulat = (value: unknown): unknown => {
  const v = kosongJadiUndefined(value);
  if (typeof v !== 'string') return v;
  return /^-?\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : Number.NaN;
};

/** Bilangan bulat opsional dalam [min, max]. Nilai di luar rentang atau bukan bilangan bulat = 400. */
export function QueryInt(min: number, max: number): PropertyDecorator {
  return applyDecorators(
    IsOptional(),
    Transform(({ value }) => keAngkaBulat(value)),
    IsInt({ message: ({ property }) => `${property} harus bilangan bulat` }),
    Min(min, { message: ({ property }) => `${property} minimal ${min}` }),
    Max(max, { message: ({ property }) => `${property} maksimal ${max}` })
  );
}

/** `page`: bilangan bulat 1..MAKS_HALAMAN. */
export const QueryHalaman = (): PropertyDecorator => QueryInt(1, MAKS_HALAMAN);

/** `pageSize`/`limit`: bilangan bulat 1..max. */
export const QueryUkuran = (max: number = MAKS_UKURAN_HALAMAN): PropertyDecorator => QueryInt(1, max);

/** Salah satu dari `nilai` persis (peka huruf besar-kecil). Kosong = tidak diisi. */
export function QueryEnum(nilai: readonly string[]): PropertyDecorator {
  return applyDecorators(
    IsOptional(),
    Transform(({ value }) => kosongJadiUndefined(value)),
    IsIn(nilai, { message: ({ property }) => `${property} harus salah satu dari: ${nilai.join(', ')}` })
  );
}

/** Tanggal YYYY-MM-DD yang benar-benar ada di kalender; "2026-02-30" dan "bukan-tanggal" ditolak. */
export function QueryTanggal(): PropertyDecorator {
  return applyDecorators(
    IsOptional(),
    Transform(({ value }) => kosongJadiUndefined(value)),
    Matches(/^\d{4}-\d{2}-\d{2}$/, { message: ({ property }) => `${property} harus berformat YYYY-MM-DD` }),
    IsISO8601({ strict: true, strictSeparator: true }, { message: ({ property }) => `${property} harus tanggal yang sah (YYYY-MM-DD)` })
  );
}

/** Teks bebas opsional (pencarian, nama kecamatan, id): harus SATU nilai teks (bukan array/objek), panjang <= max. Kosong = tidak diisi. */
export function QueryTeks(max = 100): PropertyDecorator {
  return applyDecorators(
    IsOptional(),
    Transform(({ value }) => kosongJadiUndefined(value)),
    IsString({ message: ({ property }) => `${property} harus berupa satu nilai teks` }),
    MaxLength(max, { message: ({ property }) => `${property} maksimal ${max} karakter` })
  );
}

/** Teks 'true' atau 'false' (boolean di query string). Selain itu 400. */
export function QueryBoolean(): PropertyDecorator {
  return QueryEnum(['true', 'false']);
}

const TANGGAL_SAJA = /^\d{4}-\d{2}-\d{2}$/;
const TAHUN_MIN = 1900;
const TAHUN_MAKS = 2200;

/**
 * Menguraikan tanggal dari query string menjadi Date, atau melempar 400. Menolak: bukan tanggal, tanggal yang tidak ada di kalender
 * ("2026-02-30" bergulir ke Maret di `new Date`), dan tahun di luar 1900..2200 (Date sah di JS tetapi membuat Prisma/Postgres galat).
 * `akhirHari` hanya berlaku untuk tanggal-saja (tanpa jam): true = 23:59:59.999 UTC, false = 00:00 UTC.
 */
export function parseTanggalQuery(raw: string, label: string, akhirHari = false): Date {
  const v = raw.trim();
  const d = TANGGAL_SAJA.test(v) ? new Date(`${v}T${akhirHari ? '23:59:59.999' : '00:00:00.000'}Z`) : new Date(v);
  const sah =
    !Number.isNaN(d.getTime()) &&
    (!TANGGAL_SAJA.test(v) || d.toISOString().slice(0, 10) === v) &&
    d.getUTCFullYear() >= TAHUN_MIN &&
    d.getUTCFullYear() <= TAHUN_MAKS;
  if (!sah) throw new BadRequestException(`${label} bukan tanggal yang sah`);
  return d;
}

/**
 * Tanggal ISO 8601 (tanggal saja atau dengan jam) di query: harus ada di kalender dan bertahun 1900..2200. Tahun di luar itu lolos
 * `IsISO8601` tetapi membuat Prisma melempar PrismaClientUnknownRequestError (tidak bisa mengubah DateTime). Kosong = tidak diisi.
 */
export function QueryTanggalWaktu(pesan?: string): PropertyDecorator {
  return (target: object, propertyName: string | symbol) => {
    applyDecorators(
      IsOptional(),
      Transform(({ value }) => kosongJadiUndefined(value)),
      IsISO8601({ strict: true }, { message: pesan ?? (({ property }) => `${property} harus berformat tanggal ISO 8601`) })
    )(target, propertyName);
    registerDecorator({
      name: 'tahunWajar',
      target: target.constructor,
      propertyName: propertyName as string,
      options: { message: pesan ?? (({ property }) => `${property} harus bertahun 1900 sampai 2200`) },
      validator: {
        validate(value: unknown) {
          if (typeof value !== 'string') return true; // jenis nilai diperiksa IsISO8601
          const d = new Date(value);
          return Number.isNaN(d.getTime()) || (d.getUTCFullYear() >= TAHUN_MIN && d.getUTCFullYear() <= TAHUN_MAKS);
        }
      }
    });
  };
}
