-- Sisa tahap 6-7 (additive). Tiga bagian:
-- 1) Sisa kg catatan olahan: usedKg per tautan; unik recordId diganti unik (productId, recordId).
-- 2) Waktu status pesanan Pasar: kolom sudah ada (migrasi pasar); isi baris lama dari updatedAt.
-- 3) Hadiah: initialStock.

-- 1) usedKg: baris lama memakai seluruh jumlah catatan.
ALTER TABLE "market_product_processing_records" ADD COLUMN "usedKg" DECIMAL(12,2);
UPDATE "market_product_processing_records" l
   SET "usedKg" = r."quantityKg"
  FROM "processing_records" r
 WHERE r."id" = l."recordId";
ALTER TABLE "market_product_processing_records" ALTER COLUMN "usedKg" SET NOT NULL;
ALTER TABLE "market_product_processing_records" ADD CONSTRAINT "market_product_processing_records_usedKg_check" CHECK ("usedKg" > 0);
DROP INDEX "market_product_processing_records_recordId_key";
CREATE UNIQUE INDEX "market_product_processing_records_productId_recordId_key" ON "market_product_processing_records"("productId", "recordId");
CREATE INDEX "market_product_processing_records_recordId_idx" ON "market_product_processing_records"("recordId");

-- 2) Backfill waktu status pesanan (hanya yang masih kosong, sesuai status sekarang).
UPDATE "market_orders" SET "confirmedAt" = "updatedAt" WHERE "status" = 'CONFIRMED' AND "confirmedAt" IS NULL;
UPDATE "market_orders" SET "completedAt" = "updatedAt" WHERE "status" = 'COMPLETED' AND "completedAt" IS NULL;
UPDATE "market_orders" SET "rejectedAt" = "updatedAt" WHERE "status" = 'REJECTED' AND "rejectedAt" IS NULL;
UPDATE "market_orders" SET "cancelledAt" = "updatedAt" WHERE "status" = 'CANCELLED' AND "cancelledAt" IS NULL;

-- 3) initialStock hadiah: stok sekarang + penukaran yang tidak dibatalkan, hanya untuk hadiah berstok terbatas.
ALTER TABLE "reward_catalog_items" ADD COLUMN "initialStock" INTEGER;
UPDATE "reward_catalog_items" c
   SET "initialStock" = c."stock" + (
     SELECT COUNT(*) FROM "reward_redemptions" x WHERE x."rewardId" = c."id" AND x."status" <> 'CANCELLED'
   )
 WHERE c."stock" IS NOT NULL;

-- SQL MUNDUR (jangan dijalankan otomatis; hanya bila migrasi ini dibatalkan):
-- ALTER TABLE "reward_catalog_items" DROP COLUMN "initialStock";
-- DROP INDEX "market_product_processing_records_recordId_idx";
-- DROP INDEX "market_product_processing_records_productId_recordId_key";
-- (Hanya bila tiap recordId masih punya satu tautan:) CREATE UNIQUE INDEX "market_product_processing_records_recordId_key" ON "market_product_processing_records"("recordId");
-- ALTER TABLE "market_product_processing_records" DROP CONSTRAINT "market_product_processing_records_usedKg_check";
-- ALTER TABLE "market_product_processing_records" DROP COLUMN "usedKg";
-- (Backfill waktu pesanan tidak dibatalkan: nilainya hanya mengisi kolom kosong.)
