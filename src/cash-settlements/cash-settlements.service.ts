import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { AuthUser, CashSettlementEntry, SettlementCandidate, SettlementSuggestion } from '@green-community/types';
import { Prisma } from '@green-community/database';
import { adminReason, isAdminActor, notifyPengurusAdminChange } from '../common/admin-ubah-data';
import { assertKomunitasUangTerbuka } from '../common/komunitas-ditangguhkan';
import { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import { PrismaService } from '../prisma/prisma.service';
import { WasteTransactionsService } from '../waste-transactions/waste-transactions.service';
import { ConfirmSettlementDto, PreviewSettlementDto } from './dto/settlement.dto';

/** Pembulatan bawaan (Rp 100); komunitas dapat memilih 0 (tanpa), 100, atau 500 lewat `cashSettlementRounding`. */
export const ROUNDING_RP = 100;
/** Folder unggahan foto tanda terima Setoran Bank (lihat MediaController). */
export const RECEIPT_MEDIA_FOLDER = 'cash-receipts';
/** A final amount further than this share from the system's suggestion is flagged in the pengurus report. */
export const FLAG_THRESHOLD = 0.3;

const CANDIDATE_INCLUDE = {
  pointsLedger: { select: { points: true as const, type: true as const } },
  anggotaMembership: { select: { user: { select: { id: true as const, name: true as const } } } }
} satisfies Prisma.WasteTransactionInclude;

type Candidate = Prisma.WasteTransactionGetPayload<{ include: typeof CANDIDATE_INCLUDE }>;

const formatRupiah = (amount: number): string => `Rp ${amount.toLocaleString('id-ID')}`;

const pointsOf = (t: Candidate) => t.pointsLedger.reduce((sum, e) => sum + (e.type === 'EARN' ? e.points : 0), 0);

/** A deposit's rupiah value at catalog prices, rounded to Rp 100 — what the bank sampah is expected to pay for it. */
const estimateOf = (t: Candidate, rounding = ROUNDING_RP): number =>
  rounding > 0 ? Math.round(Number(t.totalValue) / rounding) * rounding : Math.round(Number(t.totalValue));

/**
 * Splits `total` (rounded down to Rp 100) over the weights proportionally, in Rp 100 units, with the
 * largest-remainder method so the shares add up exactly to the rounded total.
 */
export function allocateProportionally(total: number, weights: number[], rounding = ROUNDING_RP): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  // rounding 0 = tanpa pembulatan (satuan Rp 1); bawaan 100 harus menghasilkan angka identik dengan perilaku lama.
  const unit = rounding > 0 ? rounding : 1;
  const units = Math.floor(total / unit);
  const exact = weights.map((w) => (units * w) / sum);
  const base = exact.map(Math.floor);
  let remaining = units - base.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, frac: e - Math.floor(e) })).sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (remaining <= 0) break;
    base[i] += 1;
    remaining -= 1;
  }
  return base.map((u) => u * unit);
}

@Injectable()
export class CashSettlementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: WasteTransactionsService,
    private readonly pointsWallet: PointsWalletService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly media?: MediaService
  ) {}

  /** Pembulatan pembagian uang komunitas ini (bawaan 100). */
  private async roundingOf(komunitasId: string): Promise<number> {
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { cashSettlementRounding: true } });
    return k?.cashSettlementRounding ?? ROUNDING_RP;
  }

  /** Tujuan yang pernah dipakai penyelesaian komunitas ini: unik (jenis + nama tanpa beda huruf), terbaru dulu. Tanpa tabel baru. */
  async destinations(
    komunitasId: string
  ): Promise<{ destinationType: 'BANK_INDUK' | 'PENGEPUL'; destinationName: string | null; lastUsedAt: string }[]> {
    const rows = await this.prisma.cashSettlement.findMany({
      where: { komunitasId, destinationType: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { destinationType: true, destinationName: true, createdAt: true },
      take: 500
    });
    const seen = new Set<string>();
    const out: { destinationType: 'BANK_INDUK' | 'PENGEPUL'; destinationName: string | null; lastUsedAt: string }[] = [];
    for (const r of rows) {
      const key = `${r.destinationType}|${(r.destinationName ?? '').toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ destinationType: r.destinationType!, destinationName: r.destinationName, lastUsedAt: r.createdAt.toISOString() });
    }
    return out;
  }

  /** Keputusan 10 Des: bila `petugasCanRecordCashSettlement` mati, PETUGAS (bukan Pengurus/admin) ditolak 403 saat membuat penyelesaian. */
  private async assertPetugasMayRecord(komunitasId: string, user: AuthUser): Promise<void> {
    const mine = user.memberships.filter((m) => m.komunitasId === komunitasId);
    if (user.globalRole || mine.some((m) => m.role === 'PENGURUS') || !mine.some((m) => m.role === 'PETUGAS')) return;
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { petugasCanRecordCashSettlement: true } });
    if (k && !k.petugasCanRecordCashSettlement) {
      throw new ForbiddenException('Petugas tidak diizinkan mencatat Setoran Bank di komunitas ini. Diatur Pengurus.');
    }
  }

  private async canVerify(t: Candidate, user: AuthUser): Promise<boolean> {
    try {
      await this.transactions.assertCanVerify(t, user, 'menyelesaikan setoran ini dengan bank sampah');
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    }
  }

  /** Verified, unpaid, not-yet-settled deposits of a komunitas that shows rupiah — optionally narrowed to `ids`. */
  private findCandidates(komunitasId: string, ids?: string[]): Promise<Candidate[]> {
    return this.prisma.wasteTransaction.findMany({
      where: {
        ...(ids ? { id: { in: ids } } : {}),
        komunitasId,
        deletedAt: null,
        status: 'VERIFIED',
        cashPaidAt: null,
        cashPaidAmount: null,
        komunitas: { rewardDisplay: { in: ['RUPIAH', 'BOTH'] } },
        settlementItems: { none: { settlement: { status: 'CONFIRMED' } } }
      },
      include: CANDIDATE_INCLUDE,
      orderBy: { createdAt: 'asc' }
    });
  }

  async eligible(komunitasId: string, user: AuthUser): Promise<SettlementCandidate[]> {
    const rows = (await this.findCandidates(komunitasId)).filter((t) => pointsOf(t) > 0);
    const rounding = await this.roundingOf(komunitasId);
    const result: SettlementCandidate[] = [];
    for (const t of rows) {
      if (!(await this.canVerify(t, user))) continue;
      const points = pointsOf(t);
      result.push({
        transactionId: t.id,
        createdAt: t.createdAt.toISOString(),
        anggotaName: t.anggotaMembership?.user.name ?? null,
        pointsAwarded: points,
        estimatedAmount: estimateOf(t, rounding),
        // Kartu Setoran Bank di Beranda Pengurus (frame 76996) menampilkan total kg setoran yang belum diselesaikan.
        totalWeightKg: Number(t.totalWeightKg),
        nilaiNol: Number(t.totalValue) <= 0
      });
    }
    return result;
  }

  /** Loads the requested deposits, checks they are all settleable by `user`, and returns them in request order. */
  private async loadSettleable(komunitasId: string, ids: string[], user: AuthUser): Promise<Candidate[]> {
    const rows = await this.findCandidates(komunitasId, ids);
    const byId = new Map(rows.map((t) => [t.id, t]));
    const ordered = ids.map((id) => byId.get(id));
    if (ordered.some((t) => !t || pointsOf(t) <= 0)) {
      throw new BadRequestException(
        'Sebagian setoran tidak bisa diselesaikan: belum diverifikasi, sudah dibayar/diselesaikan, atau bukan milik komunitas ini'
      );
    }
    const found = ordered as Candidate[];
    for (const t of found) {
      if (!(await this.canVerify(t, user))) {
        throw new ForbiddenException(
          'Anda tidak dapat menyelesaikan salah satu setoran ini (setoran atas nama Anda sendiri diproses pihak lain)'
        );
      }
    }
    return found;
  }

  async preview(komunitasId: string, dto: PreviewSettlementDto, user: AuthUser): Promise<SettlementSuggestion> {
    const rows = await this.loadSettleable(komunitasId, dto.transactionIds, user);
    const shares = allocateProportionally(
      dto.totalReceived,
      rows.map((t) => Number(t.totalValue)),
      await this.roundingOf(komunitasId)
    );
    return {
      totalReceived: dto.totalReceived,
      allocated: shares.reduce((a, b) => a + b, 0),
      items: rows.map((t, i) => ({
        transactionId: t.id,
        suggestedAmount: shares[i],
        currentPoints: pointsOf(t),
        nilaiNol: Number(t.totalValue) <= 0
      }))
    };
  }

  async confirm(komunitasId: string, dto: ConfirmSettlementDto, user: AuthUser) {
    await assertKomunitasUangTerbuka(this.prisma, komunitasId);
    await this.assertPetugasMayRecord(komunitasId, user);
    if (dto.destinationName?.trim() && !dto.destinationType)
      throw new BadRequestException('Jenis tujuan wajib diisi bila nama tujuan diisi');
    if (dto.receiptPhotoUrl && !this.media?.isOwnMediaUrl(dto.receiptPhotoUrl, RECEIPT_MEDIA_FOLDER)) {
      throw new BadRequestException('Foto tanda terima harus diunggah lewat aplikasi');
    }
    const ids = dto.items.map((i) => i.transactionId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Ada setoran yang dimasukkan dua kali');
    const rows = await this.loadSettleable(komunitasId, ids, user);

    const finalTotal = dto.items.reduce((sum, i) => sum + i.finalAmount, 0);
    if (finalTotal > dto.totalReceived) {
      throw new BadRequestException('Total yang dibagikan ke anggota melebihi uang yang diterima dari bank sampah');
    }
    // The suggestion is recomputed server-side so the audit trail can't be skewed by the client.
    const suggested = allocateProportionally(
      dto.totalReceived,
      rows.map((t) => Number(t.totalValue)),
      await this.roundingOf(komunitasId)
    );

    // Points come from weight (platform point rules), so a settlement only adjusts the rupiah; points stay as awarded.
    const payouts: { userId: string | null; amount: number; weightKg: number }[] = [];

    const settlement = await this.prisma.$transaction(async (tx) => {
      const created = await tx.cashSettlement.create({
        data: {
          komunitasId,
          createdById: user.id,
          totalReceived: dto.totalReceived,
          note: dto.note?.trim() || null,
          destinationType: dto.destinationType ?? null,
          destinationName: dto.destinationName?.trim() || null,
          finalWeightKg: dto.finalWeightKg ?? null,
          bankPricePerKg: dto.bankPricePerKg ?? null,
          bankTotalPrice: dto.bankTotalPrice ?? null,
          receiptPhotoUrl: dto.receiptPhotoUrl ?? null,
          items: {
            create: dto.items.map((item, i) => ({
              transactionId: item.transactionId,
              suggestedAmount: suggested[i],
              finalAmount: item.finalAmount,
              adjusted: item.finalAmount !== suggested[i],
              pointsBefore: pointsOf(rows[i]),
              pointsAfter: pointsOf(rows[i])
            }))
          }
        }
      });
      for (const [i, item] of dto.items.entries()) {
        const row = rows[i];
        // Guarded update: a concurrent settlement or "mark paid" makes this match nothing and aborts the whole batch.
        // Settling is the moment the money is handed to the anggota, so the deposit is marked paid right away.
        const { count } = await tx.wasteTransaction.updateMany({
          where: { id: item.transactionId, deletedAt: null, cashPaidAt: null, cashPaidAmount: null },
          data: { cashPaidAmount: item.finalAmount, cashPaidAt: new Date(), cashPaidById: user.id }
        });
        if (count !== 1) throw new BadRequestException('Salah satu setoran baru saja berubah status. Muat ulang lalu coba lagi.');

        await tx.auditLog.create({
          data: {
            actorId: user.id,
            action: 'WASTE_TRANSACTION_CASH_PAID',
            entityType: 'WasteTransaction',
            entityId: row.id,
            komunitasId,
            diff: { cashAmount: item.finalAmount, settlementId: created.id } as Prisma.InputJsonValue
          }
        });
        payouts.push({ userId: row.anggotaMembership?.user.id ?? null, amount: item.finalAmount, weightKg: Number(row.totalWeightKg) });
      }
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'CASH_SETTLEMENT_CONFIRMED',
          entityType: 'CashSettlement',
          entityId: created.id,
          komunitasId,
          diff: { komunitasId, totalReceived: dto.totalReceived, totalFinal: finalTotal, items: dto.items.length } as Prisma.InputJsonValue
        }
      });
      return created;
    });

    for (const c of payouts) {
      if (!c.userId) continue;
      void this.notifications
        .notify(
          c.userId,
          'POINTS',
          'Uang setoran diterima',
          `Uang ${formatRupiah(c.amount)} untuk setoran ${c.weightKg.toFixed(1)} kg sudah dibayarkan.`
        )
        .catch(() => undefined);
    }

    return (await this.toEntries([settlement.id]))[0];
  }

  async cancel(komunitasId: string, id: string, user: AuthUser, reasonInput?: string) {
    await assertKomunitasUangTerbuka(this.prisma, komunitasId);
    const reason = reasonInput?.trim() ?? '';
    if (reason.length < 1) throw new BadRequestException('Alasan pembatalan wajib diisi');
    if (reason.length > 300) throw new BadRequestException('Alasan pembatalan maksimal 300 karakter');
    // Admin A3-D9: admin global wajib beralasan 5..300, audit byAdmin, notifikasi Pengurus.
    const adminWhy = isAdminActor(user) ? adminReason(user, reasonInput) : null;
    const settlement = await this.prisma.cashSettlement.findFirst({
      where: { id, komunitasId },
      include: {
        items: {
          include: {
            transaction: {
              select: {
                id: true,
                cashPaidAt: true,
                anggotaMembershipId: true,
                totalWeightKg: true,
                anggotaMembership: { select: { userId: true } }
              }
            }
          }
        }
      }
    });
    if (!settlement) throw new NotFoundException('Penyelesaian tidak ditemukan');
    if (settlement.status === 'CANCELLED') throw new BadRequestException('Penyelesaian ini sudah dibatalkan');
    // Settlements made after points started following the final amount also marked each deposit paid
    // (pointsBefore is set); undoing one reverts both. An older settlement only froze the amount, so a paid
    // mark on it was made separately and still has to be undone by hand first.
    if (settlement.items.some((i) => i.pointsBefore === null && i.transaction.cashPaidAt)) {
      throw new BadRequestException('Sebagian uang sudah dibayarkan ke anggota. Batalkan penanda "sudah dibayar" dulu.');
    }

    await this.prisma.$transaction(async (tx) => {
      // Klaim pembatalan lebih dulu dengan update bersyarat status: dua pembatalan paralel saling menunggu di baris ini,
      // yang kedua mendapat count 0 (setelah yang pertama commit) dan berhenti sebelum menyentuh poin/penanda bayar.
      const claim = await tx.cashSettlement.updateMany({
        where: { id, komunitasId, status: { not: 'CANCELLED' } },
        data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledById: user.id, cancelReason: reason }
      });
      if (claim.count !== 1) throw new ConflictException('Penyelesaian ini sudah dibatalkan');
      for (const item of settlement.items) {
        const restoring = item.pointsBefore !== null;
        await tx.wasteTransaction.update({
          where: { id: item.transactionId },
          data: restoring ? { cashPaidAmount: null, cashPaidAt: null, cashPaidById: null } : { cashPaidAmount: null }
        });
        if (restoring && item.transaction.anggotaMembershipId) {
          await this.pointsWallet.replaceEarnedPoints(
            item.transactionId,
            item.transaction.anggotaMembershipId,
            item.pointsBefore!,
            'Penyesuaian poin: penyelesaian bank sampah dibatalkan',
            tx
          );
        }
      }
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'CASH_SETTLEMENT_CANCELLED',
          entityType: 'CashSettlement',
          entityId: id,
          komunitasId,
          diff: { komunitasId, reason, ...(adminWhy ? { byAdmin: true } : {}) }
        }
      });
    });

    if (adminWhy) {
      await notifyPengurusAdminChange(this.prisma, user, komunitasId, 'pembatalan Setoran Bank', adminWhy, {
        action: 'CASH_SETTLEMENT_CANCELLED',
        settlementId: id
      });
    }

    // Pengurus tahap 2: setiap anggota yang setorannya ikut penyelesaian ini diberi tahu (satu pesan per orang), kecuali pelaku sendiri.
    const affected = new Set<string>();
    for (const item of settlement.items) {
      const userId = item.transaction.anggotaMembership?.userId;
      if (userId && userId !== user.id) affected.add(userId);
    }
    for (const userId of affected) {
      void this.notifications
        .notify(
          userId,
          'TRANSACTION',
          'Setoran Bank dibatalkan',
          `Penyelesaian Setoran Bank yang memuat setoran Anda dibatalkan. Alasan: ${reason}`,
          {
            komunitasId,
            settlementId: id
          }
        )
        .catch(() => undefined);
    }

    // Keputusan pemilik 10 Des: cukup satu notifikasi per anggota (di atas). Notifikasi POINTS lama
    // "Pembayaran uang setoran dibatalkan" tidak lagi dikirim dari jalur ini (jalur setCashPaid tetap memakainya).

    return (await this.toEntries([id]))[0];
  }

  async list(komunitasId: string): Promise<CashSettlementEntry[]> {
    const rows = await this.prisma.cashSettlement.findMany({
      where: { komunitasId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
      take: 100
    });
    return this.toEntries(rows.map((r) => r.id));
  }

  /** Paginasi kursor (kursor = id penyelesaian terakhir halaman sebelumnya). Urutan stabil: createdAt desc, id desc. */
  async listPage(
    komunitasId: string,
    cursor: string | undefined,
    limit: number
  ): Promise<{ items: CashSettlementEntry[]; nextCursor: string | null }> {
    const rows = await this.prisma.cashSettlement.findMany({
      where: { komunitasId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
    });
    const hasMore = rows.length > limit;
    const ids = rows.slice(0, limit).map((r) => r.id);
    return { items: await this.toEntries(ids), nextCursor: hasMore ? ids[ids.length - 1] : null };
  }

  async detail(komunitasId: string, id: string): Promise<CashSettlementEntry> {
    const found = await this.prisma.cashSettlement.findFirst({ where: { id, komunitasId }, select: { id: true } });
    if (!found) throw new NotFoundException('Penyelesaian tidak ditemukan');
    return (await this.toEntries([id]))[0];
  }

  private async toEntries(ids: string[]): Promise<CashSettlementEntry[]> {
    const rows = await this.prisma.cashSettlement.findMany({
      where: { id: { in: ids } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: {
        items: {
          include: {
            transaction: {
              select: {
                totalWeightKg: true,
                komunitasId: true,
                anggotaMembership: { select: { memberCode: true, user: { select: { name: true } } } },
                recordedByMembership: { select: { role: true } },
                lines: { orderBy: { id: 'asc' }, select: { catalogItem: { select: { sku: true } } } }
              }
            }
          }
        }
      }
    });
    const creators = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.flatMap((r) => [r.createdById, r.cancelledById].filter((v): v is string => !!v)))] } },
      select: { id: true, name: true }
    });
    const creatorName = new Map(creators.map((u) => [u.id, u.name]));

    return rows.map((s) => {
      const items = s.items.map((i) => {
        const suggestedAmount = Number(i.suggestedAmount);
        const finalAmount = Number(i.finalAmount);
        return {
          transactionId: i.transactionId,
          anggotaName: i.transaction.anggotaMembership?.user.name ?? null,
          suggestedAmount,
          finalAmount,
          adjusted: i.adjusted,
          memberCode: i.transaction.anggotaMembership?.memberCode ?? null,
          lineCodes: [...new Set(i.transaction.lines.map((l) => l.catalogItem?.sku).filter((v): v is string => !!v))],
          totalWeightKg: Number(i.transaction.totalWeightKg),
          // Peran pencatat setoran (hanya PETUGAS/PENGURUS bermakna); null bila lapor mandiri atau data lama.
          recorderRole: ((): 'PETUGAS' | 'PENGURUS' | null => {
            const r = i.transaction.recordedByMembership?.role;
            return r === 'PETUGAS' || r === 'PENGURUS' ? r : null;
          })(),
          pointsBefore: i.pointsBefore,
          pointsAfter: i.pointsAfter,
          flagged: Math.abs(finalAmount - suggestedAmount) > Math.max(suggestedAmount, ROUNDING_RP) * FLAG_THRESHOLD
        };
      });
      const totalFinal = items.reduce((sum, i) => sum + i.finalAmount, 0);
      const totalWeightKg = s.items.reduce((sum, i) => sum + Number(i.transaction.totalWeightKg), 0);
      const finalWeightKg = s.finalWeightKg === null ? null : Number(s.finalWeightKg);
      return {
        id: s.id,
        status: s.status,
        totalReceived: Number(s.totalReceived),
        totalSuggested: items.reduce((sum, i) => sum + i.suggestedAmount, 0),
        totalFinal,
        retained: Number(s.totalReceived) - totalFinal,
        note: s.note,
        createdByName: creatorName.get(s.createdById) ?? null,
        confirmedAt: s.confirmedAt.toISOString(),
        cancelledAt: s.cancelledAt?.toISOString() ?? null,
        cancelledByName: s.cancelledById ? (creatorName.get(s.cancelledById) ?? null) : null,
        cancelReason: s.cancelReason,
        destinationType: s.destinationType,
        destinationName: s.destinationName,
        totalWeightKg: Math.round(totalWeightKg * 1000) / 1000,
        finalWeightKg,
        weightDifferenceKg: finalWeightKg === null ? null : Math.round((totalWeightKg - finalWeightKg) * 1000) / 1000,
        bankPricePerKg: s.bankPricePerKg === null ? null : Number(s.bankPricePerKg),
        bankTotalPrice: s.bankTotalPrice === null ? null : Number(s.bankTotalPrice),
        receiptPhotoUrl: s.receiptPhotoUrl,
        adjustedCount: items.filter((i) => i.adjusted).length,
        flaggedCount: items.filter((i) => i.flagged).length,
        items
      };
    });
  }
}
