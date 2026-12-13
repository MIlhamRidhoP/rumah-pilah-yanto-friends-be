-- Admin A5 (keputusan pemilik 13 Des 2026, A5-D3). Additive: satu tabel baru (preset laporan per Admin). Tanpa perubahan baris lama.
-- Bawaan platform ('komunitas-defaults') disimpan di tabel app_settings yang sudah ada (migrasi admin_a1), jadi tidak butuh DDL.
--
-- SQL mundur (jalankan manual bila perlu):
--   DROP TABLE "saved_reports";

CREATE TABLE "saved_reports" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "nama" VARCHAR(80) NOT NULL,
    "bagian" VARCHAR(40) NOT NULL,
    "filter" JSONB NOT NULL,
    "format" VARCHAR(8) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "saved_reports_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "saved_reports_ownerId_createdAt_idx" ON "saved_reports"("ownerId", "createdAt");

ALTER TABLE "saved_reports" ADD CONSTRAINT "saved_reports_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
