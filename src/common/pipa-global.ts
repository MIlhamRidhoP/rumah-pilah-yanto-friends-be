import { PipeTransform, ValidationPipe } from '@nestjs/common';
import { InputAnehPipe, QueryStringPipe } from './query-string.pipe';
import { validationExceptionFactory } from './validation-messages';

/**
 * Pipa global, urutan PENTING: QueryStringPipe (query array/objek -> 400), InputAnehPipe (NUL, surrogate tak berpasangan, kunci
 * `constructor`/`__proto__`/`prototype`, angka eksponen -> 400), baru ValidationPipe. Dipakai main.ts dan tes supaya identik.
 * A12: pesan galat validasi bawaan (Inggris) diterjemahkan; pesan kustom DTO dibiarkan.
 */
export function pipaGlobal(): PipeTransform[] {
  return [
    new QueryStringPipe(),
    new InputAnehPipe(),
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false, exceptionFactory: validationExceptionFactory })
  ];
}
