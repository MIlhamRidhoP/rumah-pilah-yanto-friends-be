-- AlterTable
ALTER TABLE "audit_logs" ADD COLUMN     "komunitasId" TEXT;

-- CreateIndex
CREATE INDEX "audit_logs_komunitasId_createdAt_idx" ON "audit_logs"("komunitasId", "createdAt");

-- CreateIndex
CREATE INDEX "audit_logs_createdAt_idx" ON "audit_logs"("createdAt");

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Rollback (jalankan manual; tidak dijalankan Prisma):
-- ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_komunitasId_fkey";
-- DROP INDEX "audit_logs_createdAt_idx";
-- DROP INDEX "audit_logs_komunitasId_createdAt_idx";
-- ALTER TABLE "audit_logs" DROP COLUMN "komunitasId";
