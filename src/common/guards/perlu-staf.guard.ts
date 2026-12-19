import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthUser } from '@green-community/types';

export const PERLU_STAF = 'perluStaf';

export interface PerluStafOpsi {
  /** Peran keanggotaan (di komunitas mana pun) yang diterima, mis. ['PENGURUS']. */
  roles: ('PENGURUS' | 'PETUGAS')[];
  /** True bila admin global juga diterima (cakupan wilayah tetap dicek di service). */
  admin: boolean;
  /** Pesan 403 untuk pemanggil tanpa peran itu. */
  pesan: string;
}

/** Menandai rute staf: pemanggil tanpa peran itu mendapat 403 SEBELUM isi body divalidasi (K7). Pemeriksaan per komunitas tetap di service. */
export const PerluStaf = (opsi: PerluStafOpsi) => SetMetadata(PERLU_STAF, opsi);

/**
 * K7: guard berjalan sebelum ValidationPipe, jadi pengguna tanpa peran yang diperlukan melihat 403, bukan 400 atas body-nya (tidak
 * membocorkan bentuk DTO rute staf). Pemeriksaan kasar: ada keanggotaan aktif dengan peran itu di komunitas MANA PUN; kecocokan komunitas
 * spesifik tetap diperiksa service. Pasang SETELAH JwtAuthGuard.
 */
@Injectable()
export class PerluStafGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const opsi = this.reflector.getAllAndOverride<PerluStafOpsi | undefined>(PERLU_STAF, [context.getHandler(), context.getClass()]);
    if (!opsi) return true;
    const user = context.switchToHttp().getRequest<{ user?: AuthUser }>().user;
    if (!user) return true; // JwtAuthGuard yang menolak permintaan tanpa login
    if (opsi.admin && user.globalRole) return true;
    if (user.memberships.some((m) => (opsi.roles as string[]).includes(m.role))) return true;
    throw new ForbiddenException(opsi.pesan);
  }
}
