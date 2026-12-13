-- AlterTable
ALTER TABLE "waste_transactions" ADD COLUMN     "rewardDisplay" "RewardDisplay";

-- Keputusan tim No. 36: isi data lama dari mode imbalan komunitas saat migrasi diterapkan.
UPDATE "waste_transactions" AS wt
SET "rewardDisplay" = k."rewardDisplay"
FROM "komunitas" AS k
WHERE wt."komunitasId" = k."id"
  AND wt."rewardDisplay" IS NULL;
