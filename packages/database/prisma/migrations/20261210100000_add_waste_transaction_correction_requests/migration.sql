-- CreateEnum
CREATE TYPE "CorrectionRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateTable
CREATE TABLE "waste_transaction_correction_requests" (
    "id" TEXT NOT NULL,
    "wasteTransactionId" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "status" "CorrectionRequestStatus" NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(300),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "waste_transaction_correction_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "waste_transaction_correction_requests_komunitasId_status_cr_idx" ON "waste_transaction_correction_requests"("komunitasId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "waste_transaction_correction_requests_wasteTransactionId_st_idx" ON "waste_transaction_correction_requests"("wasteTransactionId", "status");

-- AddForeignKey
ALTER TABLE "waste_transaction_correction_requests" ADD CONSTRAINT "waste_transaction_correction_requests_wasteTransactionId_fkey" FOREIGN KEY ("wasteTransactionId") REFERENCES "waste_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transaction_correction_requests" ADD CONSTRAINT "waste_transaction_correction_requests_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transaction_correction_requests" ADD CONSTRAINT "waste_transaction_correction_requests_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transaction_correction_requests" ADD CONSTRAINT "waste_transaction_correction_requests_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
