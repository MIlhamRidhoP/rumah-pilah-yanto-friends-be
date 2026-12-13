-- AlterTable
ALTER TABLE "waste_transactions" ADD COLUMN     "clientRequestId" VARCHAR(64);

-- CreateIndex
CREATE UNIQUE INDEX "waste_transactions_komunitasId_clientRequestId_key" ON "waste_transactions"("komunitasId", "clientRequestId");

-- Rollback (jalankan manual; tidak dijalankan Prisma):
-- DROP INDEX "waste_transactions_komunitasId_clientRequestId_key";
-- ALTER TABLE "waste_transactions" DROP COLUMN "clientRequestId";
