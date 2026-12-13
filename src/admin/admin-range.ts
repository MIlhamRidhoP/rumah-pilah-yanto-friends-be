import { BadRequestException } from '@nestjs/common';
import { startOfMonthWib, WIB_OFFSET_MS } from '../common/report-metrics';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Awal (00:00 WIB) atau akhir (23:59:59.999 WIB) sebuah tanggal `YYYY-MM-DD`; selain itu string ISO apa adanya. null bila kosong. */
export function parseWibBoundary(raw: string | undefined, end: boolean, label: string): Date | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  const d = DATE_ONLY.test(v) ? new Date(`${v}T${end ? '23:59:59.999' : '00:00:00.000'}+07:00`) : new Date(v);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`${label} tidak valid`);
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

export function pagingOf(page: unknown, pageSize: unknown, max = 100): { page: number; pageSize: number } {
  const p = Math.floor(Number(page));
  const s = Math.floor(Number(pageSize));
  return { page: Number.isFinite(p) && p > 0 ? p : 1, pageSize: Number.isFinite(s) && s > 0 ? Math.min(s, max) : 20 };
}
