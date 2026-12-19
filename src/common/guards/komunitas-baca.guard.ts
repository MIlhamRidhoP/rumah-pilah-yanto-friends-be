import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { PrismaService } from '../../prisma/prisma.service';
import { membershipsUntukBaca } from '../membership-baca';
import { assertAdminRegionForKomunitas } from '../super-admin';

/** True bila pengguna boleh MEMBACA data internal komunitas: anggota (aktif atau nonaktif), staf komunitas itu, atau Admin sewilayah. */
export async function bolehBacaKomunitas(prisma: PrismaService, user: AuthUser, komunitasId: string): Promise<boolean> {
  if (user.globalRole) {
    try {
      await assertAdminRegionForKomunitas(prisma, user, komunitasId);
      return true;
    } catch {
      return false;
    }
  }
  return membershipsUntukBaca(user).some((m) => m.komunitasId === komunitasId);
}

/**
 * N-6: rute baca data internal komunitas (kurs, dst.) hanya untuk anggota komunitas itu (aktif/nonaktif), stafnya, dan Admin sewilayah.
 * Membaca id dari `params.komunitasId` lalu `params.id`. Pasang SETELAH JwtAuthGuard.
 */
@Injectable()
export class KomunitasBacaGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{ user?: AuthUser; params?: Record<string, string> }>();
    if (!req.user) return true; // JwtAuthGuard yang menolak permintaan tanpa login
    const komunitasId = req.params?.komunitasId ?? req.params?.id;
    if (!komunitasId || !(await bolehBacaKomunitas(this.prisma, req.user, komunitasId))) {
      throw new ForbiddenException('Data ini hanya dapat dilihat anggota atau pengelola komunitas ini');
    }
    return true;
  }
}
