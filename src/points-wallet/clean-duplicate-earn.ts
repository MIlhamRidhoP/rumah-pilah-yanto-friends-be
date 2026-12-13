import { Prisma, PrismaClient } from '@green-community/database';
import { PointsWalletService } from './points-wallet.service';

export interface DuplicateEarnCleanupResult {
  duplicateTransactions: number;
  nonVerifiedTransactions: number;
  entriesCleaned: number;
  pointsAdjusted: number;
}

/**
 * Keputusan tim No. 14: bersihkan poin EARN ganda (lebih dari satu EARN per setoran)
 * dan poin EARN yang tercatat pada setoran berstatus selain VERIFIED, lewat PointsWalletService.
 */
export async function cleanDuplicateEarn(
  prisma: PrismaClient,
  pointsWallet: PointsWalletService,
  apply: boolean
): Promise<DuplicateEarnCleanupResult> {
  const earnRows = await prisma.pointsLedgerEntry.findMany({
    where: { type: 'EARN', transactionId: { not: null } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { transaction: { select: { id: true, status: true } } }
  });

  const byTx = new Map<string, typeof earnRows>();
  for (const row of earnRows) {
    if (!row.transactionId) continue;
    const list = byTx.get(row.transactionId) ?? [];
    list.push(row);
    byTx.set(row.transactionId, list);
  }

  let duplicateTransactions = 0;
  let nonVerifiedTransactions = 0;
  let entriesCleaned = 0;
  let pointsAdjusted = 0;

  for (const [txId, rows] of byTx.entries()) {
    const status = rows[0].transaction?.status;
    let excess: typeof rows = [];
    let reason = '';

    if (status && status !== 'VERIFIED') {
      nonVerifiedTransactions += 1;
      excess = rows;
      reason = `Koreksi poin EARN pada setoran berstatus ${status} (keputusan tim No. 14)`;
    } else if (rows.length > 1) {
      duplicateTransactions += 1;
      // Pertahankan baris EARN tertua (index 0); sisanya kelebihan.
      excess = rows.slice(1);
      reason = 'Koreksi poin EARN ganda pada setoran yang sama (keputusan tim No. 14)';
    }

    if (excess.length === 0) continue;

    const totalExcess = excess.reduce((sum, r) => sum + r.points, 0);
    console.log(`  - Transaksi ${txId} (status=${status ?? 'UNKNOWN'}): ${excess.length} baris berlebih, total -${totalExcess} poin`);

    if (!apply) {
      entriesCleaned += excess.length;
      pointsAdjusted += totalExcess;
      continue;
    }

    const byMember = new Map<string, typeof excess>();
    for (const r of excess) {
      const mList = byMember.get(r.membershipId) ?? [];
      mList.push(r);
      byMember.set(r.membershipId, mList);
    }

    await prisma.$transaction(async (tx) => {
      await tx.pointsLedgerEntry.updateMany({
        where: { id: { in: excess.map((r) => r.id) } },
        data: { type: 'ADJUST', transactionId: null }
      });

      for (const [membershipId, mRows] of byMember.entries()) {
        const mExcess = mRows.reduce((sum, r) => sum + r.points, 0);
        if (mExcess > 0) {
          await pointsWallet.adjustPoints(membershipId, -mExcess, reason, tx);
        }
      }

      await tx.auditLog.create({
        data: {
          actorId: null,
          action: 'POINTS_DUPLICATE_EARN_CLEANED',
          entityType: 'WasteTransaction',
          entityId: txId,
          diff: {
            reason,
            cleanedEntryIds: excess.map((r) => r.id),
            pointsAdjusted: -totalExcess
          } as Prisma.InputJsonValue
        }
      });
    });

    entriesCleaned += excess.length;
    pointsAdjusted += totalExcess;
  }

  return { duplicateTransactions, nonVerifiedTransactions, entriesCleaned, pointsAdjusted };
}
