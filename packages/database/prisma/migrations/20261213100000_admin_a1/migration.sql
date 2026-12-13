-- Admin A1 (keputusan pemilik 13 Des 2026, D4 dan D9). Additive: satu tabel baru, dua kolom baru bernilai bawaan.
-- Tidak mengubah baris lama selain mengisi anomalyOverrideKeys (lihat UPDATE di bawah).
--
-- SQL mundur (jalankan manual bila perlu, urutan ini):
--   ALTER TABLE "anomaly_reviews" DROP COLUMN "reviewedByAdmin";
--   ALTER TABLE "komunitas" DROP COLUMN "anomalyOverrideKeys";
--   DROP TABLE "app_settings";

CREATE TABLE "app_settings" (
    "key" VARCHAR(80) NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" TEXT,

    CONSTRAINT "app_settings_pkey" PRIMARY KEY ("key")
);

ALTER TABLE "komunitas" ADD COLUMN "anomalyOverrideKeys" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "anomaly_reviews" ADD COLUMN "reviewedByAdmin" BOOLEAN NOT NULL DEFAULT false;

-- Bawaan global awal = bawaan lama kolom (50 kg, 3 hari, 2, 3, 0). Komunitas yang nilainya sudah berbeda dari bawaan itu dianggap
-- sudah menimpa, supaya perilaku mereka tidak berubah.
INSERT INTO "app_settings" ("key", "value", "updatedAt")
VALUES ('anomaly_rules', '{"unusualWeightKg":50,"pendingDays":3,"correctionsPerDeposit":2,"correctionsPerRecorder":3,"paperDiffTolerance":0,"duplicateWindowMinutes":null}'::jsonb, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

UPDATE "komunitas" SET "anomalyOverrideKeys" = ARRAY_REMOVE(ARRAY[
  CASE WHEN "unusualWeightKg" <> 50 THEN 'unusualWeightKg' END,
  CASE WHEN "anomalyPendingDays" <> 3 THEN 'pendingDays' END,
  CASE WHEN "anomalyCorrectionsPerDeposit" <> 2 THEN 'correctionsPerDeposit' END,
  CASE WHEN "anomalyCorrectionsPerRecorder" <> 3 THEN 'correctionsPerRecorder' END,
  CASE WHEN "anomalyPaperDiffTolerance" <> 0 THEN 'paperDiffTolerance' END
], NULL);
