-- PR 2 Task 1: struktur ledger rupiah (tabungan). ADDITIVE saja: tipe baru, tabel baru, kolom baru ber-default.
-- Tidak ada DROP, tidak ada UPDATE/DELETE, tidak menyentuh baris yang sudah ada. Tabel baru kosong.
-- Isi data (backfill SETORAN) BUKAN bagian migrasi ini: skrip terpisah yang hanya dijalankan atas konfirmasi pemilik.

-- CreateEnum
CREATE TYPE "SavingsEntryType" AS ENUM ('SETORAN', 'SALDO_AWAL', 'PENARIKAN', 'KOREKSI');

-- AlterTable
-- Syarat minimal jumlah setoran terverifikasi sebelum menarik. Default 7; 0 = tanpa syarat. Baris komunitas yang ada ikut mendapat 7.
ALTER TABLE "komunitas" ADD COLUMN     "withdrawMinDeposits" INTEGER NOT NULL DEFAULT 7;

-- CreateTable
-- seq (BIGSERIAL) adalah satu-satunya penentu urutan buku. Append-only: kode aplikasi tidak pernah mengubah atau menghapus baris.
CREATE TABLE "savings_ledger_entries" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "membershipId" TEXT NOT NULL,
    "type" "SavingsEntryType" NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "balanceAfter" DECIMAL(14,2) NOT NULL,
    "sourceTransactionId" TEXT,
    "performedByUserId" TEXT,
    "idempotencyKey" TEXT,
    "note" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "savings_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "savings_ledger_entries_seq_key" ON "savings_ledger_entries"("seq");

-- CreateIndex
CREATE INDEX "savings_ledger_entries_membershipId_seq_idx" ON "savings_ledger_entries"("membershipId", "seq");

-- AddForeignKey
-- RESTRICT: keanggotaan yang punya riwayat tabungan tidak bisa dihapus diam-diam (beda dengan ledger poin yang CASCADE).
ALTER TABLE "savings_ledger_entries" ADD CONSTRAINT "savings_ledger_entries_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "komunitas_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Indeks unik PARSIAL (ditulis tangan: Prisma tidak bisa mengekspresikannya).
-- Satu baris SETORAN per setoran: verifikasi ulang atau backfill berulang tidak bisa menggandakan.
CREATE UNIQUE INDEX "savings_one_setoran_per_tx" ON "savings_ledger_entries" ("sourceTransactionId") WHERE "type" = 'SETORAN';

-- Satu kunci idempoten per keanggotaan: penarikan yang diulang dengan requestId sama tidak bisa menjadi dua baris.
CREATE UNIQUE INDEX "savings_idempotency_per_member" ON "savings_ledger_entries" ("membershipId", "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL;
