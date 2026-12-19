import { ArgumentMetadata, BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

/** Tipe metatype yang berarti "bukan DTO kelas": `string | undefined` dan antarmuka TS tampil sebagai Object saat refleksi. */
const METATYPE_BUKAN_DTO = new Set<unknown>([String, Number, Boolean, Object, undefined]);

/**
 * Pipa global untuk query tanpa DTO kelas. Express/qs mengubah `?a=1&a=2` menjadi array dan `?a[b]=1` menjadi objek;
 * kode yang memanggil `.trim()`/`.split()`/`Number()` pada nilai itu melempar TypeError atau menghasilkan NaN (500). Di sini nilai non-teks ditolak 400:
 *  - `@Query('nama') x?: string` atau `string | undefined` (metatype String atau Object/undefined), juga Number/Boolean;
 *  - `@Query() q: AntarmukaTS` (metatype Object): tiap nilai pada tingkat pertama harus teks.
 * Dikecualikan: metatype Array (memang menerima array) dan kelas DTO (divalidasi oleh ValidationPipe).
 * Pasang SEBELUM ValidationPipe.
 */
@Injectable()
export class QueryStringPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    if (metadata.type !== 'query' || !METATYPE_BUKAN_DTO.has(metadata.metatype)) return value;
    if (metadata.data) {
      if (value !== undefined && typeof value !== 'string') {
        throw new BadRequestException(`Parameter "${metadata.data}" harus berupa satu nilai teks`);
      }
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value)) {
        if (v !== undefined && typeof v !== 'string') throw new BadRequestException(`Parameter "${k}" harus berupa satu nilai teks`);
      }
    }
    return value;
  }
}

/** Kunci objek yang menimpa/menyusupi prototipe: ditolak di body mana pun (N-2). */
const KUNCI_TERLARANG = new Set(['constructor', '__proto__', 'prototype']);

/** True bila string memuat surrogate UTF-16 tak berpasangan (mis. "\ud800"): Postgres/JSON menolaknya dan Prisma melempar 500 (N-1). */
function tidakWellFormed(s: string): boolean {
  const fn = (String.prototype as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof fn === 'function') return !fn.call(s);
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}

/** Nilai biner/berkas (Buffer, Uint8Array, aliran, objek berkas multer) tidak ditelusuri: bisa berukuran MB dan bukan teks (R4). */
function nilaiBiner(v: object): boolean {
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return true;
  const o = v as { pipe?: unknown; buffer?: unknown; fieldname?: unknown };
  if (typeof o.pipe === 'function') return true; // Stream
  return typeof o.fieldname === 'string' && o.buffer !== undefined; // berkas multer
}

/**
 * Pipa global untuk input aneh yang lolos validator DTO lalu membuat Postgres/Prisma melempar 500:
 *  - karakter NUL (`\u0000`) di string mana pun (body, query, param): Postgres menolaknya (22021);
 *  - surrogate UTF-16 tak berpasangan (`"\ud800"`), di nilai maupun kunci: lolos validator lalu membuat JSON/Postgres melempar 500 (N-1);
 *  - kunci `constructor`, `__proto__`, `prototype` di objek mana pun: membuat kode yang membaca objek sebagai peta melempar 500 (N-2);
 *  - angka berbentuk eksponen (mis. 1e-9, 1e21): lolos `maxDecimalPlaces` class-validator (toString memakai notasi `e`)
 *    tetapi ditolak kolom Decimal. Tidak ada kolom yang butuh angka sekecil/sebesar itu.
 * Pasang SEBELUM ValidationPipe. Berkas (multipart) tidak melewati pipa ini karena bukan @Body objek biasa.
 */
@Injectable()
export class InputAnehPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    if (metadata.type === 'custom') return value;
    this.periksa(value, 0);
    return value;
  }

  private periksa(v: unknown, depth: number): void {
    if (depth > 32) throw new BadRequestException('Struktur data terlalu dalam');
    if (typeof v === 'string') {
      this.periksaTeks(v);
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v) || /e/i.test(String(v))) throw new BadRequestException('Angka tidak valid: terlalu kecil atau terlalu besar');
    } else if (Array.isArray(v)) {
      for (const item of v) this.periksa(item, depth + 1);
    } else if (v && typeof v === 'object') {
      if (nilaiBiner(v)) return;
      for (const [k, item] of Object.entries(v)) {
        if (KUNCI_TERLARANG.has(k)) throw new BadRequestException('Nama kolom tidak diizinkan');
        this.periksaTeks(k);
        this.periksa(item, depth + 1);
      }
    }
  }

  private periksaTeks(s: string): void {
    if (s.includes('\u0000')) throw new BadRequestException('Teks tidak boleh memuat karakter NUL');
    if (tidakWellFormed(s)) throw new BadRequestException('Teks memuat karakter Unicode yang tidak valid');
  }
}
