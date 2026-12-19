import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';
import { assertRegionalAdminHasScope, getAdminScope } from './super-admin';
import { ilikeEquals } from './teks-like';

/**
 * Pembantu pagar Admin Wilayah (keputusan pemilik butir 8), melengkapi `src/common/super-admin.ts` tanpa mengubah aturan pencocokannya.
 * Keputusan pemilik butir 2 (disetujui): REGIONAL_ADMIN tanpa regionScope DITOLAK 403 (pesan jelas) untuk semua aksi dan baca yang
 * dipagari wilayah; hanya Super Admin (peran atau email) yang tanpa batas.
 */

/**
 * Aksi khusus global (hadiah/event/aturan poin global): Admin Wilayah dengan regionScope ditolak 403.
 * Super Admin (peran maupun email) lolos. REGIONAL_ADMIN tanpa regionScope: 403 (butir 2). Bukan admin: lewat (cek peran lain berlaku).
 */
export async function assertNotAdminWilayah(prisma: PrismaService, userId: string, message: string): Promise<void> {
  const scope = await getAdminScope(prisma, userId);
  assertRegionalAdminHasScope(scope);
  if (!scope.isSuperAdmin && scope.regionScope) throw new ForbiddenException(message);
}

/** Filter Prisma untuk komunitas sewilayah (kecamatan sama, tanpa membedakan huruf besar/kecil). */
export function komunitasInRegion(regionScope: string): Prisma.KomunitasWhereInput {
  return { kecamatan: ilikeEquals(regionScope) };
}

/** Id komunitas sewilayah. */
export async function komunitasIdsInRegion(prisma: PrismaService, regionScope: string): Promise<string[]> {
  const rows = await prisma.komunitas.findMany({ where: komunitasInRegion(regionScope), select: { id: true } });
  return rows.map((r) => r.id);
}

/** regionScope Admin Wilayah untuk `actorId`; null = tanpa batas (tanpa pelaku, Super Admin, atau bukan admin). REGIONAL_ADMIN tanpa regionScope: 403 (butir 2). */
export async function regionScopeForActor(prisma: PrismaService, actorId?: string): Promise<string | null> {
  if (!actorId) return null;
  const scope = await getAdminScope(prisma, actorId);
  if (scope.isSuperAdmin) return null;
  assertRegionalAdminHasScope(scope);
  return scope.regionScope;
}

/**
 * Ekspor/laporan yang mencatat jejak audit (kolom `komunitasId` berkunci asing): komunitas dari query WAJIB ada SEBELUM apa pun ditulis.
 * Tidak ada -> 404 jelas (bukan galat FK P2003 yang dibelokkan jadi 400). Panggil SESUDAH pagar wilayah/peran (403 lebih dulu).
 */
export async function assertKomunitasAdaUntukJejak(prisma: PrismaService, komunitasId: string | null | undefined): Promise<void> {
  if (!komunitasId) return;
  const k = await prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { id: true } });
  if (!k) throw new NotFoundException('Komunitas tidak ditemukan');
}
