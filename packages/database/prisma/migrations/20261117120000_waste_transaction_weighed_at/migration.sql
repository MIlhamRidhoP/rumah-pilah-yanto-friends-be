-- AlterTable
-- Tanggal timbang (nullable, additive). Data lama sengaja TIDAK diisi: pembacaan memakai weighedAt dengan cadangan createdAt.
ALTER TABLE "waste_transactions" ADD COLUMN "weighedAt" TIMESTAMP(3);
