import { BadRequestException } from '@nestjs/common';
import { startOfMonthWib, WIB_OFFSET_MS } from '../common/report-metrics';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Awal (00:00 WIB) atau akhir (23:59:59.999 WIB) sebuah tanggal `YYYY-MM-DD`; selain itu string ISO apa adanya. null bila kosong. */
export function parseWibBoundary(raw: string | undefined, end: boolean, label: string): Date | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  const d = DATE_ONLY.test(v) ? new Date(`${v}T${end ? '23:59:59.999' : '00:00:00.000'}+07:00`) : new Date(v);
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1900 || d.getUTCFullYear() > 2200)
    throw new BadRequestException(`${label} tidak valid`);
  // Putaran-balik: "2026-02-30" lolos `new Date` (bergulir ke Maret) tetapi bukan tanggal yang ada.
  if (DATE_ONLY.test(v) && wibDay(d) !== v) throw new BadRequestException(`${label} tidak valid`);
  return d;
}

/** Rentang opsional (keduanya boleh kosong). 400 bila awal melewati akhir. */
export function parseOptionalRange(dateFrom?: string, dateTo?: string): { from: Date | null; to: Date | null } {
  const from = parseWibBoundary(dateFrom, false, 'dateFrom');
  const to = parseWibBoundary(dateTo, true, 'dateTo');
  if (from && to && from > to) throw new BadRequestException('dateFrom tidak boleh melewati dateTo');
  return { from, to };
}

/** Rentang bawaan = bulan berjalan WIB bila kosong. */
export function parseRangeOrMonth(dateFrom: string | undefined, dateTo: string | undefined, now: Date): { from: Date; to: Date } {
  const r = parseOptionalRange(dateFrom, dateTo);
  const monthStart = startOfMonthWib(now, 0);
  const from = r.from ?? monthStart;
  const to = r.to ?? now;
  if (from > to) throw new BadRequestException('dateFrom tidak boleh melewati dateTo');
  return { from, to };
}

/** `YYYY-MM-DD` menurut kalender WIB. */
export const wibDay = (d: Date): string => new Date(d.getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);

/** Batas atas `page`: skip = (page - 1) * pageSize harus muat di int4 Postgres; di atasnya Prisma melempar PrismaClientValidationError. */
export const MAKS_HALAMAN_ADMIN = 100_000;

function bulatSah(raw: unknown, label: string, min: number, max: number): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const t = typeof raw === 'string' ? raw.trim() : raw;
  if (typeof t !== 'number' && !(typeof t === 'string' && /^-?\d{1,15}$/.test(t)))
    throw new BadRequestException(`${label} harus bilangan bulat`);
  const n = Number(t);
  if (!Number.isInteger(n)) throw new BadRequestException(`${label} harus bilangan bulat`);
  if (n < min) throw new BadRequestException(`${label} minimal ${min}`);
  if (n > max) throw new BadRequestException(`${label} maksimal ${max}`);
  return n;
}

/**
 * Halaman dan ukuran halaman dari query. Kosong = bawaan (1 dan 20). Nilai yang ada tetapi tak sah (bukan bilangan bulat, < 1,
 * `page` > MAKS_HALAMAN_ADMIN) = 400; `pageSize` di atas `max` dipotong ke `max` (perilaku lama).
 */
export function pagingOf(page: unknown, pageSize: unknown, max = 100): { page: number; pageSize: number } {
  const p = bulatSah(page, 'page', 1, MAKS_HALAMAN_ADMIN);
  const s = bulatSah(pageSize, 'pageSize', 1, Number.MAX_SAFE_INTEGER);
  return { page: p ?? 1, pageSize: s === null ? 20 : Math.min(s, max) };
}
