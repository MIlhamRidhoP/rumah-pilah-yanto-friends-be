-- Pengurus tahap 5 (additive): setelan notifikasi harga + ambang anomali, harga katalog terjadwal, penanda tinjauan anomali.
ALTER TABLE "komunitas" ADD COLUMN "priceChangeNotify" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "komunitas" ADD COLUMN "anomalyPendingDays" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "komunitas" ADD COLUMN "anomalyCorrectionsPerDeposit" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "komunitas" ADD COLUMN "anomalyCorrectionsPerRecorder" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "komunitas" ADD COLUMN "anomalyPaperDiffTolerance" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "waste_catalog_scheduled_prices" (
    "id" TEXT NOT NULL,
    "catalogItemId" TEXT NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "priceTiers" JSONB,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    CONSTRAINT "waste_catalog_scheduled_prices_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "waste_catalog_scheduled_prices_catalogItemId_appliedAt_canc_idx" ON "waste_catalog_scheduled_prices"("catalogItemId", "appliedAt", "cancelledAt");
CREATE INDEX "waste_catalog_scheduled_prices_effectiveFrom_idx" ON "waste_catalog_scheduled_prices"("effectiveFrom");
ALTER TABLE "waste_catalog_scheduled_prices" ADD CONSTRAINT "waste_catalog_scheduled_prices_catalogItemId_fkey" FOREIGN KEY ("catalogItemId") REFERENCES "waste_catalog_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "waste_catalog_scheduled_prices" ADD CONSTRAINT "waste_catalog_scheduled_prices_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "anomaly_reviews" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "kind" VARCHAR(40) NOT NULL,
    "refId" VARCHAR(120) NOT NULL,
    "reviewedById" TEXT NOT NULL,
    "reviewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" VARCHAR(300),
    CONSTRAINT "anomaly_reviews_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "anomaly_reviews_komunitasId_kind_refId_key" ON "anomaly_reviews"("komunitasId", "kind", "refId");
CREATE INDEX "anomaly_reviews_komunitasId_reviewedAt_idx" ON "anomaly_reviews"("komunitasId", "reviewedAt");
ALTER TABLE "anomaly_reviews" ADD CONSTRAINT "anomaly_reviews_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "anomaly_reviews" ADD CONSTRAINT "anomaly_reviews_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Mundur (rollback manual, tidak dijalankan otomatis):
-- DROP TABLE "anomaly_reviews";
-- DROP TABLE "waste_catalog_scheduled_prices";
-- ALTER TABLE "komunitas" DROP COLUMN "anomalyPaperDiffTolerance";
-- ALTER TABLE "komunitas" DROP COLUMN "anomalyCorrectionsPerRecorder";
-- ALTER TABLE "komunitas" DROP COLUMN "anomalyCorrectionsPerDeposit";
-- ALTER TABLE "komunitas" DROP COLUMN "anomalyPendingDays";
-- ALTER TABLE "komunitas" DROP COLUMN "priceChangeNotify";
