import { HttpException, HttpStatus } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@green-community/database';

export const PESAN_KOMUNITAS_DITANGGUHKAN = 'Komunitas sedang ditangguhkan. Aksi uang dikunci sampai ditinjau Admin.';

type Db = Pick<PrismaClient, 'komunitas'> | Prisma.TransactionClient;

/**
 * Keputusan pemilik 10 Des (Pengurus tahap 2): satu-satunya pemeriksa penangguhan untuk aksi uang (ajukan/setujui/tolak pencairan,
 * catat penarikan, buat/batal Setoran Bank). Komunitas dengan `suspendedAt` terisi ditolak 423. Membaca tidak dikunci.
 */
export async function assertKomunitasUangTerbuka(db: Db, komunitasId: string): Promise<void> {
  const k = await db.komunitas.findUnique({ where: { id: komunitasId }, select: { suspendedAt: true } });
  if (k?.suspendedAt) throw new HttpException(PESAN_KOMUNITAS_DITANGGUHKAN, 423);
}

/** Batas nominal pencairan per komunitas (NULL = tanpa batas). Dipakai pengajuan anggota dan penarikan langsung staf. */
export function assertBatasPencairan(amount: number, batas: { withdrawMinAmount: number | null; withdrawMaxAmount: number | null }): void {
  const rupiah = (n: number) => `Rp ${n.toLocaleString('id-ID')}`;
  const { withdrawMinAmount: min, withdrawMaxAmount: max } = batas;
  if (min !== null && min !== undefined && amount < min) {
    throw new HttpException({ statusCode: 400, message: `Minimal pencairan ${rupiah(min)}`, error: 'Bad Request' }, HttpStatus.BAD_REQUEST);
  }
  if (max !== null && max !== undefined && amount > max) {
    throw new HttpException(
      { statusCode: 400, message: `Maksimal pencairan ${rupiah(max)} per pengajuan. Diatur Pengurus.`, error: 'Bad Request' },
      HttpStatus.BAD_REQUEST
    );
  }
}
