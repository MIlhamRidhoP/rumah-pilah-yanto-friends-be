-- Aditif: tipe post feed, pembatalan event, "yang perlu dibawa", pembuat event.
-- Baris lama tetap valid: post lama = KABAR_WARGA; event lama tidak dibatalkan, tanpa daftar bawaan, tanpa pembuat.

-- CreateEnum
CREATE TYPE "CommunityPostType" AS ENUM ('PENGUMUMAN', 'KABAR_WARGA');

-- AlterTable
ALTER TABLE "community_posts" ADD COLUMN     "postType" "CommunityPostType" NOT NULL DEFAULT 'KABAR_WARGA';

-- AlterTable
ALTER TABLE "events" ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelReason" VARCHAR(300),
ADD COLUMN     "cancelledById" TEXT,
ADD COLUMN     "bringItems" TEXT,
ADD COLUMN     "createdById" TEXT;

-- Rollback (jalankan manual; tidak dijalankan Prisma):
-- ALTER TABLE "events" DROP COLUMN "cancelledAt", DROP COLUMN "cancelReason", DROP COLUMN "cancelledById", DROP COLUMN "bringItems", DROP COLUMN "createdById";
-- ALTER TABLE "community_posts" DROP COLUMN "postType";
-- DROP TYPE "CommunityPostType";
