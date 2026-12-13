-- Pengurus tahap 6-7 (additive, keputusan pemilik 12 Des 2026): pembuat hadiah, batas poin event, atribusi sembunyi komentar,
-- koreksi/hapus catatan olahan beralasan + riwayat koreksi, dan tautan produk Pasar ke catatan olahan.
-- Semua kolom baru nullable/berdefault; dua tabel baru. Tidak ada ALTER TYPE.
ALTER TABLE "reward_catalog_items" ADD COLUMN "createdById" TEXT;

ALTER TABLE "komunitas" ADD COLUMN "eventPointsMax" INTEGER NOT NULL DEFAULT 100;

ALTER TABLE "post_comments" ADD COLUMN "moderatedById" TEXT;
ALTER TABLE "post_comments" ADD COLUMN "moderatedAt" TIMESTAMP(3);

ALTER TABLE "processing_records" ADD COLUMN "deletedReason" VARCHAR(300);
ALTER TABLE "processing_records" ADD COLUMN "deletedById" TEXT;
ALTER TABLE "processing_records" ADD COLUMN "correctedAt" TIMESTAMP(3);

CREATE TABLE "processing_record_corrections" (
    "id" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "correctedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processing_record_corrections_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "market_product_processing_records" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "market_product_processing_records_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "processing_record_corrections_recordId_createdAt_idx" ON "processing_record_corrections"("recordId", "createdAt");
CREATE UNIQUE INDEX "market_product_processing_records_recordId_key" ON "market_product_processing_records"("recordId");
CREATE INDEX "market_product_processing_records_productId_idx" ON "market_product_processing_records"("productId");

ALTER TABLE "processing_record_corrections" ADD CONSTRAINT "processing_record_corrections_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "processing_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "market_product_processing_records" ADD CONSTRAINT "market_product_processing_records_productId_fkey" FOREIGN KEY ("productId") REFERENCES "market_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "market_product_processing_records" ADD CONSTRAINT "market_product_processing_records_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "processing_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Cara mundur (rollback manual, tidak dijalankan otomatis):
-- DROP TABLE "market_product_processing_records";
-- DROP TABLE "processing_record_corrections";
-- ALTER TABLE "processing_records" DROP COLUMN "correctedAt";
-- ALTER TABLE "processing_records" DROP COLUMN "deletedById";
-- ALTER TABLE "processing_records" DROP COLUMN "deletedReason";
-- ALTER TABLE "post_comments" DROP COLUMN "moderatedAt";
-- ALTER TABLE "post_comments" DROP COLUMN "moderatedById";
-- ALTER TABLE "komunitas" DROP COLUMN "eventPointsMax";
-- ALTER TABLE "reward_catalog_items" DROP COLUMN "createdById";
