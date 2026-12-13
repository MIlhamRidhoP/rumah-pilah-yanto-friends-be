-- AlterTable
ALTER TABLE "komunitas" ADD COLUMN     "suspendedAt" TIMESTAMP(3),
ADD COLUMN     "suspendedById" TEXT;

-- CreateIndex
CREATE INDEX "komunitas_suspendedAt_idx" ON "komunitas"("suspendedAt");

-- AddForeignKey
ALTER TABLE "komunitas" ADD CONSTRAINT "komunitas_suspendedById_fkey" FOREIGN KEY ("suspendedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
