import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import { bandingTeks } from '../common/banding-teks';

/**
 * Kunci per komunitas supaya hitung "Pengurus/Petugas aktif terakhir" + tulis tidak balapan (dilepas saat transaksi selesai).
 * Satu-satunya definisi kunci: KomunitasService.lockStaffChange memanggil ini, jadi jalur keanggotaan dan jalur status akun saling mengunci.
 */
export async function lockStaffChange(tx: Prisma.TransactionClient, komunitasId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'staf-terakhir:' + komunitasId})::bigint)`;
}

/**
 * Admin A2 (butir 8): menonaktifkan/menangguhkan AKUN (users status) memutus semua keanggotaan aktifnya, jadi penjaga "Petugas/Pengurus
 * aktif terakhir" yang sudah ada di tingkat keanggotaan berlaku juga di sini. Dipanggil di dalam transaksi; mengunci tiap komunitas terkait
 * (urut id agar tidak saling buntu) lalu menolak 400 bila akun ini satu-satunya Pengurus aktif, atau pencatat (Petugas/Pengurus) terakhir.
 * Pesan sama dengan jalur keanggotaan (updateMemberStatus). Pengurus dihitung pencatat (keputusan Pengurus tahap 4).
 */
export async function assertUserNotLastActiveStaff(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  const mine = await tx.komunitasMembership.findMany({
    where: { userId, status: 'ACTIVE', role: { in: ['PETUGAS', 'PENGURUS'] }, komunitas: { deletedAt: null } },
    select: { komunitasId: true, role: true }
  });
  const komunitasIds = [...new Set(mine.map((m) => m.komunitasId))].sort(bandingTeks);
  for (const komunitasId of komunitasIds) {
    await lockStaffChange(tx, komunitasId);
    const roles = new Set(mine.filter((m) => m.komunitasId === komunitasId).map((m) => m.role));
    const otherPengurus = await tx.komunitasMembership.count({
      where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE', userId: { not: userId }, user: { status: 'ACTIVE' } }
    });
    if (roles.has('PENGURUS') && otherPengurus === 0) {
      throw new BadRequestException('Tidak bisa menonaktifkan Pengurus terakhir. Tambahkan atau aktifkan Pengurus baru terlebih dahulu.');
    }
    if (roles.has('PETUGAS')) {
      const otherPetugas = await tx.komunitasMembership.count({
        where: { komunitasId, role: 'PETUGAS', status: 'ACTIVE', userId: { not: userId }, user: { status: 'ACTIVE' } }
      });
      if (otherPetugas === 0 && otherPengurus === 0) {
        throw new BadRequestException(
          'Tidak bisa menonaktifkan pencatat komunitas terakhir. Tambahkan atau aktifkan pencatat komunitas baru terlebih dahulu.'
        );
      }
    }
  }
}
