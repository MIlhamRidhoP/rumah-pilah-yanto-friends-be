-- CreateEnum
CREATE TYPE "CashSettlementStatus" AS ENUM ('CONFIRMED', 'CANCELLED');

-- CreateTable
CREATE TABLE "cash_settlements" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "totalReceived" DECIMAL(12,2) NOT NULL,
    "status" "CashSettlementStatus" NOT NULL DEFAULT 'CONFIRMED',
    "note" TEXT,
    "confirmedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cash_settlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_settlement_items" (
    "id" TEXT NOT NULL,
    "settlementId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "suggestedAmount" DECIMAL(12,2) NOT NULL,
    "finalAmount" DECIMAL(12,2) NOT NULL,
    "adjusted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "cash_settlement_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "cash_settlements_komunitasId_status_createdAt_idx" ON "cash_settlements"("komunitasId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "cash_settlement_items_settlementId_idx" ON "cash_settlement_items"("settlementId");

-- CreateIndex
CREATE INDEX "cash_settlement_items_transactionId_idx" ON "cash_settlement_items"("transactionId");

-- AddForeignKey
ALTER TABLE "cash_settlements" ADD CONSTRAINT "cash_settlements_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_settlement_items" ADD CONSTRAINT "cash_settlement_items_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "cash_settlements"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_settlement_items" ADD CONSTRAINT "cash_settlement_items_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "waste_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

