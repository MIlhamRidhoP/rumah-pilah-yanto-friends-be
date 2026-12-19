import type { Prisma } from '@green-community/database';
import { ilikeEquals } from './teks-like';

/**
 * C11/C16/UD02/UD24 (semangat K6): satu definisi angka untuk Dashboard dan Laporan admin, supaya kartu yang menyebut hal yang sama
 * menghitung himpunan yang sama.
 *
 * - Komunitas yang dihitung: tidak dihapus, tidak disuspend, sudah disetujui admin (komentar `suspend`: keluar dari laporan).
 * - Setoran yang dihitung: menunggu (SUBMITTED) dan terverifikasi (VERIFIED); ditolak dan draf tidak (K6).
 * - Tanggal setoran: tanggal timbang `weighedAt`, cadangan `createdAt` untuk data lama (HANDOFF bagian 6: pindah dari createdAt).
 * - Berat: jumlah baris berarah OUTPUT bersatuan KG (aturan yang sama dengan berat total server sejak D06/UP01), bukan
 *   `totalWeightKg` yang pada data lama bisa memuat PCS atau angka kiriman klien.
 * - Anggota: orang unik dengan keanggotaan Anggota berstatus ACTIVE (bukan jumlah baris keanggotaan).
 */
export const COUNTED_KOMUNITAS = { deletedAt: null, suspendedAt: null, verificationStatus: 'APPROVED' as const };

/**
 * Pagar Admin Wilayah (butir 8): komunitas yang dihitung, dibatasi kecamatan bila `regionScope` ada (tanpa membedakan huruf besar/kecil).
 * Tanpa `regionScope` hasilnya persis `COUNTED_KOMUNITAS`.
 */
export function countedKomunitas(regionScope?: string | null, komunitasId?: string | null): Prisma.KomunitasWhereInput {
  const base: Prisma.KomunitasWhereInput = regionScope ? { ...COUNTED_KOMUNITAS, kecamatan: ilikeEquals(regionScope) } : COUNTED_KOMUNITAS;
  // Admin A1: filter satu komunitas (opsional); tetap di dalam himpunan yang dihitung dan pagar wilayah.
  return komunitasId ? { ...base, id: komunitasId } : base;
}

export const COUNTED_DEPOSIT_STATUSES = ['SUBMITTED', 'VERIFIED'] as const;

export interface DateRange {
  from?: Date;
  to?: Date;
}

/** Filter tanggal setoran: `weighedAt` dalam rentang, atau (data lama tanpa weighedAt) `createdAt` dalam rentang. */
export function depositDateWhere(range: DateRange): Prisma.WasteTransactionWhereInput {
  const window: Prisma.DateTimeFilter = {
    ...(range.from ? { gte: range.from } : {}),
    ...(range.to ? { lte: range.to } : {})
  };
  if (!range.from && !range.to) return {};
  return { OR: [{ weighedAt: window }, { weighedAt: null, createdAt: window }] };
}

/** Setoran yang dihitung di laporan admin, opsional dibatasi rentang tanggal setoran. */
export function countedDepositWhere(
  range: DateRange = {},
  regionScope?: string | null,
  komunitasId?: string | null
): Prisma.WasteTransactionWhereInput {
  return {
    deletedAt: null,
    status: { in: [...COUNTED_DEPOSIT_STATUSES] },
    komunitas: countedKomunitas(regionScope, komunitasId),
    ...depositDateWhere(range)
  };
}

/** Baris berat (OUTPUT, KG) dari setoran yang dihitung. */
export function countedWeightLineWhere(
  range: DateRange = {},
  regionScope?: string | null,
  komunitasId?: string | null
): Prisma.WasteTransactionLineWhereInput {
  return { direction: 'OUTPUT', uom: 'KG', transaction: countedDepositWhere(range, regionScope, komunitasId) };
}

/** Setoran yang dihitung tetapi tidak punya baris rincian sama sekali (data lama/seed), sehingga beratnya jatuh ke `totalWeightKg`. */
export function countedLinelessDepositWhere(
  range: DateRange = {},
  regionScope?: string | null,
  komunitasId?: string | null
): Prisma.WasteTransactionWhereInput {
  return { ...countedDepositWhere(range, regionScope, komunitasId), lines: { none: {} } };
}

/** Tanggal setoran yang dipakai semua agregat: tanggal timbang, cadangan tanggal catat. */
export function depositDate(tx: { weighedAt: Date | null; createdAt: Date }): Date {
  return tx.weighedAt ?? tx.createdAt;
}

/** Berat setoran menurut barisnya (OUTPUT, KG). */
export function linesWeightKg(lines: { qty: unknown; uom: string; direction: string }[]): number {
  return lines.reduce((sum, l) => (l.direction === 'OUTPUT' && l.uom === 'KG' ? sum + Number(l.qty) : sum), 0);
}

/** Berat efektif setoran: jumlah baris OUTPUT+KG bila punya baris rincian; bila tanpa baris sama sekali, pakai `totalWeightKg`. */
export function effectiveWeightKg(tx: { totalWeightKg?: unknown; lines: { qty: unknown; uom: string; direction: string }[] }): number {
  return tx.lines.length > 0 ? linesWeightKg(tx.lines) : Number(tx.totalWeightKg ?? 0);
}

/** Filter keanggotaan Anggota aktif di komunitas yang dihitung. */
export const COUNTED_ANGGOTA_MEMBERSHIP: Prisma.KomunitasMembershipWhereInput = {
  role: 'ANGGOTA',
  status: 'ACTIVE',
  komunitas: COUNTED_KOMUNITAS
};

/** Keanggotaan Anggota aktif di komunitas yang dihitung, dibatasi wilayah bila `regionScope` ada. */
export function countedAnggotaMembership(regionScope?: string | null, komunitasId?: string | null): Prisma.KomunitasMembershipWhereInput {
  return { ...COUNTED_ANGGOTA_MEMBERSHIP, komunitas: countedKomunitas(regionScope, komunitasId) };
}

/** Orang unik dari baris keanggotaan, dengan tanggal bergabung paling awal per orang (untuk tren kumulatif). */
export function firstJoinPerUser(rows: { userId: string; joinedAt: Date }[]): Date[] {
  const first = new Map<string, Date>();
  for (const r of rows) {
    const seen = first.get(r.userId);
    if (!seen || r.joinedAt < seen) first.set(r.userId, r.joinedAt);
  }
  return Array.from(first.values());
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Keputusan tim No. 55: batas bulan di dashboard dan laporan memakai WIB (Asia/Jakarta, UTC+7). */
export const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

/** Awal bulan kalender WIB (00:00:00 WIB = 17:00:00 UTC hari terakhir bulan sebelumnya). */
export function startOfMonthWib(now: Date = new Date(), monthOffset = 0): Date {
  const wib = new Date(now.getTime() + WIB_OFFSET_MS);
  return new Date(Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth() + monthOffset, 1) - WIB_OFFSET_MS);
}

/** Kunci bulan `YYYY-MM` menurut kalender WIB. */
export function monthKeyWib(date: Date): string {
  const wib = new Date(date.getTime() + WIB_OFFSET_MS);
  return `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Daftar `n` kunci bulan terakhir (`YYYY-MM`) dalam zona waktu WIB, urut lama -> baru. */
export function lastNMonthKeysWib(n: number, now: Date = new Date()): string[] {
  const wib = new Date(now.getTime() + WIB_OFFSET_MS);
  const keys: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth() - i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return keys;
}
