-- Pengurus tahap 2 (additive): aturan per komunitas (batas pencairan, izin Petugas Setoran Bank, pembulatan) dan data Setoran Bank.
-- Bawaan tidak mengubah perilaku sekarang: tanpa batas pencairan, Petugas boleh, pembulatan Rp 100.
CREATE TYPE "CashSettlementDestinationType" AS ENUM ('BANK_INDUK', 'PENGEPUL');

ALTER TABLE "komunitas" ADD COLUMN "withdrawMinAmount" INTEGER,
ADD COLUMN "withdrawMaxAmount" INTEGER,
ADD COLUMN "petugasCanRecordCashSettlement" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "cashSettlementRounding" INTEGER NOT NULL DEFAULT 100;

ALTER TABLE "cash_settlements" ADD COLUMN "cancelReason" VARCHAR(300),
ADD COLUMN "destinationType" "CashSettlementDestinationType",
ADD COLUMN "destinationName" VARCHAR(100),
ADD COLUMN "finalWeightKg" DECIMAL(12,3),
ADD COLUMN "bankPricePerKg" DECIMAL(12,2),
ADD COLUMN "bankTotalPrice" DECIMAL(12,2),
ADD COLUMN "receiptPhotoUrl" VARCHAR(500);

-- Mundur (rollback manual, tidak dijalankan otomatis):
-- ALTER TABLE "cash_settlements" DROP COLUMN "cancelReason", DROP COLUMN "destinationType", DROP COLUMN "destinationName", DROP COLUMN "finalWeightKg", DROP COLUMN "bankPricePerKg", DROP COLUMN "bankTotalPrice", DROP COLUMN "receiptPhotoUrl";
-- ALTER TABLE "komunitas" DROP COLUMN "withdrawMinAmount", DROP COLUMN "withdrawMaxAmount", DROP COLUMN "petugasCanRecordCashSettlement", DROP COLUMN "cashSettlementRounding";
-- DROP TYPE "CashSettlementDestinationType";
