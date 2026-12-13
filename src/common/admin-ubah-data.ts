import { BadRequestException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Admin A1 (keputusan pemilik 13 Des, D2): saat admin global (globalRole terisi) mengoreksi, membatalkan, atau menghapus data komunitas,
 * (1) alasan WAJIB 5..300 karakter, (2) audit ditandai `byAdmin: true`, (3) Pengurus aktif komunitas itu diberi notifikasi.
 * Admin bebas dari pemisahan tugas. Perilaku non-Admin TIDAK diubah: pembantu ini mengembalikan alasan apa adanya untuk mereka.
 */
export const ADMIN_REASON_MIN = 5;
export const ADMIN_REASON_MAX = 300;
export const ADMIN_REASON_REQUIRED_MESSAGE = `Alasan wajib diisi (${ADMIN_REASON_MIN} sampai ${ADMIN_REASON_MAX} karakter) saat Admin mengubah data komunitas`;

export const isAdminActor = (actor: Pick<AuthUser, 'globalRole'>): boolean => !!actor.globalRole;

/**
 * Admin: alasan wajib dan dipangkas (400 bila di luar 5..300). Non-Admin: dikembalikan dipangkas apa adanya (null bila kosong),
 * validasi lama tiap alur tetap berlaku.
 */
export function adminReason(actor: Pick<AuthUser, 'globalRole'>, raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim();
  if (!isAdminActor(actor)) return v || null;
  if (v.length < ADMIN_REASON_MIN || v.length > ADMIN_REASON_MAX) throw new BadRequestException(ADMIN_REASON_REQUIRED_MESSAGE);
  return v;
}

/** Tambahkan `byAdmin: true` ke diff audit bila pelaku admin; selain itu diff apa adanya. */
export function withAdminMark<T extends Record<string, unknown>>(
  actor: Pick<AuthUser, 'globalRole'>,
  diff: T
): T | (T & { byAdmin: true }) {
  return isAdminActor(actor) ? { ...diff, byAdmin: true as const } : diff;
}

/**
 * Notifikasi ke Pengurus aktif komunitas ("Admin {nama} mengubah {apa}: {alasan}"). Dipanggil SESUDAH commit; kegagalan tidak
 * menggagalkan aksi. Tanpa efek bila pelaku bukan admin. Pelaku sendiri (bila juga Pengurus di komunitas itu) tidak dinotifikasi.
 */
export async function notifyPengurusAdminChange(
  prisma: PrismaService,
  actor: Pick<AuthUser, 'id' | 'globalRole'>,
  komunitasId: string,
  what: string,
  reason: string,
  metadata: Record<string, unknown> = {},
  /** Admin A2: penerima ditentukan pemanggil (mis. Pengurus yang dicatat SEBELUM keanggotaan dinonaktifkan oleh hapus komunitas). */
  recipientUserIds?: string[]
): Promise<number> {
  if (!isAdminActor(actor)) return 0;
  try {
    const [admin, pengurus] = await Promise.all([
      prisma.user.findUnique({ where: { id: actor.id }, select: { name: true } }),
      recipientUserIds
        ? Promise.resolve([...new Set(recipientUserIds)].filter((id) => id !== actor.id).map((userId) => ({ userId })))
        : prisma.komunitasMembership.findMany({
            where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE', userId: { not: actor.id } },
            select: { userId: true },
            distinct: ['userId']
          })
    ]);
    if (pengurus.length === 0) return 0;
    const body = `Admin ${admin?.name ?? 'pusat'} mengubah ${what}: ${reason}`;
    await prisma.notification.createMany({
      data: pengurus.map((p) => ({
        userId: p.userId,
        type: 'SYSTEM' as const,
        title: 'Admin mengubah data komunitas',
        body,
        metadata: { kind: 'ADMIN_CHANGE', byAdmin: true, komunitasId, ...metadata } as never
      }))
    });
    return pengurus.length;
  } catch (err) {
    console.error(`[admin-ubah-data] gagal mengirim notifikasi: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}

/** Admin A2: Pengurus aktif sebuah komunitas (id pengguna unik), untuk dicatat sebelum aksi yang menonaktifkan keanggotaan. */
export async function activePengurusUserIds(prisma: PrismaService, komunitasId: string): Promise<string[]> {
  const rows = await prisma.komunitasMembership.findMany({
    where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
    select: { userId: true },
    distinct: ['userId']
  });
  return rows.map((r) => r.userId);
}
