import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { assertAdminRegionForKomunitas } from '../common/super-admin';
import { PrismaService } from '../prisma/prisma.service';
import type { RemindDto } from './dto/remind.dto';
import { labelVerifikasiOleh } from './pemisahan-tugas';
import { WasteTransactionsService } from './waste-transactions.service';
import { wasteTypeText } from './waste-type-label';

/** Jeda minimum antar pengingat untuk target yang sama (komunitas atau setoran). */
export const REMIND_THROTTLE_HOURS = 24;
export const REMIND_AUDIT_ACTION = 'WASTE_REMINDER_SENT';

/** Admin A3: layanan setoran khusus Admin global (pengingat). Verifikasi massal/tunggal ada di WasteTransactionsService. */
@Injectable()
export class WasteTransactionsAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: WasteTransactionsService
  ) {}

  /**
   * "Ingatkan Petugas" (A3 butir 4). Admin global saja (Admin Wilayah dipagari wilayah). Target: `komunitasId` (setoran SUBMITTED
   * komunitas itu) atau `transactionId` (satu setoran SUBMITTED). Throttle 1x/24 jam per target memakai AuditLog terakhir bertindakan
   * WASTE_REMINDER_SENT (tanpa skema baru); melewati batas -> 429 dengan `data.nextAllowedAt`. Penerima: Petugas dan Pengurus aktif
   * (untuk satu setoran terkena pemisahan tugas: hanya pihak yang berwenang).
   */
  async remind(dto: RemindDto, user: AuthUser, now = new Date()) {
    if (!user.globalRole) throw new ForbiddenException('Hanya admin yang dapat mengingatkan Petugas');
    if (!!dto.komunitasId === !!dto.transactionId) throw new BadRequestException('Isi salah satu: komunitasId atau transactionId');

    let komunitasId: string;
    let tx: { id: string; label: string; verifikasiOleh: ReturnType<typeof labelVerifikasiOleh> } | null = null;
    if (dto.transactionId) {
      const t = await this.prisma.wasteTransaction.findUnique({
        where: { id: dto.transactionId },
        select: {
          id: true,
          komunitasId: true,
          status: true,
          deletedAt: true,
          wasteType: true,
          totalWeightKg: true,
          anggotaMembershipId: true,
          selfReported: true,
          metadata: true
        }
      });
      if (!t || t.deletedAt) throw new NotFoundException('Transaksi tidak ditemukan');
      if (t.status !== 'SUBMITTED') throw new BadRequestException('Hanya setoran yang menunggu verifikasi yang dapat diingatkan');
      komunitasId = t.komunitasId;
      const petugasOnly = await this.transactions.isPetugasOnlyPublic(t);
      const pengurusOnly = await this.transactions.isPengurusOnlyPublic(t);
      tx = {
        id: t.id,
        label: `${wasteTypeText(t.wasteType)} ${Number(t.totalWeightKg)} kg`,
        verifikasiOleh: labelVerifikasiOleh(petugasOnly, pengurusOnly)
      };
    } else {
      komunitasId = dto.komunitasId!;
      const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { id: true } });
      if (!k) throw new NotFoundException('Komunitas tidak ditemukan');
    }
    await assertAdminRegionForKomunitas(this.prisma, user, komunitasId);

    const target = tx ? { entityType: 'WasteTransaction', entityId: tx.id } : { entityType: 'Komunitas', entityId: komunitasId };
    const since = new Date(now.getTime() - REMIND_THROTTLE_HOURS * 3_600_000);
    const last = await this.prisma.auditLog.findFirst({
      where: { action: REMIND_AUDIT_ACTION, ...target, createdAt: { gt: since } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true }
    });
    if (last) {
      const nextAllowedAt = new Date(last.createdAt.getTime() + REMIND_THROTTLE_HOURS * 3_600_000);
      throw new HttpException(
        {
          message: `Pengingat untuk ${tx ? 'setoran' : 'komunitas'} ini sudah dikirim. Coba lagi setelah ${nextAllowedAt.toISOString()}.`,
          data: { code: 'REMIND_THROTTLED', lastSentAt: last.createdAt.toISOString(), nextAllowedAt: nextAllowedAt.toISOString() }
        },
        HttpStatus.TOO_MANY_REQUESTS
      );
    }

    const pending = await this.prisma.wasteTransaction.count({ where: { komunitasId, status: 'SUBMITTED', deletedAt: null } });
    const roles: ('PETUGAS' | 'PENGURUS')[] =
      tx?.verifikasiOleh === 'PETUGAS_SAJA' ? ['PETUGAS'] : tx?.verifikasiOleh === 'PENGURUS_SAJA' ? ['PENGURUS'] : ['PETUGAS', 'PENGURUS'];
    const staff = await this.prisma.komunitasMembership.findMany({
      where: { komunitasId, role: { in: roles }, status: 'ACTIVE', userId: { not: user.id } },
      select: { userId: true },
      distinct: ['userId']
    });
    const [admin, komunitas] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: user.id }, select: { name: true } }),
      this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { name: true } })
    ]);
    const note = dto.note?.trim();
    const body = tx
      ? `Admin ${admin?.name ?? 'pusat'} mengingatkan: setoran ${tx.label} di ${komunitas?.name ?? 'komunitas'} masih menunggu verifikasi.${note ? ` Catatan: ${note}` : ''}`
      : `Admin ${admin?.name ?? 'pusat'} mengingatkan: ada ${pending} setoran menunggu verifikasi di ${komunitas?.name ?? 'komunitas'}.${note ? ` Catatan: ${note}` : ''}`;
    if (staff.length > 0) {
      await this.prisma.notification.createMany({
        data: staff.map((p) => ({
          userId: p.userId,
          type: 'SYSTEM' as const,
          title: 'Pengingat verifikasi setoran',
          body,
          metadata: { kind: 'ADMIN_REMINDER', byAdmin: true, komunitasId, ...(tx ? { transactionId: tx.id } : {}) } as Prisma.InputJsonValue
        }))
      });
    }
    await this.prisma.auditLog.create({
      data: {
        actorId: user.id,
        action: REMIND_AUDIT_ACTION,
        ...target,
        komunitasId,
        diff: { byAdmin: true, recipients: staff.length, pending, ...(note ? { note } : {}) } as Prisma.InputJsonValue
      }
    });
    return {
      komunitasId,
      transactionId: tx?.id ?? null,
      sent: staff.length,
      pending,
      nextAllowedAt: new Date(now.getTime() + REMIND_THROTTLE_HOURS * 3_600_000).toISOString()
    };
  }
}
