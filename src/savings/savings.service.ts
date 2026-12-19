import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@green-community/database';
import type { AuthUser, PaginatedData, SavingsBalance, SavingsLedgerEntrySummary } from '@green-community/types';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { assertAdminRegionForKomunitas } from '../common/super-admin';
import { membershipsUntukBaca } from '../common/membership-baca';
import { assertBatasPencairan, assertKomunitasUangTerbuka } from '../common/komunitas-ditangguhkan';
import { SAVINGS_LOCK_PREFIX, nextBalance } from './savings-chain';
import { isSavingsLedgerWriteEnabled } from './savings-flag';
import type { SavingsEntryTypeName, SavingsWithdrawalResult } from './savings.types';

type PrismaTx = Prisma.TransactionClient | PrismaService;
type ConfigReader = { get(key: string): string | undefined };

export interface AppendEntryInput {
  membershipId: string;
  type: SavingsEntryTypeName;
  /** Bertanda: SETORAN/SALDO_AWAL positif, PENARIKAN negatif, KOREKSI bebas. */
  amount: number;
  sourceTransactionId?: string | null;
  performedByUserId?: string | null;
  idempotencyKey?: string | null;
  note?: string | null;
  occurredAt?: Date;
  /** Hanya KOREKSI (K2): boleh membuat saldo negatif. Selain itu saldo negatif ditolak. */
  allowNegativeResult?: boolean;
}

@Injectable()
export class SavingsService {
  private readonly logger = new Logger(SavingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ConfigService) private readonly config: ConfigReader,
    // UZ09/UL08: tanda terima penarikan ke anggota. Opsional supaya pemakai lama (tes, backfill) tetap bisa membuat service tanpa notifikasi.
    @Optional() @Inject(NotificationsService) private readonly notifications?: Pick<NotificationsService, 'notify'>
  ) {}

  /** Sakelar tulis (SAVINGS_LEDGER_WRITE); true hanya untuk nilai persis 'true'. */
  isWriteEnabled(): boolean {
    return isSavingsLedgerWriteEnabled(this.config);
  }

  /** Pemilik buku, PETUGAS atau PENGURUS komunitas keanggotaan itu (petugas perlu melihat saldo sebelum mencatat penarikan), atau admin global. */
  async assertAccess(user: AuthUser, membershipId: string): Promise<void> {
    if (user.globalRole) {
      // Admin Wilayah (dengan regionScope) tidak boleh membaca buku tabungan di luar wilayahnya.
      const target = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId }, select: { komunitasId: true } });
      if (target) await assertAdminRegionForKomunitas(this.prisma, user, target.komunitasId);
      return;
    }
    // Keanggotaan nonaktif tetap boleh membaca bukunya sendiri (keputusan 3a); aksi tulis ditolak di JwtAuthGuard dan tiap service.
    if (membershipsUntukBaca(user).some((m) => m.membershipId === membershipId)) return;
    const membership = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId } });
    if (!membership) throw new NotFoundException('Keanggotaan tidak ditemukan');
    const isStaff = user.memberships.some(
      (m) => m.komunitasId === membership.komunitasId && (m.role === 'PENGURUS' || m.role === 'PETUGAS')
    );
    if (!isStaff) throw new ForbiddenException('Anda tidak memiliki akses ke buku tabungan ini');
  }

  async getBalance(membershipId: string): Promise<SavingsBalance> {
    const [latest, verifiedDepositCount, membership] = await Promise.all([
      this.prisma.savingsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { seq: 'desc' } }),
      this.prisma.wasteTransaction.count({ where: { anggotaMembershipId: membershipId, status: 'VERIFIED', deletedAt: null } }),
      this.prisma.komunitasMembership.findUnique({
        where: { id: membershipId },
        select: { withdrawExempt: true, komunitas: { select: { withdrawMinDeposits: true } } }
      })
    ]);
    const balance = latest ? Number(latest.balanceAfter) : 0;
    const minDeposits = membership?.komunitas.withdrawMinDeposits ?? 0;
    const exempt = membership?.withdrawExempt ?? false;
    // Diturunkan saat baca (tanpa menulis): anggota baru = belum lama dan setoran VERIFIED belum mencapai ambang.
    const isNewMember = !exempt && verifiedDepositCount < minDeposits;
    return {
      membershipId,
      balance,
      negative: balance < 0,
      verifiedDepositCount,
      withdrawMinDeposits: minDeposits,
      withdrawRule: { isNewMember, verifiedDeposits: verifiedDepositCount, minDeposits, eligible: !isNewMember },
      ledgerWriteEnabled: this.isWriteEnabled()
    };
  }

  /**
   * Syarat minimal setoran HANYA untuk anggota baru (keputusan pemilik 8 Des 2026). Dipanggil di dalam transaksi tarik/ajukan.
   * Anggota lama (withdrawExempt=true) lolos tanpa hitung. Anggota baru: hitung setoran VERIFIED; bila >= N, lolos dan ditandai
   * lama dalam transaksi yang sama; bila kurang, tolak dengan kemajuan. N = 0 berarti tanpa syarat.
   */
  private async assertNewMemberRule(tx: PrismaTx, membershipId: string, minDeposits: number): Promise<void> {
    const row = await tx.komunitasMembership.findUnique({ where: { id: membershipId }, select: { withdrawExempt: true } });
    if (row?.withdrawExempt) return;
    if (minDeposits <= 0) return;
    const count = await tx.wasteTransaction.count({
      where: { anggotaMembershipId: membershipId, status: 'VERIFIED', deletedAt: null }
    });
    if (count < minDeposits) {
      throw new BadRequestException(
        `Anggota baru perlu ${minDeposits} kali setoran terverifikasi sebelum menarik tabungan (baru ${count}).`
      );
    }
    await tx.komunitasMembership.update({ where: { id: membershipId }, data: { withdrawExempt: true } });
  }

  async getLedger(membershipId: string, page = 1, pageSize = 20): Promise<PaginatedData<SavingsLedgerEntrySummary>> {
    const [rows, total] = await Promise.all([
      this.prisma.savingsLedgerEntry.findMany({
        where: { membershipId },
        orderBy: { seq: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.savingsLedgerEntry.count({ where: { membershipId } })
    ]);
    return { items: rows.map(toSummary), total, page, pageSize };
  }

  /**
   * Penarikan tunai oleh petugas/pengurus untuk satu anggota (Task 3).
   * Aturan: sakelar hidup; pelaku PETUGAS/PENGURUS komunitas keanggotaan itu; bukan untuk diri sendiri;
   * anggota baru (withdrawExempt=false) butuh setoran VERIFIED >= N (N = withdrawMinDeposits komunitas keanggotaan, 0 = tanpa syarat),
   * anggota lama (withdrawExempt=true) bebas; anggota baru yang mencapai N otomatis menjadi lama;
   * saldo tidak boleh negatif; requestId yang sama tidak menggandakan.
   */
  async withdraw(
    user: AuthUser,
    membershipId: string,
    input: { amount: number; requestId: string; note?: string | null }
  ): Promise<SavingsWithdrawalResult> {
    if (!this.isWriteEnabled()) throw new ForbiddenException('Penarikan tabungan belum diaktifkan');
    if (!(input.amount > 0)) throw new BadRequestException('Nominal penarikan harus lebih dari nol');

    const membership = await this.prisma.komunitasMembership.findUnique({
      where: { id: membershipId },
      include: {
        komunitas: {
          select: { withdrawMinDeposits: true, name: true, rewardDisplay: true, withdrawMinAmount: true, withdrawMaxAmount: true }
        }
      }
    });
    if (!membership) throw new NotFoundException('Keanggotaan tidak ditemukan');
    // Keputusan tim No. 9: mode Poin saja tidak memiliki tabungan rupiah.
    if (membership.komunitas.rewardDisplay === 'POINTS') {
      throw new BadRequestException('Komunitas ini menggunakan mode Poin saja sehingga penarikan tabungan rupiah tidak aktif');
    }

    // Keputusan pemilik 17 Des (2a): uang keluar hanya dicatat Pengurus komunitas anggota ini (Petugas dan Admin tidak).
    const isPengurus = user.memberships.some((m) => m.komunitasId === membership.komunitasId && m.role === 'PENGURUS');
    if (!isPengurus) throw new ForbiddenException('Penarikan saldo dicatat oleh Pengurus komunitas');
    if (membership.userId === user.id) throw new BadRequestException('Tidak dapat mencatat penarikan untuk diri sendiri');
    // Pengurus tahap 2: komunitas ditangguhkan mengunci aksi uang; batas nominal pencairan per komunitas.
    await assertKomunitasUangTerbuka(this.prisma, membership.komunitasId);
    assertBatasPencairan(input.amount, membership.komunitas);

    const minDeposits = membership.komunitas.withdrawMinDeposits;

    const result = await this.prisma
      .$transaction(async (tx) => {
        await this.lockBook(tx, membershipId);
        const existing = await tx.savingsLedgerEntry.findFirst({ where: { membershipId, idempotencyKey: input.requestId } });
        if (existing) {
          // Kunci idempoten berlaku per keanggotaan (pencarian di atas memakai membershipId + requestId).
          // requestId yang sama harus membawa permintaan yang sama persis: nominal dan catatan.
          if (Number(existing.amount) !== -input.amount) {
            throw new ConflictException('requestId ini sudah dipakai untuk penarikan dengan nominal berbeda');
          }
          if ((existing.note ?? '') !== (input.note ?? '')) {
            throw new ConflictException('requestId ini sudah dipakai untuk penarikan dengan catatan berbeda');
          }
          const balance = (await tx.savingsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { seq: 'desc' } }))!.balanceAfter;
          return { entry: toSummary(existing), balance: Number(balance), replayed: true };
        }
        // Syarat N dihitung di dalam transaksi setelah pemeriksaan idempotensi: permintaan ulang yang sama tetap diputar ulang walau
        // jumlah setoran berubah di antaranya. K4: per keanggotaan, dari lokasi mana pun (dibaca langsung; arah ketergantungan hanya
        // WasteTransactions -> Savings, K1).
        await this.assertNewMemberRule(tx, membershipId, minDeposits);
        const entry = await this.insertLocked(tx, {
          membershipId,
          type: 'PENARIKAN',
          amount: -input.amount,
          performedByUserId: user.id,
          idempotencyKey: input.requestId,
          note: input.note ?? null
        });
        return { entry: toSummary(entry), balance: Number(entry.balanceAfter), replayed: false };
      })
      .catch(async (err: unknown) => {
        if (err instanceof BadRequestException && err.message === 'Saldo tidak cukup') {
          await this.traceInsufficientBalance(
            user,
            membership.komunitasId,
            membershipId,
            input.amount,
            await this.currentBalance(membershipId),
            'PENARIKAN'
          );
        }
        throw err;
      });
    if (!result.replayed)
      await this.notifyWithdrawal(
        membership.userId,
        membership.komunitasId,
        membership.komunitas.name,
        input.amount,
        result.balance,
        user.name
      );
    return result;
  }

  /**
   * Keputusan tim No. 1: warga mengajukan pencairan tabungan dari aplikasi.
   * Memeriksa saldo tersedia (dikurangi pengajuan PENDING lain) dan syarat minimal setoran.
   */
  async createWithdrawalRequest(user: AuthUser, membershipId: string, input: { amount: number; note?: string | null }) {
    if (!this.isWriteEnabled()) throw new ForbiddenException('Pencairan tabungan belum diaktifkan');
    if (!(input.amount > 0)) throw new BadRequestException('Nominal pencairan harus lebih dari nol');

    const own = user.memberships.find((m) => m.membershipId === membershipId);
    if (!own) throw new ForbiddenException('Anda hanya dapat mengajukan pencairan untuk tabungan Anda sendiri');

    const membership = await this.prisma.komunitasMembership.findUnique({
      where: { id: membershipId },
      include: {
        komunitas: {
          select: { id: true, name: true, withdrawMinDeposits: true, rewardDisplay: true, withdrawMinAmount: true, withdrawMaxAmount: true }
        }
      }
    });
    if (!membership || membership.status !== 'ACTIVE') throw new NotFoundException('Keanggotaan tidak aktif atau tidak ditemukan');
    // Keputusan tim No. 9: mode Poin saja tidak memiliki tabungan rupiah.
    if (membership.komunitas.rewardDisplay === 'POINTS') {
      throw new BadRequestException('Komunitas ini menggunakan mode Poin saja sehingga pengajuan pencairan tabungan rupiah tidak aktif');
    }

    await assertKomunitasUangTerbuka(this.prisma, membership.komunitasId);
    assertBatasPencairan(input.amount, membership.komunitas);

    let rejectedBalance: number | null = null;
    const created = await this.prisma
      .$transaction(async (tx) => {
        await this.lockBook(tx, membershipId);
        const latest = await tx.savingsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { seq: 'desc' } });
        const balance = latest ? Number(latest.balanceAfter) : 0;
        if (balance <= 0) {
          rejectedBalance = balance;
          throw new BadRequestException('Saldo tabungan tidak cukup');
        }

        await this.assertNewMemberRule(tx, membershipId, membership.komunitas.withdrawMinDeposits);

        const pendingAgg = await tx.savingsWithdrawalRequest.aggregate({
          where: { membershipId, status: 'PENDING' },
          _sum: { amount: true }
        });
        const reserved = Number(pendingAgg._sum.amount ?? 0);
        const available = nextBalance(balance, -reserved);
        if (input.amount > available) {
          rejectedBalance = balance;
          throw new BadRequestException(
            `Saldo tersedia untuk diajukan adalah Rp ${available.toLocaleString('id-ID')} (memperhitungkan pengajuan yang masih menunggu)`
          );
        }

        return tx.savingsWithdrawalRequest.create({
          data: {
            membershipId,
            komunitasId: membership.komunitasId,
            amount: input.amount,
            status: 'PENDING',
            note: input.note?.trim() || null,
            requestedById: user.id
          }
        });
      })
      .catch(async (err: unknown) => {
        if (rejectedBalance !== null) {
          await this.traceInsufficientBalance(user, membership.komunitasId, membershipId, input.amount, rejectedBalance, 'PENGAJUAN');
        }
        throw err;
      });

    if (this.notifications) {
      const staff = await this.prisma.komunitasMembership.findMany({
        where: { komunitasId: membership.komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
        select: { userId: true }
      });
      for (const staffUserId of new Set(staff.map((s) => s.userId))) {
        if (staffUserId === user.id) continue;
        await this.notifications
          .notify(
            staffUserId,
            'TRANSACTION',
            'Pengajuan pencairan tabungan',
            `${user.name} mengajukan pencairan Rp ${input.amount.toLocaleString('id-ID')} di ${membership.komunitas.name}.`,
            { komunitasId: membership.komunitasId, withdrawalRequestId: created.id }
          )
          .catch(() => undefined);
      }
    }

    return {
      id: created.id,
      membershipId: created.membershipId,
      amount: Number(created.amount),
      status: created.status,
      note: created.note,
      rejectionReason: created.rejectionReason,
      createdAt: created.createdAt.toISOString(),
      processedAt: created.processedAt?.toISOString() ?? null
    };
  }

  async listMemberWithdrawalRequests(membershipId: string) {
    const rows = await this.prisma.savingsWithdrawalRequest.findMany({
      where: { membershipId },
      orderBy: { createdAt: 'desc' },
      take: 50
    });
    return rows.map((r) => ({
      id: r.id,
      membershipId: r.membershipId,
      amount: Number(r.amount),
      status: r.status,
      note: r.note,
      rejectionReason: r.rejectionReason,
      savingsEntryId: r.savingsEntryId,
      createdAt: r.createdAt.toISOString(),
      processedAt: r.processedAt?.toISOString() ?? null
    }));
  }

  async listKomunitasWithdrawalRequests(user: AuthUser, komunitasId: string, status?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED') {
    // Keputusan pemilik 17 Des (2a): antrean pencairan hanya DILIHAT Pengurus komunitas dan Admin (sewilayah); Petugas tidak melihat. Memproses (setujui/tolak) hanya Pengurus komunitas itu (lihat resolveWithdrawalRequest).
    const isPengurus = !!user.globalRole || user.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
    if (!isPengurus) throw new ForbiddenException('Hanya Pengurus komunitas yang dapat melihat antrean pengajuan pencairan');
    await assertAdminRegionForKomunitas(this.prisma, user, komunitasId);

    const rows = await this.prisma.savingsWithdrawalRequest.findMany({
      where: { komunitasId, ...(status ? { status } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { membership: { select: { user: { select: { name: true } } } } }
    });
    // Saldo tabungan rupiah terkini tiap keanggotaan (tanpa N+1): satu kueri, baris ledger terakhir per seq; 0 bila belum ada baris.
    const membershipIds = [...new Set(rows.map((r) => r.membershipId))];
    const latest = membershipIds.length
      ? await this.prisma.savingsLedgerEntry.findMany({
          where: { membershipId: { in: membershipIds } },
          orderBy: [{ membershipId: 'asc' }, { seq: 'desc' }],
          distinct: ['membershipId'],
          select: { membershipId: true, balanceAfter: true }
        })
      : [];
    const balanceOf = new Map(latest.map((l) => [l.membershipId, Number(l.balanceAfter)]));
    return rows.map((r) => ({
      id: r.id,
      membershipId: r.membershipId,
      amount: Number(r.amount),
      // Saldo tabungan rupiah anggota saat ini (bukan saldo setelah pencairan); dipakai FE untuk "Saldo sesudah" dan alasan saldo tidak cukup.
      balance: balanceOf.get(r.membershipId) ?? 0,
      status: r.status,
      note: r.note,
      rejectionReason: r.rejectionReason,
      savingsEntryId: r.savingsEntryId,
      anggotaName: r.membership.user.name,
      createdAt: r.createdAt.toISOString(),
      processedAt: r.processedAt?.toISOString() ?? null
    }));
  }

  /**
   * Keputusan tim No. 1: petugas/pengurus menyetujui atau menolak pengajuan pencairan warga.
   * Jika APPROVED, dalam SATU transaksi menulis PENARIKAN ke SavingsLedgerEntry dan menandai pengajuan APPROVED.
   */
  async resolveWithdrawalRequest(user: AuthUser, requestId: string, dto: { status: 'APPROVED' | 'REJECTED'; reason?: string }) {
    const req = await this.prisma.savingsWithdrawalRequest.findUnique({
      where: { id: requestId },
      include: {
        membership: {
          include: { komunitas: { select: { id: true, name: true, withdrawMinDeposits: true } } }
        }
      }
    });
    if (!req) throw new NotFoundException('Pengajuan pencairan tidak ditemukan');

    // Keputusan pemilik 17 Des (2a): HANYA Pengurus komunitas ini yang memproses pencairan. Admin boleh melihat antrean (list), tidak memproses.
    const isPengurus = user.memberships.some((m) => m.komunitasId === req.komunitasId && m.role === 'PENGURUS');
    if (!isPengurus) throw new ForbiddenException('Pencairan diproses oleh Pengurus komunitas');
    if (req.membership.userId === user.id) {
      throw new ForbiddenException('Tidak dapat memproses pengajuan pencairan milik Anda sendiri');
    }
    // Pengurus tahap 2: komunitas ditangguhkan mengunci setujui dan tolak.
    await assertKomunitasUangTerbuka(this.prisma, req.komunitasId);

    if (dto.status === 'REJECTED') {
      const reason = dto.reason?.trim() || null;
      // M5: alasan wajib saat menolak (1-300 karakter).
      if (!reason) throw new BadRequestException('Alasan penolakan wajib diisi');
      if (reason.length > 300) throw new BadRequestException('Alasan penolakan maksimal 300 karakter');
      const updated = await this.prisma.$transaction(async (tx) => {
        await this.lockBook(tx, req.membershipId);
        const current = await tx.savingsWithdrawalRequest.findUniqueOrThrow({ where: { id: requestId } });
        if (current.status !== 'PENDING') {
          throw new ConflictException('Pengajuan pencairan ini sudah diproses');
        }
        return tx.savingsWithdrawalRequest.update({
          where: { id: requestId },
          data: { status: 'REJECTED', processedById: user.id, processedAt: new Date(), rejectionReason: reason }
        });
      });
      if (this.notifications) {
        const body = reason
          ? `Pengajuan pencairan Rp ${Number(req.amount).toLocaleString('id-ID')} di ${req.membership.komunitas.name} ditolak. Alasan: ${reason}`
          : `Pengajuan pencairan Rp ${Number(req.amount).toLocaleString('id-ID')} di ${req.membership.komunitas.name} ditolak.`;
        await this.notifications
          .notify(req.membership.userId, 'TRANSACTION', 'Pengajuan pencairan ditolak', body, {
            komunitasId: req.komunitasId,
            withdrawalRequestId: req.id
          })
          .catch(() => undefined);
      }
      return { id: updated.id, status: updated.status, rejectionReason: updated.rejectionReason };
    }

    if (!this.isWriteEnabled()) throw new ForbiddenException('Penarikan tabungan belum diaktifkan');
    const amount = Number(req.amount);
    const minDeposits = req.membership.komunitas.withdrawMinDeposits;

    const approved = await this.prisma
      .$transaction(async (tx) => {
        await this.lockBook(tx, req.membershipId);
        const current = await tx.savingsWithdrawalRequest.findUniqueOrThrow({ where: { id: requestId } });
        if (current.status !== 'PENDING') {
          throw new ConflictException('Pengajuan pencairan ini sudah diproses');
        }
        await this.assertNewMemberRule(tx, req.membershipId, minDeposits);
        const entry = await this.insertLocked(tx, {
          membershipId: req.membershipId,
          type: 'PENARIKAN',
          amount: -amount,
          performedByUserId: user.id,
          idempotencyKey: `wdreq:${req.id}`,
          note: req.note || 'Pencairan dari pengajuan warga'
        });
        const updated = await tx.savingsWithdrawalRequest.update({
          where: { id: requestId },
          data: { status: 'APPROVED', processedById: user.id, processedAt: new Date(), savingsEntryId: entry.id }
        });
        return { updated, entry, balance: Number(entry.balanceAfter) };
      })
      .catch(async (err: unknown) => {
        if (err instanceof BadRequestException && err.message === 'Saldo tidak cukup') {
          await this.traceInsufficientBalance(
            user,
            req.komunitasId,
            req.membershipId,
            amount,
            await this.currentBalance(req.membershipId),
            'PERSETUJUAN'
          );
        }
        throw err;
      });

    await this.notifyWithdrawal(req.membership.userId, req.komunitasId, req.membership.komunitas.name, amount, approved.balance, user.name);

    return {
      id: approved.updated.id,
      status: approved.updated.status,
      savingsEntryId: approved.entry.id,
      entry: toSummary(approved.entry),
      balance: approved.balance
    };
  }

  /** Keputusan tim No. 1: warga membatalkan pengajuan pencairannya yang masih PENDING. */
  async cancelWithdrawalRequest(user: AuthUser, requestId: string) {
    const req = await this.prisma.savingsWithdrawalRequest.findUnique({ where: { id: requestId } });
    if (!req) throw new NotFoundException('Pengajuan pencairan tidak ditemukan');
    if (req.requestedById !== user.id) throw new ForbiddenException('Anda hanya dapat membatalkan pengajuan milik Anda sendiri');
    if (req.status !== 'PENDING') throw new BadRequestException('Hanya pengajuan yang masih menunggu yang dapat dibatalkan');
    // Bersyarat status agar tidak menimpa pengajuan yang baru saja disetujui/ditolak staf secara bersamaan
    // (persetujuan sudah menulis PENARIKAN ke buku; status tidak boleh berubah jadi CANCELLED setelahnya).
    const { count } = await this.prisma.savingsWithdrawalRequest.updateMany({
      where: { id: requestId, status: 'PENDING' },
      data: { status: 'CANCELLED', processedAt: new Date() }
    });
    if (count !== 1) throw new BadRequestException('Hanya pengajuan yang masih menunggu yang dapat dibatalkan');
    return { cancelled: true };
  }

  /** Setelah commit; catatan bebas penarikan tidak masuk teks. Kegagalan hanya dicatat (penarikan sudah tersimpan). */
  private async notifyWithdrawal(
    userId: string,
    komunitasId: string,
    komunitasName: string,
    amount: number,
    balance: number,
    staffName: string
  ) {
    if (!this.notifications) return;
    const rp = (n: number) => `${n < 0 ? '-' : ''}Rp ${Math.abs(n).toLocaleString('id-ID')}`;
    try {
      await this.notifications.notify(
        userId,
        'TRANSACTION',
        'Penarikan tabungan',
        `Penarikan ${rp(amount)} dari tabungan Anda di ${komunitasName} dicatat oleh ${staffName}. Saldo kini ${rp(balance)}.`,
        { komunitasId, kind: 'SAVINGS_WITHDRAWAL' }
      );
    } catch (err) {
      this.logger.error(`Gagal mengirim notifikasi penarikan: ${(err as Error).message}`);
    }
  }

  /**
   * Satu-satunya jalan menulis ke buku. WAJIB dipanggil di dalam transaksi (`tx`): mengambil advisory lock
   * per keanggotaan, membaca baris terakhir menurut seq, menghitung balanceAfter, lalu INSERT.
   * Tidak pernah mengubah atau menghapus baris.
   */
  async appendEntry(tx: Prisma.TransactionClient, input: AppendEntryInput) {
    await this.lockBook(tx, input.membershipId);
    return this.insertLocked(tx, input);
  }

  /** Jumlah SETORAN + KOREKSI atas satu setoran (dari ledger, bukan totalValue) dan apakah SETORAN-nya sudah ada. Dipakai koreksi dan hapus (Task 4c). */
  async sourceSummary(tx: PrismaTx, membershipId: string, sourceTransactionId: string): Promise<{ sum: number; hasSetoran: boolean }> {
    const rows = await tx.savingsLedgerEntry.findMany({
      where: { membershipId, sourceTransactionId, type: { in: ['SETORAN', 'KOREKSI'] } },
      select: { type: true, amount: true }
    });
    return {
      sum: nextBalance(
        0,
        rows.reduce((acc, r) => acc + Number(r.amount), 0)
      ),
      hasSetoran: rows.some((r) => r.type === 'SETORAN')
    };
  }

  /**
   * Pengurus tahap 5 (keputusan pemilik No. 16, anomali "penarikan ditolak karena saldo"): jejak AuditLog WITHDRAWAL_INSUFFICIENT_BALANCE
   * ditulis DI LUAR transaksi yang dibatalkan (agar tidak ikut rollback). Respons galat ke pemanggil tidak berubah; kegagalan menulis jejak diabaikan.
   */
  private async traceInsufficientBalance(
    user: AuthUser,
    komunitasId: string,
    membershipId: string,
    amount: number,
    balance: number,
    source: 'PENGAJUAN' | 'PENARIKAN' | 'PERSETUJUAN'
  ): Promise<void> {
    try {
      // Jangan menulis jejak ganda untuk keanggotaan + nominal + sumber yang sama dalam 5 menit (klik ulang / coba ulang).
      const dup = await this.prisma.auditLog.findFirst({
        where: {
          action: 'WITHDRAWAL_INSUFFICIENT_BALANCE',
          entityType: 'KomunitasMembership',
          entityId: membershipId,
          createdAt: { gte: new Date(Date.now() - 5 * 60 * 1000) },
          AND: [{ diff: { path: ['amount'], equals: amount } }, { diff: { path: ['source'], equals: source } }]
        },
        select: { id: true }
      });
      if (dup) return;
      await this.prisma.auditLog.create({
        data: {
          actorId: user.id,
          action: 'WITHDRAWAL_INSUFFICIENT_BALANCE',
          entityType: 'KomunitasMembership',
          entityId: membershipId,
          komunitasId,
          diff: { komunitasId, membershipId, amount, balance, source }
        }
      });
    } catch {
      // jejak pelengkap
    }
  }

  private async currentBalance(membershipId: string): Promise<number> {
    const latest = await this.prisma.savingsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { seq: 'desc' } });
    return latest ? Number(latest.balanceAfter) : 0;
  }

  /** Mengambil lock buku untuk transaksi ini (dilepas saat commit/rollback). */
  async lockBook(tx: Prisma.TransactionClient, membershipId: string): Promise<void> {
    // pg_advisory_xact_lock mengembalikan void: pakai $executeRaw.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SAVINGS_LOCK_PREFIX + membershipId})::bigint)`;
  }

  /** Seperti appendEntry tetapi pemanggil SUDAH memegang lock (lockBook) di transaksi yang sama. */
  async insertLocked(tx: PrismaTx, input: AppendEntryInput) {
    const latest = await tx.savingsLedgerEntry.findFirst({ where: { membershipId: input.membershipId }, orderBy: { seq: 'desc' } });
    const balanceAfter = nextBalance(latest ? Number(latest.balanceAfter) : 0, input.amount);
    if (balanceAfter < 0 && !input.allowNegativeResult) {
      throw new BadRequestException('Saldo tidak cukup');
    }
    return tx.savingsLedgerEntry.create({
      data: {
        membershipId: input.membershipId,
        type: input.type,
        amount: input.amount,
        balanceAfter,
        sourceTransactionId: input.sourceTransactionId ?? null,
        performedByUserId: input.performedByUserId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        note: input.note ?? null,
        ...(input.occurredAt ? { occurredAt: input.occurredAt } : {})
      }
    });
  }
}

export function toSummary(e: {
  id: string;
  seq: bigint;
  type: string;
  amount: Prisma.Decimal;
  balanceAfter: Prisma.Decimal;
  sourceTransactionId: string | null;
  note: string | null;
  occurredAt: Date;
  createdAt: Date;
}): SavingsLedgerEntrySummary {
  return {
    id: e.id,
    seq: e.seq.toString(),
    type: e.type as SavingsEntryTypeName,
    amount: Number(e.amount),
    balanceAfter: Number(e.balanceAfter),
    sourceTransactionId: e.sourceTransactionId,
    note: e.note,
    occurredAt: e.occurredAt.toISOString(),
    createdAt: e.createdAt.toISOString()
  };
}
