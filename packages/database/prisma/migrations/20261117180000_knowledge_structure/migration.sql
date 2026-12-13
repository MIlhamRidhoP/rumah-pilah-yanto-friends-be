-- PR 3 (Pengetahuan): struktur konten. ADDITIVE: tipe baru, kolom baru ber-default, satu tabel penghubung baru.
-- Kolom "body" TIDAK dihapus atau diubah. Tidak ada DROP atau DELETE. Dua pernyataan UPDATE di bawah hanya MENGISI kolom baru
-- (status dan searchText) pada baris yang sudah ada; nilai kolom lama tidak berubah.

-- CreateEnum
CREATE TYPE "KnowledgeKind" AS ENUM ('ARTIKEL', 'PANDUAN', 'SOP', 'FAQ');

-- CreateEnum
CREATE TYPE "KnowledgeVisibility" AS ENUM ('PUBLIK', 'KHUSUS_ANGGOTA');

-- CreateEnum
CREATE TYPE "KnowledgeStatus" AS ENUM ('DRAFT', 'TAYANG', 'ARSIP');

-- AlterTable
ALTER TABLE "knowledge_articles" ADD COLUMN     "content" JSONB,
ADD COLUMN     "kind" "KnowledgeKind" NOT NULL DEFAULT 'ARTIKEL',
ADD COLUMN     "komunitasId" TEXT,
ADD COLUMN     "searchText" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "sortOrder" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "status" "KnowledgeStatus" NOT NULL DEFAULT 'DRAFT',
ADD COLUMN     "summary" TEXT,
ADD COLUMN     "visibility" "KnowledgeVisibility" NOT NULL DEFAULT 'KHUSUS_ANGGOTA';

-- CreateTable
CREATE TABLE "knowledge_article_waste_codes" (
    "articleId" TEXT NOT NULL,
    "code" TEXT NOT NULL,

    CONSTRAINT "knowledge_article_waste_codes_pkey" PRIMARY KEY ("articleId","code")
);

-- CreateIndex
CREATE INDEX "knowledge_article_waste_codes_code_idx" ON "knowledge_article_waste_codes"("code");

-- CreateIndex
CREATE INDEX "knowledge_articles_status_visibility_kind_idx" ON "knowledge_articles"("status", "visibility", "kind");

-- AddForeignKey
-- RESTRICT: komunitas pemilik tidak bisa dihapus diam-diam sehingga konten berpindah menjadi "milik pusat".
ALTER TABLE "knowledge_articles" ADD CONSTRAINT "knowledge_articles_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_article_waste_codes" ADD CONSTRAINT "knowledge_article_waste_codes_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "knowledge_articles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Isi kolom baru untuk baris yang sudah ada (data lama = ARTIKEL + KHUSUS_ANGGOTA lewat default; yang sudah terbit menjadi TAYANG).
UPDATE "knowledge_articles" SET "status" = 'TAYANG' WHERE "isPublished" = true;

-- Kolom pencarian untuk konten lama dari judul, isi, dan tag (huruf kecil). Konten baru mengisinya lewat aplikasi.
UPDATE "knowledge_articles" SET "searchText" = lower("title" || ' ' || "body" || ' ' || array_to_string("tags", ' '));
