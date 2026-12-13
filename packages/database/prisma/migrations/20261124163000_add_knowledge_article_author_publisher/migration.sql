-- Additive: mencatat penulis (visibilitas draft) dan penayang konten Pengetahuan (PDF Ilham 7, 7.1).
ALTER TABLE "knowledge_articles"
  ADD COLUMN "authorId" TEXT,
  ADD COLUMN "publishedById" TEXT;
