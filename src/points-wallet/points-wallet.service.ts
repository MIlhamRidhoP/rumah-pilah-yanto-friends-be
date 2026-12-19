import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@green-community/database';
import type { AuthUser, PaginatedData, PointsBalance, PointsLedgerEntrySummary } from '@green-community/types';
import { PrismaService } from '../prisma/prisma.service';
import { membershipsUntukBaca } from '../common/membership-baca';
import { assertAdminRegionForKomunitas } from '../common/super-admin';
import type { PointsEarnEvent } from './points-wallet.types';

type PrismaTx = Prisma.TransactionClient | PrismaService;

@Injectable()
export class PointsWalletService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Keputusan tim No. 20: akses baca saldo & riwayat poin disamakan dengan buku tabungan —
   * pemilik keanggotaan, PETUGAS atau PENGURUS komunitas tersebut, atau admin global.
   */
  async assertAccess(user: AuthUser, membershipId: string): Promise<void> {
    if (user.globalRole) {
      // Admin Wilayah (dengan regionScope) tidak boleh membaca saldo poin di luar wilayahnya.
      const target = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId }, select: { komunitasId: true } });
      if (target) await assertAdminRegionForKomunitas(this.prisma, user, target.komunitasId);
      return;
    }
    // Keanggotaan nonaktif tetap boleh membaca poinnya sendiri (keputusan 3a).
    if (membershipsUntukBaca(user).some((m) => m.membershipId === membershipId)) return;

    const membership = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId } });
    if (!membership) throw new NotFoundException('Membership tidak ditemukan');

    const isStaff = user.memberships.some(
      (m) => m.komunitasId === membership.komunitasId && (m.role === 'PENGURUS' || m.role === 'PETUGAS')
    );
    if (!isStaff) throw new ForbiddenException('Anda tidak memiliki akses ke saldo poin ini');
  }

  async getBalance(membershipId: string): Promise<PointsBalance> {
    const [latest, earned] = await Promise.all([
      this.prisma.pointsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { createdAt: 'desc' } }),
      // Lifetime = every point ever earned. Redeeming a reward writes a REDEEM row and must
      // not lower this, so tier/level stays monotonic.
      this.prisma.pointsLedgerEntry.aggregate({ where: { membershipId, type: 'EARN' }, _sum: { points: true } })
    ]);
    const balance = latest?.balanceAfter ?? 0;
    return { membershipId, balance, lifetimePoints: earned._sum.points ?? Math.max(balance, 0) };
  }

  async getLedger(membershipId: string, page = 1, pageSize = 20): Promise<PaginatedData<PointsLedgerEntrySummary>> {
    const [rows, total] = await Promise.all([
      this.prisma.pointsLedgerEntry.findMany({
        where: { membershipId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.pointsLedgerEntry.count({ where: { membershipId } })
    ]);

    const items: PointsLedgerEntrySummary[] = rows.map((e) => ({
      id: e.id,
      type: e.type as PointsLedgerEntrySummary['type'],
      points: e.points,
      balanceAfter: e.balanceAfter,
      createdAt: e.createdAt.toISOString(),
      description: e.description,
      transactionId: e.transactionId
    }));

    return { items, total, page, pageSize };
  }

  /**
   * Single source of truth for balance math on the EARN side — computes balanceAfter inside a transaction to avoid races.
   * Keputusan tim No. 91: menerima `tx` opsional agar penulisan poin setoran berjalan atomik di dalam `$transaction` verifikasi.
   */
  async awardPoints(
    membershipId: string,
    points: number,
    description: string,
    transactionId?: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<{ balanceAfter: number }> {
    const run = async (client: Prisma.TransactionClient) => {
      // Serialize concurrent earn/redeem calls for this membership so "read latest balance, then insert" can't race.
      // pg_advisory_xact_lock returns void, which $queryRaw can't deserialize — use $executeRaw instead.
      await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${membershipId})::bigint)`;
      const latest = await client.pointsLedgerEntry.findFirst({
        where: { membershipId },
        orderBy: { createdAt: 'desc' }
      });
      const balanceAfter = (latest?.balanceAfter ?? 0) + points;
      const at = new Date(Math.max(Date.now(), (latest?.createdAt.getTime() ?? 0) + 1));
      try {
        await client.pointsLedgerEntry.create({
          data: {
            membershipId,
            transactionId: transactionId ?? null,
            type: 'EARN',
            points,
            balanceAfter,
            description,
            createdAt: at
          }
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException('Poin untuk setoran ini sudah pernah dicatat.');
        }
        throw err;
      }
      return { balanceAfter };
    };
    return tx ? run(tx) : this.prisma.$transaction(run);
  }

  /**
   * Single source of truth for balance math on the REDEEM side — throws BadRequestException if it would go negative.
   * Pass `tx` to run inside the caller's own $transaction (B01: tukar poin mengurangi stok hadiah dan memotong poin
   * secara atomik); the advisory lock and balance check are identical either way.
   */
  async deductPoints(
    membershipId: string,
    points: number,
    description: string,
    redemptionId?: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<{ balanceAfter: number }> {
    const run = async (tx: Prisma.TransactionClient) => {
      // Serialize concurrent earn/redeem calls for this membership so "read latest balance, then insert" can't race.
      // pg_advisory_xact_lock returns void, which $queryRaw can't deserialize — use $executeRaw instead.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${membershipId})::bigint)`;
      const latest = await tx.pointsLedgerEntry.findFirst({
        where: { membershipId },
        orderBy: { createdAt: 'desc' }
      });
      const currentBalance = latest?.balanceAfter ?? 0;
      if (currentBalance < points) {
        throw new BadRequestException('Poin tidak cukup');
      }
      const balanceAfter = currentBalance - points;
      await tx.pointsLedgerEntry.create({
        data: {
          membershipId,
          redemptionId: redemptionId ?? null,
          type: 'REDEEM',
          points,
          balanceAfter,
          description
        }
      });
      return { balanceAfter };
    };
    return tx ? run(tx) : this.prisma.$transaction(run);
  }

  /**
   * Keputusan tim No. 8: penyesuaian poin (ADJUST, positif/negatif) melalui jalur resmi
   * PointsWalletService. Menerima `tx` agar dapat berjalan atomik dalam satu transaksi bersama
   * buku tabungan (mis. konversi saldo rupiah ke poin saat ganti mode) dengan advisory lock
   * dan urutan `createdAt` yang sama seperti metode lainnya.
   */
  async adjustPoints(
    membershipId: string,
    points: number,
    description: string,
    tx?: Prisma.TransactionClient,
    redemptionId?: string | null
  ): Promise<{ balanceAfter: number }> {
    const run = async (client: Prisma.TransactionClient) => {
      await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${membershipId})::bigint)`;
      const latest = await client.pointsLedgerEntry.findFirst({
        where: { membershipId },
        orderBy: { createdAt: 'desc' }
      });
      const balanceAfter = (latest?.balanceAfter ?? 0) + points;
      const at = new Date(Math.max(Date.now(), (latest?.createdAt.getTime() ?? 0) + 1));
      await client.pointsLedgerEntry.create({
        data: {
          membershipId,
          transactionId: null,
          redemptionId: redemptionId ?? null,
          type: 'ADJUST',
          points,
          balanceAfter,
          description,
          createdAt: at
        }
      });
      return { balanceAfter };
    };
    return tx ? run(tx) : this.prisma.$transaction(run);
  }

  @OnEvent('points.earn')
  async handlePointsEarn(payload: PointsEarnEvent): Promise<void> {
    if (payload.points <= 0) return;
    await this.awardPoints(payload.membershipId, payload.points, payload.description, payload.transactionId ?? null);
  }

  /**
   * Reverses whatever EARN points a since-deleted WasteTransaction handed out, via a negative
   * ADJUST entry — never a raw delete of the original EARN row, since balanceAfter downstream of
   * it depends on it having existed. Detaches the EARN row's transactionId first (set to null,
   * not cascaded) so the caller can delete the WasteTransaction row afterward without hitting the
   * FK. Accepts an optional `tx` so it can run atomically inside the caller's own $transaction —
   * that ordering (detach + adjust, then delete) must not be split across two transactions, or a
   * failure between them would leave points reversed for a transaction that's still there.
   * Allowed to push balanceAfter negative: this is a correction for points that shouldn't have
   * been earned, not a member-initiated redemption, so insufficient-balance rules don't apply.
   */
  async reverseEarnedPoints(
    transactionId: string,
    membershipId: string,
    description: string,
    tx: PrismaTx = this.prisma
  ): Promise<{ pointsReversed: number }> {
    const earnedEntries = await tx.pointsLedgerEntry.findMany({ where: { transactionId, type: 'EARN' } });
    const pointsToReverse = earnedEntries.reduce((sum, e) => sum + e.points, 0);
    if (pointsToReverse <= 0) return { pointsReversed: 0 };

    // Retired rows become ADJUST so "lifetime points" (sum of EARN) stops counting points that were reversed.
    await tx.pointsLedgerEntry.updateMany({ where: { transactionId, type: 'EARN' }, data: { transactionId: null, type: 'ADJUST' } });

    // Same advisory-lock pattern as awardPoints/deductPoints to keep balanceAfter race-free.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${membershipId})::bigint)`;
    const latest = await tx.pointsLedgerEntry.findFirst({
      where: { membershipId },
      orderBy: { createdAt: 'desc' }
    });
    const balanceAfter = (latest?.balanceAfter ?? 0) - pointsToReverse;
    await tx.pointsLedgerEntry.create({
      data: {
        membershipId,
        transactionId: null,
        type: 'ADJUST',
        points: -pointsToReverse,
        balanceAfter,
        description
      }
    });

    return { pointsReversed: pointsToReverse };
  }

  /**
   * Re-values the EARN points of a transaction to `newPoints` in one go: the old EARN rows are detached
   * and offset by a negative ADJUST entry (same convention as reverseEarnedPoints), then a fresh EARN row
   * carrying the transaction id is written. Runs inside the caller's `tx` so it commits atomically with
   * whatever triggered it (a bank-sampah settlement). Entries get strictly increasing timestamps because
   * "latest entry" decides the balance chain and rows created in one DB transaction can share a timestamp.
   */
  async replaceEarnedPoints(
    transactionId: string,
    membershipId: string,
    newPoints: number,
    description: string,
    tx: PrismaTx = this.prisma
  ): Promise<{ pointsBefore: number; pointsAfter: number }> {
    // Kunci dulu, baru baca EARN: pembaca yang menunggu kunci melihat hasil penulis sebelumnya, bukan data basi.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${membershipId})::bigint)`;
    const earnedEntries = await tx.pointsLedgerEntry.findMany({ where: { transactionId, type: 'EARN' } });
    const pointsBefore = earnedEntries.reduce((sum, e) => sum + e.points, 0);
    if (pointsBefore === newPoints) return { pointsBefore, pointsAfter: newPoints };

    const latest = await tx.pointsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { createdAt: 'desc' } });
    let balance = latest?.balanceAfter ?? 0;
    let at = Math.max(Date.now(), (latest?.createdAt.getTime() ?? 0) + 1);

    if (pointsBefore > 0) {
      // Retired rows become ADJUST so "lifetime points" (sum of EARN) doesn't count both the old and new value.
      await tx.pointsLedgerEntry.updateMany({ where: { transactionId, type: 'EARN' }, data: { transactionId: null, type: 'ADJUST' } });
      balance -= pointsBefore;
      await tx.pointsLedgerEntry.create({
        data: {
          membershipId,
          transactionId: null,
          type: 'ADJUST',
          points: -pointsBefore,
          balanceAfter: balance,
          description,
          createdAt: new Date(at)
        }
      });
      at += 1;
    }
    if (newPoints > 0) {
      balance += newPoints;
      await tx.pointsLedgerEntry.create({
        data: { membershipId, transactionId, type: 'EARN', points: newPoints, balanceAfter: balance, description, createdAt: new Date(at) }
      });
    }

    return { pointsBefore, pointsAfter: newPoints };
  }
}
