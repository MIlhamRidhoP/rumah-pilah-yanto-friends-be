-- AlterTable
ALTER TABLE "users" ADD COLUMN "defaultCashPercent" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "waste_transactions"
  ADD COLUMN "cashPercent" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "cashAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "cashPaidAt" TIMESTAMP(3),
  ADD COLUMN "cashPaidById" TEXT;
