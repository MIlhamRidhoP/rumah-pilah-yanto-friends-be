import type { PrismaClient } from '@green-community/database';

export interface ReopenLegacyRedemptionsResult {
  found: number;
  reopened: number;
  items: { id: string; rewardName: string; method: string; redeemedAt: Date }[];
}

/**
 * Keputusan tim No. 12: penukaran hadiah DIGITAL/PARTNER lama yang berstatus FULFILLED
 * tanpa deliveryNote dikembalikan ke PENDING agar dapat diproses lewat alur resmi.
 */
export async function reopenLegacyRedemptions(
  prisma: PrismaClient,
  options: { apply: boolean; actorId?: string | null }
): Promise<ReopenLegacyRedemptionsResult> {
  const candidates = await prisma.rewardRedemption.findMany({
    where: {
      status: 'FULFILLED',
      deliveryNote: null,
      reward: { fulfillmentMethod: { in: ['DIGITAL', 'PARTNER'] } }
    },
    include: { reward: { select: { name: true, fulfillmentMethod: true } } },
    orderBy: { redeemedAt: 'asc' }
  });

  const items = candidates.map((c) => ({
    id: c.id,
    rewardName: c.reward.name,
    method: c.reward.fulfillmentMethod,
    redeemedAt: c.redeemedAt
  }));

  if (!options.apply || candidates.length === 0) {
    return { found: candidates.length, reopened: 0, items };
  }

  let reopened = 0;
  for (const c of candidates) {
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.rewardRedemption.updateMany({
        where: { id: c.id, status: 'FULFILLED', deliveryNote: null },
        data: { status: 'PENDING', fulfilledAt: null, fulfilledById: null }
      });
      if (count !== 1) return;
      await tx.auditLog.create({
        data: {
          actorId: options.actorId ?? null,
          action: 'REWARD_REDEMPTION_REOPENED_LEGACY',
          entityType: 'RewardRedemption',
          entityId: c.id,
          diff: {
            fromStatus: 'FULFILLED',
            toStatus: 'PENDING',
            method: c.reward.fulfillmentMethod,
            rewardName: c.reward.name
          } as never
        }
      });
      reopened += 1;
    });
  }

  return { found: candidates.length, reopened, items };
}
