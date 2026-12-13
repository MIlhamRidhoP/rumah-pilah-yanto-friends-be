import { ForbiddenException } from '@nestjs/common';
import { SUPER_ADMIN_EMAIL } from '@green-community/types';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Super Admin = pemegang peran SUPER_ADMIN, atau akun SUPER_ADMIN_EMAIL (admin platform hasil seed yang hanya memegang REGIONAL_ADMIN).
 * Dipakai bersama UsersService, KomunitasService, PointRulesService, dan WasteCatalogService supaya definisinya satu.
 */
export async function isSuperAdmin(prisma: PrismaService, userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, globalRoles: { where: { role: 'SUPER_ADMIN' }, take: 1 } }
  });
  if (!user) return false;
  return user.globalRoles.length > 0 || user.email.trim().toLowerCase() === SUPER_ADMIN_EMAIL;
}

/**
 * Keputusan tim No. 23: membaca cakupan admin (Super Admin vs Admin Wilayah beserta `regionScope`).
 * Bila Super Admin: `isSuperAdmin = true, regionScope = null` (tanpa batas wilayah).
 * `isRegionalAdmin` = pemegang REGIONAL_ADMIN yang BUKAN Super Admin; bila `regionScope` null, ia ditolak (keputusan pemilik butir 2).
 */
export async function getAdminScope(
  prisma: PrismaService,
  userId: string
): Promise<{ isSuperAdmin: boolean; regionScope: string | null; isRegionalAdmin: boolean }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, globalRoles: { select: { role: true, regionScope: true } } }
  });
  if (!user) return { isSuperAdmin: false, regionScope: null, isRegionalAdmin: false };
  const superAdmin = user.globalRoles.some((r) => r.role === 'SUPER_ADMIN') || user.email.trim().toLowerCase() === SUPER_ADMIN_EMAIL;
  if (superAdmin) return { isSuperAdmin: true, regionScope: null, isRegionalAdmin: false };
  const regional = user.globalRoles.find((r) => r.role === 'REGIONAL_ADMIN');
  const scope = regional?.regionScope?.trim() || null;
  return { isSuperAdmin: false, regionScope: scope, isRegionalAdmin: !!regional };
}

export const ADMIN_WILAYAH_TANPA_WILAYAH_MESSAGE = 'Akun Admin Wilayah belum memiliki wilayah tugas. Hubungi Super Admin.';

/**
 * Keputusan pemilik butir 2 (disetujui): REGIONAL_ADMIN tanpa regionScope (null/kosong) DITOLAK 403 untuk semua aksi dan baca yang
 * dipagari wilayah. Super Admin (peran atau email) dan bukan admin tidak terkena.
 */
export function assertRegionalAdminHasScope(scope: { isSuperAdmin: boolean; regionScope: string | null; isRegionalAdmin: boolean }): void {
  if (!scope.isSuperAdmin && scope.isRegionalAdmin && !scope.regionScope) throw new ForbiddenException(ADMIN_WILAYAH_TANPA_WILAYAH_MESSAGE);
}

/**
 * Keputusan tim No. 23: menolak 403 bila Admin Wilayah dengan `regionScope` mencoba mengelola komunitas di luar wilayah tugasnya.
 */
export async function assertAdminRegionScope(prisma: PrismaService, userId: string, kecamatan: string | null | undefined): Promise<void> {
  const scope = await getAdminScope(prisma, userId);
  if (scope.isSuperAdmin) return;
  assertRegionalAdminHasScope(scope);
  if (!scope.regionScope) return; // bukan REGIONAL_ADMIN (mis. Pengurus): pagar wilayah tidak berlaku
  const target = kecamatan?.trim().toLowerCase() ?? '';
  if (target !== scope.regionScope.toLowerCase()) {
    throw new ForbiddenException(`Admin Wilayah hanya dapat mengelola komunitas di wilayah tugasnya (${scope.regionScope})`);
  }
}

/**
 * Pagar wilayah untuk setoran, saldo, dan poin. Bukan admin global: lewat (cek lain berlaku). Super Admin: lewat.
 * REGIONAL_ADMIN dengan `regionScope`: komunitas harus berkecamatan sama (tanpa membedakan huruf besar/kecil), bila tidak 403.
 */
export async function assertAdminRegionForKomunitas(
  prisma: PrismaService,
  user: { id: string; globalRole?: unknown },
  komunitasId: string
): Promise<void> {
  if (!user.globalRole) return;
  const scope = await getAdminScope(prisma, user.id);
  if (scope.isSuperAdmin) return;
  // Butir 2 (diputuskan pemilik): REGIONAL_ADMIN tanpa regionScope ditolak 403.
  assertRegionalAdminHasScope(scope);
  if (!scope.regionScope) return;
  const komunitas = await prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { kecamatan: true } });
  await assertAdminRegionScope(prisma, user.id, komunitas?.kecamatan);
}

/**
 * Kecamatan yang boleh dilihat admin global; null = tanpa batas (bukan admin atau Super Admin).
 * REGIONAL_ADMIN tanpa regionScope: 403 (keputusan pemilik butir 2).
 */
export async function adminRegionScopeFilter(prisma: PrismaService, user: { id: string; globalRole?: unknown }): Promise<string | null> {
  if (!user.globalRole) return null;
  const scope = await getAdminScope(prisma, user.id);
  if (scope.isSuperAdmin) return null;
  assertRegionalAdminHasScope(scope);
  return scope.regionScope;
}
