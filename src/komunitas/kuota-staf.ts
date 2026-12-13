import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';

export type StaffRole = 'PETUGAS' | 'PENGURUS';

export const isStaffRole = (role: string): role is StaffRole => role === 'PETUGAS' || role === 'PENGURUS';

const LABEL: Record<StaffRole, string> = { PETUGAS: 'Petugas', PENGURUS: 'Pengurus' };

/** Jumlah akun staf AKTIF per peran di satu komunitas (dua hitungan, satu kueri). */
export async function staffCounts(
  db: Prisma.TransactionClient,
  komunitasId: string
): Promise<{ petugasCount: number; pengurusCount: number }> {
  const grouped = await db.komunitasMembership.groupBy({
    by: ['role'],
    where: { komunitasId, status: 'ACTIVE', role: { in: ['PETUGAS', 'PENGURUS'] } },
    _count: { _all: true }
  });
  const of = (r: StaffRole) => grouped.find((g) => g.role === r)?._count._all ?? 0;
  return { petugasCount: of('PETUGAS'), pengurusCount: of('PENGURUS') };
}

/**
 * Keputusan pemilik 10 Des: kuota akun staf aktif per komunitas (maxPetugas/maxPengurus; NULL = tanpa batas). Satu-satunya pemeriksa
 * untuk semua jalur penambahan staf (tambah anggota/undangan, terima undangan, aktifkan kembali, ubah peran admin). Hanya
 * PENAMBAHAN baru yang ditolak: data lama yang sudah melebihi kuota tidak diubah. Admin global tidak dikecualikan.
 * Bila `lock`, dipanggil di dalam transaksi dan menserialisasi pemeriksa per komunitas+peran agar dua permintaan bersamaan tidak lolos bersama.
 */
export async function assertStaffQuota(db: Prisma.TransactionClient, komunitasId: string, role: StaffRole, lock = false): Promise<void> {
  if (lock) await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'kuota-staf:' + komunitasId + ':' + role})::bigint)`;
  const k = await db.komunitas.findUnique({ where: { id: komunitasId }, select: { maxPetugas: true, maxPengurus: true } });
  const max = role === 'PETUGAS' ? k?.maxPetugas : k?.maxPengurus;
  if (max === null || max === undefined) return;
  const count = await db.komunitasMembership.count({ where: { komunitasId, role, status: 'ACTIVE' } });
  if (count >= max) {
    throw new ConflictException(`Kuota ${LABEL[role]} komunitas ini penuh (${count} dari ${max}). Ubah kuota di Pengaturan komunitas.`);
  }
}
