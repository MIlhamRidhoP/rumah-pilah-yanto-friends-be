import { BadRequestException } from '@nestjs/common';
import type { ValidationError } from 'class-validator';

/**
 * A12: pesan galat validasi DTO dalam bahasa Indonesia. class-validator memakai pesan bawaan Inggris ("name must be shorter than or
 * equal to 120 characters") untuk dekorator tanpa `message`; pesan itu diterjemahkan di sini. Pesan kustom DTO (sudah Indonesia)
 * dibiarkan apa adanya. Bentuk respons tetap: 400 dengan `message` berupa daftar teks (filter global menggabungkannya).
 */

/** Nama kolom yang sering muncul; selain ini dipakai nama propertinya (mis. "lines.0.qty"). */
const FIELD_LABEL: Record<string, string> = {
  name: 'Nama',
  email: 'Email',
  password: 'Kata sandi',
  newPassword: 'Kata sandi baru',
  currentPassword: 'Kata sandi lama',
  phone: 'Nomor telepon',
  title: 'Judul',
  description: 'Deskripsi',
  notes: 'Catatan',
  note: 'Catatan',
  reason: 'Alasan',
  qty: 'Jumlah',
  price: 'Harga',
  page: 'Halaman',
  pageSize: 'Ukuran halaman',
  otp: 'Kode OTP',
  address: 'Alamat',
  content: 'Isi'
};

/** Pesan bawaan class-validator selalu diawali nama properti lalu "must"/"should"/"has to" (atau "each value in ..."). */
const DEFAULT_MESSAGE = /^(each value in )?(nested property )?\S+ (must|should|has to)\b/i;

function numbersIn(message: string): string[] {
  return message.match(/-?\d+(\.\d+)?/g) ?? [];
}

function labelOf(path: string): string {
  const last = path.split('.').pop() ?? path;
  const label = FIELD_LABEL[last];
  return label ? (path.includes('.') ? `${label} (${path})` : label) : path;
}

function translate(constraint: string, english: string, path: string): string {
  const f = labelOf(path);
  const n = numbersIn(english);
  const each = /^each value in /i.test(english) ? 'Setiap nilai di ' : '';
  const subject = each ? `${each}${f}` : f;
  switch (constraint) {
    case 'isString':
      return `${subject} harus berupa teks`;
    case 'maxLength':
      return `${subject} maksimal ${n.at(-1) ?? ''} karakter`;
    case 'minLength':
      return `${subject} minimal ${n.at(-1) ?? ''} karakter`;
    case 'length':
      return `${subject} harus ${n[0] ?? ''} sampai ${n[1] ?? ''} karakter`;
    case 'min':
      return `${subject} minimal ${n.at(-1) ?? ''}`;
    case 'max':
      return `${subject} maksimal ${n.at(-1) ?? ''}`;
    case 'isPositive':
      return `${subject} harus lebih dari 0`;
    case 'isInt':
      return `${subject} harus bilangan bulat`;
    case 'isNumber':
    case 'isNumberString':
      return `${subject} harus berupa angka`;
    case 'isIn':
    case 'isEnum': {
      const allowed = english.split(':').slice(1).join(':').trim();
      return allowed ? `${subject} harus salah satu dari: ${allowed}` : `${subject} berisi nilai yang tidak dikenal`;
    }
    case 'isNotEmpty':
    case 'isDefined':
      return `${subject} wajib diisi`;
    case 'isEmail':
      return `${subject} harus alamat email yang valid`;
    case 'isBoolean':
      return `${subject} harus bernilai benar atau salah`;
    case 'isArray':
      return `${subject} harus berupa daftar`;
    case 'arrayMaxSize':
      return `${subject} berisi paling banyak ${n.at(-1) ?? ''} item`;
    case 'arrayMinSize':
      return `${subject} berisi paling sedikit ${n.at(-1) ?? ''} item`;
    case 'arrayUnique':
      return `${subject} tidak boleh berisi nilai ganda`;
    case 'isDateString':
    case 'isIso8601':
    case 'isDate':
      return `${subject} harus tanggal yang valid`;
    case 'isUrl':
      return `${subject} harus URL yang valid`;
    case 'isObject':
    case 'nestedValidation':
      return `${subject} harus berupa objek`;
    case 'matches':
      return `${subject} formatnya tidak valid`;
    case 'isUuid':
      return `${subject} harus ID yang valid`;
    case 'whitelistValidation':
      return `${subject} tidak dikenal`;
    default:
      return `${subject} tidak valid`;
  }
}

/** Semua pesan dari pohon galat (termasuk objek bertingkat, mis. baris setoran), dengan jalur kolom "lines.0.qty". */
export function validationMessages(errors: ValidationError[], parentPath = ''): string[] {
  return errors.flatMap((error) => {
    const path = parentPath ? `${parentPath}.${error.property}` : error.property;
    const own = Object.entries(error.constraints ?? {}).map(([constraint, message]) =>
      DEFAULT_MESSAGE.test(message) ? translate(constraint, message, path) : message
    );
    return [...own, ...validationMessages(error.children ?? [], path)];
  });
}

export function validationExceptionFactory(errors: ValidationError[]): BadRequestException {
  return new BadRequestException(validationMessages(errors));
}
