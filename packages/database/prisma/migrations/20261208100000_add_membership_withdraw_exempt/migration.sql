-- Syarat minimal setoran sebelum tarik tabungan hanya untuk anggota BARU (keputusan pemilik 8 Des 2026).
-- Semua keanggotaan yang sudah ada saat migrasi ini jalan = anggota lama (bebas tarik).
ALTER TABLE "komunitas_memberships" ADD COLUMN "withdrawExempt" BOOLEAN NOT NULL DEFAULT false;
UPDATE "komunitas_memberships" SET "withdrawExempt" = true;
-- Bawaan 12 hanya untuk komunitas baru; nilai komunitas yang sudah ada tidak diubah.
ALTER TABLE "komunitas" ALTER COLUMN "withdrawMinDeposits" SET DEFAULT 12;

-- Cara mundur:
-- ALTER TABLE "komunitas" ALTER COLUMN "withdrawMinDeposits" SET DEFAULT 7;
-- ALTER TABLE "komunitas_memberships" DROP COLUMN "withdrawExempt";
