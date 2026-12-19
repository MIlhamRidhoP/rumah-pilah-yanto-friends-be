import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import type { Prisma } from '@green-community/database';
import { adminReason, isAdminActor, notifyPengurusAdminChange } from '../common/admin-ubah-data';
import { assertAdminRegionForKomunitas } from '../common/super-admin';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { WasteTransactionsService } from '../waste-transactions/waste-transactions.service';
import type { UpdateSelfReportDto } from '../waste-transactions/dto/update-self-report.dto';
import type { CreateCorrectionRequestDto } from './dto/create-correction-request.dto';
import type { RejectCorrectionRequestDto } from './dto/decision-note.dto';
import type { QueryCorrectionRequestsDto } from './dto/query-correction-requests.dto';

const ENTITY = 'WasteTransactionCorrectionRequest';

const REQUEST_INCLUDE = {
  requestedBy: { select: { id: true, name: true } },
  decidedBy: { select: { id: true, name: true } },
  wasteTransaction: {
    select: {
      id: true,
      status: true,
      weighedAt: true,
      createdAt: true,
      totalWeightKg: true,
      totalValue: true,
      anggotaMembership: { select: { user: { select: { name: true } } } }
    }
  }
} satisfies Prisma.WasteTransactionCorrectionRequestInclude;

type RequestRow = Prisma.WasteTransactionCorrectionRequestGetPayload<{ include: typeof REQUEST_INCLUDE }>;

@Injectable()
export class CorrectionRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly wasteTransactions: WasteTransactionsService,
    private readonly notifications: NotificationsService
  ) {}

  /** Petugas komunitas mengajukan koreksi untuk setoran VERIFIED. Satu PENDING per setoran. */
  async create(transactionId: string, dto: CreateCorrectionRequestDto, user: AuthUser) {
    const tx = await this.prisma.wasteTransaction.findUnique({
      where: { id: transactionId },
      select: { id: true, komunitasId: true, status: true, deletedAt: true }
    });
    if (!tx || tx.deletedAt) throw new NotFoundException('Transaksi tidak ditemukan');
    const roles = this.rolesIn(user, tx.komunitasId);
    // Pengurus boleh mengajukan hanya bila komunitas mewajibkan persetujuan Pengurus lain (setelan menyala dan >= 2 Pengurus aktif).
    const pengurusMayPropose =
      roles.pengurus && !user.globalRole && (await this.wasteTransactions.pengurusRules(tx.komunitasId)).approvalRequired;
    if (!roles.petugas && !pengurusMayPropose) {
      throw new ForbiddenException(
        roles.pengurus || user.globalRole
          ? 'Pengurus dan admin mengoreksi setoran langsung, tidak perlu mengajukan koreksi'
          : 'Hanya Petugas komunitas ini yang dapat mengajukan koreksi'
      );
    }
    if (tx.status !== 'VERIFIED') {
      throw new BadRequestException(
        'Pengajuan koreksi hanya untuk setoran yang sudah diverifikasi. Setoran yang menunggu dapat dikoreksi langsung.'
      );
    }
    const reason = dto.reason.trim();
    if (!reason) throw new BadRequestException('Alasan koreksi wajib diisi');

    // Validasi lewat jalur pratinjau yang sama dengan koreksi nyata (hak akses staf, katalog, tanggal, kepemilikan, nilai ledger/poin).
    const preview = await this.wasteTransactions.previewCorrection(transactionId, dto.payload, user, { proposal: true });
    if (preview.wouldBeRejected) throw new BadRequestException(preview.wouldBeRejected.message);
    if (preview.tanpaPerubahan) throw new BadRequestException('Tidak ada perubahan pada koreksi ini. Ubah berat atau baris dulu.');

    const created = await this.prisma.$transaction(async (db) => {
      // Kunci per setoran supaya dua pengajuan bersamaan tidak lolos keduanya.
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'correction-request:' + transactionId}))`;
      const pending = await db.wasteTransactionCorrectionRequest.findFirst({
        where: { wasteTransactionId: transactionId, status: 'PENDING' },
        select: { id: true }
      });
      if (pending) throw new ConflictException('Setoran ini sudah punya pengajuan koreksi yang menunggu keputusan Pengurus');
      const row = await db.wasteTransactionCorrectionRequest.create({
        data: {
          wasteTransactionId: transactionId,
          komunitasId: tx.komunitasId,
          requestedById: user.id,
          payload: dto.payload as unknown as Prisma.InputJsonValue,
          reason
        },
        include: REQUEST_INCLUDE
      });
      await db.auditLog.create({
        data: {
          actorId: user.id,
          action: 'CORRECTION_REQUEST_CREATED',
          entityType: ENTITY,
          entityId: row.id,
          komunitasId: tx.komunitasId,
          diff: {
            wasteTransactionId: transactionId,
            reason,
            before: preview.before,
            after: preview.after
          } as unknown as Prisma.InputJsonValue
        }
      });
      return row;
    });

    // Notifikasi ke semua Pengurus aktif komunitas (gagal kirim tidak membatalkan pengajuan).
    const pengurus = await this.prisma.komunitasMembership.findMany({
      where: { komunitasId: tx.komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
      select: { userId: true }
    });
    for (const p of new Set(pengurus.map((m) => m.userId))) {
      void this.notifications
        .notify(p, 'TRANSACTION', 'Pengajuan koreksi setoran', `${created.requestedBy.name} mengajukan koreksi: ${reason}`, {
          correctionRequestId: created.id,
          transactionId,
          komunitasId: tx.komunitasId
        })
        .catch(() => undefined);
    }
    return this.view(created);
  }

  /** Pengurus (dan admin global): semua; Petugas: hanya milik sendiri. Akses peran komunitas sudah disaring KomunitasRoleGuard. */
  async list(komunitasId: string, query: QueryCorrectionRequestsDto, user: AuthUser) {
    await assertAdminRegionForKomunitas(this.prisma, user, komunitasId);
    const roles = this.rolesIn(user, komunitasId);
    const seesAll = roles.pengurus || !!user.globalRole;
    if (!seesAll && !roles.petugas) throw new ForbiddenException('Tidak punya akses ke pengajuan koreksi komunitas ini');
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const where: Prisma.WasteTransactionCorrectionRequestWhereInput = {
      komunitasId,
      ...(query.status ? { status: query.status } : {}),
      ...(seesAll ? {} : { requestedById: user.id })
    };
    const [total, rows] = await Promise.all([
      this.prisma.wasteTransactionCorrectionRequest.count({ where }),
      this.prisma.wasteTransactionCorrectionRequest.findMany({
        where,
        include: REQUEST_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize
      })
    ]);
    return { items: rows.map((r) => this.view(r)), total, page, pageSize };
  }

  /** Pengaju atau Pengurus komunitas (admin global dipagari wilayah). */
  async findOne(id: string, user: AuthUser) {
    const row = await this.load(id);
    await assertAdminRegionForKomunitas(this.prisma, user, row.komunitasId);
    const roles = this.rolesIn(user, row.komunitasId);
    if (row.requestedById !== user.id && !roles.pengurus && !user.globalRole) {
      throw new ForbiddenException('Tidak punya akses ke pengajuan koreksi ini');
    }
    return this.view(row);
  }

  /** Pengurus menyetujui: menjalankan correctByStaff yang SAMA (tanpa logika uang di sini). Bila gagal, pengajuan tetap PENDING. */
  async approve(id: string, user: AuthUser, adminReasonInput?: string) {
    const row = await this.assertCanDecide(id, user);
    // Admin A3-D9: admin global wajib beralasan 5..300, audit byAdmin, notifikasi Pengurus.
    const adminWhy = isAdminActor(user) ? adminReason(user, adminReasonInput) : null;
    if (row.wasteTransaction.status !== 'VERIFIED') {
      throw new ConflictException('Status setoran sudah berubah, koreksi tidak dapat diterapkan. Tolak atau minta pengajuan ulang.');
    }
    // correctByStaff memakai transaksi sendiri; bila galat (mis. saldo/poin minus) langsung dilempar dan pengajuan tidak disentuh.
    // Koreksi identik bersifat idempoten (UG01), jadi persetujuan bersamaan tidak menulis ledger dua kali.
    const correction = await this.wasteTransactions.correctByStaff(
      row.wasteTransactionId,
      row.payload as unknown as UpdateSelfReportDto,
      user,
      { approved: true, reason: adminWhy ?? row.reason ?? undefined }
    );

    const decided = await this.prisma.$transaction(async (db) => {
      const res = await db.wasteTransactionCorrectionRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'APPROVED', decidedById: user.id, decidedAt: new Date() }
      });
      if (res.count === 0) throw new ConflictException('Pengajuan ini sudah diputuskan');
      await db.auditLog.create({
        data: {
          actorId: user.id,
          action: 'CORRECTION_REQUEST_APPROVED',
          entityType: ENTITY,
          entityId: id,
          komunitasId: row.komunitasId,
          diff: {
            wasteTransactionId: row.wasteTransactionId,
            reason: row.reason,
            requestedById: row.requestedById,
            ...(adminWhy ? { byAdmin: true, adminReason: adminWhy } : {})
          } as Prisma.InputJsonValue
        }
      });
      return db.wasteTransactionCorrectionRequest.findUniqueOrThrow({ where: { id }, include: REQUEST_INCLUDE });
    });
    if (adminWhy) {
      await notifyPengurusAdminChange(this.prisma, user, row.komunitasId, 'persetujuan pengajuan koreksi setoran', adminWhy, {
        action: 'CORRECTION_REQUEST_APPROVED',
        correctionRequestId: id
      });
    }
    void this.notifications
      .notify(
        row.requestedById,
        'TRANSACTION',
        'Pengajuan koreksi disetujui',
        'Pengajuan koreksi setoran Anda disetujui dan sudah diterapkan.',
        {
          correctionRequestId: id,
          transactionId: row.wasteTransactionId,
          komunitasId: row.komunitasId
        }
      )
      .catch(() => undefined);
    return { ...this.view(decided), correction };
  }

  async reject(id: string, dto: RejectCorrectionRequestDto, user: AuthUser) {
    const note = dto.note.trim();
    if (!note) throw new BadRequestException('Alasan penolakan wajib diisi');
    // Admin A3-D9: admin global wajib beralasan 5..300 (note = alasan), audit byAdmin, notifikasi Pengurus.
    const adminWhy = isAdminActor(user) ? adminReason(user, note) : null;
    const row = await this.assertCanDecide(id, user);
    const decided = await this.finish(row, 'REJECTED', user, note, 'CORRECTION_REQUEST_REJECTED', adminWhy ? { byAdmin: true } : {});
    if (adminWhy) {
      await notifyPengurusAdminChange(this.prisma, user, row.komunitasId, 'penolakan pengajuan koreksi setoran', adminWhy, {
        action: 'CORRECTION_REQUEST_REJECTED',
        correctionRequestId: id
      });
    }
    void this.notifications
      .notify(row.requestedById, 'TRANSACTION', 'Pengajuan koreksi ditolak', `Pengajuan koreksi setoran Anda ditolak: ${note}`, {
        correctionRequestId: id,
        transactionId: row.wasteTransactionId,
        komunitasId: row.komunitasId
      })
      .catch(() => undefined);
    return this.view(decided);
  }

  /** Pengaju membatalkan pengajuannya sendiri selama PENDING. */
  async cancel(id: string, user: AuthUser) {
    const row = await this.load(id);
    if (row.requestedById !== user.id) throw new ForbiddenException('Hanya pengaju yang dapat membatalkan pengajuan ini');
    if (row.status !== 'PENDING') throw new ConflictException('Pengajuan ini sudah diputuskan atau dibatalkan');
    return this.view(await this.finish(row, 'CANCELLED', user, null, 'CORRECTION_REQUEST_CANCELLED'));
  }

  // --- helpers ---

  private async finish(
    row: RequestRow,
    status: 'REJECTED' | 'CANCELLED',
    user: AuthUser,
    note: string | null,
    action: string,
    extraDiff: Record<string, unknown> = {}
  ) {
    return this.prisma.$transaction(async (db) => {
      const res = await db.wasteTransactionCorrectionRequest.updateMany({
        where: { id: row.id, status: 'PENDING' },
        data: { status, decidedById: user.id, decidedAt: new Date(), decisionNote: note }
      });
      if (res.count === 0) throw new ConflictException('Pengajuan ini sudah diputuskan atau dibatalkan');
      await db.auditLog.create({
        data: {
          actorId: user.id,
          action,
          entityType: ENTITY,
          entityId: row.id,
          komunitasId: row.komunitasId,
          diff: { wasteTransactionId: row.wasteTransactionId, reason: row.reason, note, ...extraDiff } as Prisma.InputJsonValue
        }
      });
      return db.wasteTransactionCorrectionRequest.findUniqueOrThrow({ where: { id: row.id }, include: REQUEST_INCLUDE });
    });
  }

  /** Pengurus komunitas (atau admin global dalam wilayahnya), bukan pengaju sendiri, pengajuan masih PENDING. */
  private async assertCanDecide(id: string, user: AuthUser): Promise<RequestRow> {
    const row = await this.load(id);
    await assertAdminRegionForKomunitas(this.prisma, user, row.komunitasId);
    const roles = this.rolesIn(user, row.komunitasId);
    if (!roles.pengurus && !user.globalRole) throw new ForbiddenException('Hanya Pengurus yang dapat memutuskan pengajuan koreksi');
    if (row.requestedById === user.id) throw new ForbiddenException('Pengaju tidak dapat memutuskan pengajuannya sendiri');
    if (row.status !== 'PENDING') throw new ConflictException('Pengajuan ini sudah diputuskan atau dibatalkan');
    return row;
  }

  private async load(id: string): Promise<RequestRow> {
    const row = await this.prisma.wasteTransactionCorrectionRequest.findUnique({ where: { id }, include: REQUEST_INCLUDE });
    if (!row) throw new NotFoundException('Pengajuan koreksi tidak ditemukan');
    return row;
  }

  private rolesIn(user: AuthUser, komunitasId: string) {
    const mine = user.memberships.filter((m) => m.komunitasId === komunitasId);
    return { pengurus: mine.some((m) => m.role === 'PENGURUS'), petugas: mine.some((m) => m.role === 'PETUGAS') };
  }

  private view(row: RequestRow) {
    const t = row.wasteTransaction;
    return {
      id: row.id,
      wasteTransactionId: row.wasteTransactionId,
      komunitasId: row.komunitasId,
      status: row.status,
      reason: row.reason,
      payload: row.payload,
      requestedBy: row.requestedBy,
      decidedBy: row.decidedBy,
      decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
      decisionNote: row.decisionNote,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      transaction: {
        id: t.id,
        status: t.status,
        date: (t.weighedAt ?? t.createdAt).toISOString(),
        anggotaName: t.anggotaMembership?.user.name ?? null,
        totalWeightKg: Number(t.totalWeightKg),
        totalValue: Number(t.totalValue)
      }
    };
  }
}
