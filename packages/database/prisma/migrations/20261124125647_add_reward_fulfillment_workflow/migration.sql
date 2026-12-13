-- CreateEnum
CREATE TYPE "RewardFulfillmentMethod" AS ENUM ('AMBIL_DI_KOMUNITAS', 'DIGITAL', 'PARTNER');

-- AlterTable
ALTER TABLE "reward_catalog_items" ADD COLUMN     "fulfillmentInfo" TEXT,
ADD COLUMN     "fulfillmentMethod" "RewardFulfillmentMethod" NOT NULL DEFAULT 'AMBIL_DI_KOMUNITAS';

-- AlterTable
ALTER TABLE "reward_redemptions" ADD COLUMN     "cancelReason" TEXT,
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledById" TEXT,
ADD COLUMN     "deliveryNote" TEXT,
ADD COLUMN     "fulfilledById" TEXT;

-- CreateIndex
CREATE INDEX "reward_redemptions_status_redeemedAt_idx" ON "reward_redemptions"("status", "redeemedAt");

-- Keputusan tim No. 12: isi cara penyerahan hadiah lama berdasarkan kategori saat migrasi.
UPDATE "reward_catalog_items"
SET "fulfillmentMethod" = 'DIGITAL'
WHERE "category" IN ('VOUCHER', 'PULSA');

UPDATE "reward_catalog_items"
SET "fulfillmentMethod" = 'PARTNER'
WHERE "category" = 'DONASI';
