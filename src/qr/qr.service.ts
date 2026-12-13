import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as QRCode from 'qrcode';
import type { AuthUser } from '@green-community/types';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class QrService {
  constructor(private readonly prisma: PrismaService) {}

  async getMyQr(user: AuthUser, komunitasId?: string) {
    // This QR is the *deposit* code, so it must resolve to the ANGGOTA membership — a
    // pengurus/petugas also holds an ANGGOTA membership in their own komunitas and that is
    // the one a petugas scans. Only fall back to another role if there is no ANGGOTA one.
    const scoped = komunitasId ? user.memberships.filter((m) => m.komunitasId === komunitasId) : user.memberships;
    const membershipSummary = scoped.find((m) => m.role === 'ANGGOTA') ?? scoped[0];

    if (!membershipSummary) {
      throw new NotFoundException('Anda tidak memiliki keanggotaan komunitas');
    }

    const membership = await this.prisma.komunitasMembership.findUnique({
      where: { id: membershipSummary.membershipId }
    });

    if (!membership || !membership.memberCode) {
      throw new NotFoundException('Kode anggota tidak ditemukan untuk keanggotaan ini');
    }

    const qrDataUrl = await QRCode.toDataURL(membership.memberCode, { width: 512, margin: 4 });

    return {
      membershipId: membership.id,
      memberCode: membership.memberCode,
      komunitasId: membership.komunitasId,
      qrDataUrl
    };
  }

  // Keputusan tim No. 18 & 22: setoran dari anggota komunitas lain atau komunitas ditangguhkan ditolak.
  async scan(code: string, komunitasId: string) {
    const targetKomunitas = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { suspendedAt: true } });
    if (targetKomunitas?.suspendedAt) {
      throw new ForbiddenException('Komunitas ini sedang ditangguhkan sehingga penerimaan setoran sementara dihentikan.');
    }
    const membership = await this.prisma.komunitasMembership.findFirst({
      where: { memberCode: code, status: 'ACTIVE' },
      include: {
        user: { select: { id: true, name: true, avatarUrl: true } },
        komunitas: { select: { id: true, name: true } }
      }
    });

    if (!membership) {
      throw new NotFoundException('Kode QR tidak dikenali');
    }

    if (membership.komunitasId !== komunitasId) {
      throw new BadRequestException(
        'Kode anggota ini berasal dari komunitas lain. Setoran hanya dapat dicatat untuk anggota komunitas sendiri.'
      );
    }

    return {
      membershipId: membership.id,
      memberCode: membership.memberCode,
      komunitasId: membership.komunitasId,
      komunitasName: membership.komunitas.name,
      isGuest: false,
      role: membership.role,
      rtRw: membership.rtRw,
      user: membership.user
    };
  }
}
