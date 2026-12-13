-- AlterTable
ALTER TABLE "waste_transactions" ADD COLUMN     "deleteReason" VARCHAR(300),
ADD COLUMN     "rejectionReason" VARCHAR(300);

-- Rollback (jalankan manual; tidak dijalankan Prisma):
-- ALTER TABLE "waste_transactions" DROP COLUMN "deleteReason", DROP COLUMN "rejectionReason";
