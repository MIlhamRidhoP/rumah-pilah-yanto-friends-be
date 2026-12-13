-- Penjualan (additive, keputusan pemilik 12 Des 2026, section 21): dua enum dan dua tabel baru. Tidak mengubah tabel lama.
-- Tidak menyentuh saldo anggota / ledger. Stok per jenis dihitung dari setoran VERIFIED dikurangi penjualan ACTIVE.
CREATE TYPE "SaleChannel" AS ENUM ('BANK_SAMPAH_INDUK', 'PENGEPUL');
CREATE TYPE "SaleStatus" AS ENUM ('ACTIVE', 'CANCELLED');

CREATE TABLE "sales" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "channel" "SaleChannel" NOT NULL,
    "buyerName" VARCHAR(120) NOT NULL,
    "soldAt" DATE NOT NULL,
    "note" VARCHAR(300),
    "totalValue" DECIMAL(14,2) NOT NULL,
    "status" "SaleStatus" NOT NULL DEFAULT 'ACTIVE',
    "cancelReason" VARCHAR(300),
    "cancelledById" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sales_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "sale_lines" (
    "id" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "wasteCatalogItemId" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "quantityKg" DECIMAL(12,2) NOT NULL,
    "pricePerKg" DECIMAL(12,2) NOT NULL,
    "value" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "sale_lines_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "sales_komunitasId_soldAt_idx" ON "sales"("komunitasId", "soldAt");
CREATE INDEX "sales_komunitasId_status_idx" ON "sales"("komunitasId", "status");
CREATE INDEX "sale_lines_saleId_idx" ON "sale_lines"("saleId");
CREATE INDEX "sale_lines_wasteCatalogItemId_idx" ON "sale_lines"("wasteCatalogItemId");

ALTER TABLE "sales" ADD CONSTRAINT "sales_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sale_lines" ADD CONSTRAINT "sale_lines_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sale_lines" ADD CONSTRAINT "sale_lines_wasteCatalogItemId_fkey" FOREIGN KEY ("wasteCatalogItemId") REFERENCES "waste_catalog_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- SQL MUNDUR (jangan dijalankan otomatis; hanya bila migrasi ini dibatalkan dan tabel belum berisi data yang dibutuhkan):
-- DROP TABLE "sale_lines";
-- DROP TABLE "sales";
-- DROP TYPE "SaleStatus";
-- DROP TYPE "SaleChannel";
