-- AlterTable: kuota akun staf per komunitas (NULL = tanpa batas; bawaan Petugas 3, Pengurus 2) dan RT/RW pada permintaan bergabung (additive)
ALTER TABLE "komunitas" ADD COLUMN "maxPetugas" INTEGER DEFAULT 3,
ADD COLUMN "maxPengurus" INTEGER DEFAULT 2;

ALTER TABLE "komunitas_join_requests" ADD COLUMN "rtRw" VARCHAR(20);

-- Mundur (rollback manual, tidak dijalankan otomatis):
-- ALTER TABLE "komunitas_join_requests" DROP COLUMN "rtRw";
-- ALTER TABLE "komunitas" DROP COLUMN "maxPetugas", DROP COLUMN "maxPengurus";
