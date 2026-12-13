-- Pengingat Setoran Bank (additive): ambang hari setoran tertua belum dijual sebelum ditandai mendesak di beranda Pengurus. Bawaan 14 hari.
ALTER TABLE "komunitas" ADD COLUMN "cashSettlementReminderDays" INTEGER NOT NULL DEFAULT 14;

-- Mundur (rollback manual, tidak dijalankan otomatis):
-- ALTER TABLE "komunitas" DROP COLUMN "cashSettlementReminderDays";
