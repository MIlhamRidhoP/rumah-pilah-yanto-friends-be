-- AlterTable
ALTER TABLE "users" ADD COLUMN     "mustChangePassword" BOOLEAN NOT NULL DEFAULT false;

-- Rollback (jalankan manual; tidak dijalankan Prisma):
-- ALTER TABLE "users" DROP COLUMN "mustChangePassword";
