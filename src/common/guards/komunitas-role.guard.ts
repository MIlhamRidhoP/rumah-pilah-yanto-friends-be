import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthUser, KomunitasRole } from '@green-community/types';
import { PrismaService } from '../../prisma/prisma.service';
import { KOMUNITAS_ROLES_KEY } from '../decorators/komunitas-role.decorator';
import { assertAdminRegionForKomunitas } from '../super-admin';

/**
 * Resolves the target komunitasId from route params or body, then checks the
 * caller has one of the required KomunitasRole memberships on it. A global
 * admin (any GlobalRole) bypasses the membership check, but an Admin Wilayah
 * (REGIONAL_ADMIN dengan regionScope) hanya lolos untuk komunitas sewilayah
 * (keputusan pemilik butir 8); Super Admin tanpa batas wilayah.
 */
@Injectable()
export class KomunitasRoleGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService
  ) {}

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const requiredRoles = this.reflector.getAllAndOverride<KomunitasRole[] | undefined>(KOMUNITAS_ROLES_KEY, [
      context.getHandler(),
      context.getClass()
    ]);

    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest<{
      user: AuthUser;
      params: Record<string, string>;
      body: Record<string, unknown>;
    }>();

    const { user } = request;
    const komunitasId = request.params.komunitasId ?? (request.body?.komunitasId as string | undefined);

    if (user.globalRole) {
      if (!komunitasId) return true;
      // REGIONAL_ADMIN tanpa regionScope ditolak 403 (keputusan pemilik butir 2) — lihat assertAdminRegionForKomunitas.
      return assertAdminRegionForKomunitas(this.prisma, user, komunitasId).then(() => true);
    }

    if (!komunitasId) {
      throw new ForbiddenException('komunitasId wajib diisi untuk memeriksa akses komunitas');
    }

    const hasAccess = user.memberships.some((m) => m.komunitasId === komunitasId && requiredRoles.includes(m.role));
    if (!hasAccess) {
      throw new ForbiddenException('Anda tidak memiliki peran yang dibutuhkan di komunitas ini');
    }
    return true;
  }
}
