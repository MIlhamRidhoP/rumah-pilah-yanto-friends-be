import { prisma, Prisma } from '@green-community/database';

/**
 * Retroactive points for the 45 historical Bersih Ceria transactions imported by
 * import-bersih-ceria.ts. Those were created with totalValue = 0 (no price data in the
 * source spreadsheet), so the normal poin = totalValue * 0.1 formula gave everyone 0 points.
 * Per explicit instruction for this one-off backfill: 1 kg = 1 poin, regardless of waste
 * type — this does NOT change totalValue/pricing, it only awards points directly.
 *
 * Mirrors PointsWalletService.awardPoints (advisory-lock + latest-balance chaining) instead
 * of writing PointsLedgerEntry rows directly, since this script runs outside Nest's DI and
 * can't call the service itself — see CLAUDE.md: PointsWalletService is the single source of
 * truth for balanceAfter math.
 *
 * Safe to re-run: skips any transaction that already has an EARN ledger entry.
 *
 * Usage: pnpm backfill:bersih-ceria-points
 */

const IMPORT_TAG = 'bersih-ceria-xlsx-2026';

async function awardPoints(membershipId: string, points: number, description: string, transactionId: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${membershipId})::bigint)`;
    const latest = await tx.pointsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { createdAt: 'desc' } });
    const balanceAfter = (latest?.balanceAfter ?? 0) + points;
    await tx.pointsLedgerEntry.create({
      data: { membershipId, transactionId, type: 'EARN', points, balanceAfter, description }
    });
    return balanceAfter;
  });
}

async function main() {
  const transactions = await prisma.wasteTransaction.findMany({
    where: {
      metadata: { path: ['importSource'], equals: IMPORT_TAG },
      anggotaMembershipId: { not: null }
    },
    select: { id: true, anggotaMembershipId: true, totalWeightKg: true, notes: true }
  });

  console.log(`Found ${transactions.length} historical Bersih Ceria transactions with an anggota.`);

  let awarded = 0;
  let skipped = 0;

  for (const trx of transactions) {
    const already = await prisma.pointsLedgerEntry.findFirst({ where: { transactionId: trx.id, type: 'EARN' } });
    if (already) {
      skipped += 1;
      continue;
    }

    const points = Math.round(new Prisma.Decimal(trx.totalWeightKg).toNumber());
    if (points <= 0) {
      skipped += 1;
      continue;
    }

    await awardPoints(trx.anggotaMembershipId as string, points, `Poin retroaktif (1kg=1poin) - ${trx.notes ?? 'impor historis'}`, trx.id);
    awarded += 1;
  }

  console.log(`Awarded points for ${awarded} transactions, skipped ${skipped} (already awarded or 0kg).`);
}

main()
  .catch((error) => {
    console.error('Points backfill failed:', error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
