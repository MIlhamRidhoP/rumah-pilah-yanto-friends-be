-- AlterTable
ALTER TABLE "knowledge_articles" ADD COLUMN     "imageUrls" TEXT[] DEFAULT ARRAY[]::TEXT[];
