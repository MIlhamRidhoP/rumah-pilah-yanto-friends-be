/*
  Warnings:

  - Added the required column `updatedAt` to the `post_comments` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "post_comments" ADD COLUMN     "isDeleted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "parentId" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3);

-- Backfill existing rows with their createdAt before enforcing NOT NULL
UPDATE "post_comments" SET "updatedAt" = "createdAt" WHERE "updatedAt" IS NULL;

ALTER TABLE "post_comments" ALTER COLUMN "updatedAt" SET NOT NULL;

-- CreateIndex
CREATE INDEX "post_comments_parentId_idx" ON "post_comments"("parentId");

-- AddForeignKey
ALTER TABLE "post_comments" ADD CONSTRAINT "post_comments_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "post_comments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
