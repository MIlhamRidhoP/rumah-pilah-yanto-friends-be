-- Aditif: lingkup hadiah/event per komunitas, kode penukaran hadiah, sematan post feed.
-- Semua kolom baru boleh NULL; baris lama tetap valid (hadiah/event lama = global, penukaran lama tanpa kode, post lama tidak disematkan).

-- AlterTable
ALTER TABLE "reward_catalog_items" ADD COLUMN     "komunitasId" TEXT;

-- AlterTable
ALTER TABLE "reward_redemptions" ADD COLUMN     "code" TEXT;

-- AlterTable
ALTER TABLE "community_posts" ADD COLUMN     "pinnedAt" TIMESTAMP(3),
ADD COLUMN     "pinnedById" TEXT;

-- AlterTable
ALTER TABLE "events" ADD COLUMN     "komunitasId" TEXT;

-- CreateIndex
CREATE INDEX "reward_catalog_items_komunitasId_idx" ON "reward_catalog_items"("komunitasId");

-- CreateIndex
CREATE UNIQUE INDEX "reward_redemptions_code_key" ON "reward_redemptions"("code");

-- CreateIndex
CREATE INDEX "community_posts_komunitasId_pinnedAt_idx" ON "community_posts"("komunitasId", "pinnedAt");

-- CreateIndex
CREATE INDEX "events_komunitasId_startsAt_idx" ON "events"("komunitasId", "startsAt");

-- AddForeignKey
ALTER TABLE "reward_catalog_items" ADD CONSTRAINT "reward_catalog_items_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "events" ADD CONSTRAINT "events_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rollback (jalankan manual; tidak dijalankan Prisma):
-- ALTER TABLE "events" DROP CONSTRAINT "events_komunitasId_fkey";
-- ALTER TABLE "reward_catalog_items" DROP CONSTRAINT "reward_catalog_items_komunitasId_fkey";
-- DROP INDEX "events_komunitasId_startsAt_idx";
-- DROP INDEX "community_posts_komunitasId_pinnedAt_idx";
-- DROP INDEX "reward_redemptions_code_key";
-- DROP INDEX "reward_catalog_items_komunitasId_idx";
-- ALTER TABLE "events" DROP COLUMN "komunitasId";
-- ALTER TABLE "community_posts" DROP COLUMN "pinnedAt", DROP COLUMN "pinnedById";
-- ALTER TABLE "reward_redemptions" DROP COLUMN "code";
-- ALTER TABLE "reward_catalog_items" DROP COLUMN "komunitasId";
