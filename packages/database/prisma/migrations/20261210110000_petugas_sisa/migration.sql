-- AlterTable: batas staf per komunitas (additive, bawaan 14 dan 7 hari)
ALTER TABLE "komunitas" ADD COLUMN "backdateLimitDays" INTEGER NOT NULL DEFAULT 14,
ADD COLUMN "correctionLimitDays" INTEGER NOT NULL DEFAULT 7;

-- CreateTable
CREATE TABLE "weigh_session_notes" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "sessionDate" DATE NOT NULL,
    "paperTotal" INTEGER NOT NULL,
    "updatedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "weigh_session_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "waste_transaction_views" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "wasteTransactionId" TEXT NOT NULL,
    "viewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "waste_transaction_views_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "weigh_session_notes_komunitasId_sessionDate_key" ON "weigh_session_notes"("komunitasId", "sessionDate");

-- CreateIndex
CREATE INDEX "waste_transaction_views_wasteTransactionId_idx" ON "waste_transaction_views"("wasteTransactionId");

-- CreateIndex
CREATE UNIQUE INDEX "waste_transaction_views_userId_wasteTransactionId_key" ON "waste_transaction_views"("userId", "wasteTransactionId");

-- AddForeignKey
ALTER TABLE "weigh_session_notes" ADD CONSTRAINT "weigh_session_notes_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weigh_session_notes" ADD CONSTRAINT "weigh_session_notes_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transaction_views" ADD CONSTRAINT "waste_transaction_views_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transaction_views" ADD CONSTRAINT "waste_transaction_views_wasteTransactionId_fkey" FOREIGN KEY ("wasteTransactionId") REFERENCES "waste_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
