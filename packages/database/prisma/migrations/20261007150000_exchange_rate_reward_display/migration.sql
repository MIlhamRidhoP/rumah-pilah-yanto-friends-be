-- CreateEnum
CREATE TYPE "RewardDisplay" AS ENUM ('POINTS', 'RUPIAH', 'BOTH');

-- AlterTable
ALTER TABLE "komunitas" ADD COLUMN "rewardDisplay" "RewardDisplay" NOT NULL DEFAULT 'POINTS';

-- AlterTable: keep what was already paid out as a frozen amount, then drop the per-deposit split
ALTER TABLE "waste_transactions" ADD COLUMN "cashPaidAmount" DECIMAL(12,2);
UPDATE "waste_transactions" SET "cashPaidAmount" = "cashAmount" WHERE "cashPaidAt" IS NOT NULL;
ALTER TABLE "waste_transactions" DROP COLUMN "cashPercent", DROP COLUMN "cashAmount";

-- AlterTable
ALTER TABLE "users" DROP COLUMN "defaultCashPercent";

-- CreateTable
CREATE TABLE "exchange_rates" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "rupiahPerPoint" DECIMAL(12,2) NOT NULL,
    "setById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "exchange_rates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "exchange_rates_komunitasId_month_key" ON "exchange_rates"("komunitasId", "month");

-- AddForeignKey
ALTER TABLE "exchange_rates" ADD CONSTRAINT "exchange_rates_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
