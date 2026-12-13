-- AlterTable: aturan Pengurus per komunitas (additive; bawaan 365 hari, tanpa persetujuan wajib, boleh hapus)
ALTER TABLE "komunitas" ADD COLUMN "pengurusCorrectionLimitDays" INTEGER NOT NULL DEFAULT 365,
ADD COLUMN "pengurusCorrectionNeedsApproval" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "pengurusCanDeleteDeposits" BOOLEAN NOT NULL DEFAULT true;

-- Mundur (rollback manual, tidak dijalankan otomatis):
-- ALTER TABLE "komunitas" DROP COLUMN "pengurusCorrectionLimitDays", DROP COLUMN "pengurusCorrectionNeedsApproval", DROP COLUMN "pengurusCanDeleteDeposits";
