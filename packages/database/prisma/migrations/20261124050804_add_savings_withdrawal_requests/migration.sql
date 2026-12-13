-- CreateEnum
CREATE TYPE "SavingsWithdrawalRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateTable
CREATE TABLE "savings_withdrawal_requests" (
    "id" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "status" "SavingsWithdrawalRequestStatus" NOT NULL DEFAULT 'PENDING',
    "note" TEXT,
    "requestedById" TEXT NOT NULL,
    "processedById" TEXT,
    "processedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "savingsEntryId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "savings_withdrawal_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "savings_withdrawal_requests_savingsEntryId_key" ON "savings_withdrawal_requests"("savingsEntryId");

-- CreateIndex
CREATE INDEX "savings_withdrawal_requests_komunitasId_status_createdAt_idx" ON "savings_withdrawal_requests"("komunitasId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "savings_withdrawal_requests_membershipId_status_createdAt_idx" ON "savings_withdrawal_requests"("membershipId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "savings_withdrawal_requests" ADD CONSTRAINT "savings_withdrawal_requests_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "komunitas_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "savings_withdrawal_requests" ADD CONSTRAINT "savings_withdrawal_requests_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "savings_withdrawal_requests" ADD CONSTRAINT "savings_withdrawal_requests_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "savings_withdrawal_requests" ADD CONSTRAINT "savings_withdrawal_requests_processedById_fkey" FOREIGN KEY ("processedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
