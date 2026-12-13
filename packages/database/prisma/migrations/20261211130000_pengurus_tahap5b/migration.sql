-- Pengurus tahap 5b (additive): "Abaikan dengan alasan" pada penanda tinjauan anomali.
ALTER TABLE "anomaly_reviews" ADD COLUMN "action" VARCHAR(20) NOT NULL DEFAULT 'REVIEWED';
ALTER TABLE "anomaly_reviews" ADD COLUMN "reason" VARCHAR(30);
ALTER TABLE "anomaly_reviews" ADD COLUMN "reasonText" VARCHAR(200);

-- Mundur (rollback manual, tidak dijalankan otomatis):
-- ALTER TABLE "anomaly_reviews" DROP COLUMN "reasonText";
-- ALTER TABLE "anomaly_reviews" DROP COLUMN "reason";
-- ALTER TABLE "anomaly_reviews" DROP COLUMN "action";
