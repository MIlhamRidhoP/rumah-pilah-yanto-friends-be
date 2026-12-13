-- CreateEnum
CREATE TYPE "KomunitasJoinRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "komunitas_join_requests" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "status" "KomunitasJoinRequestStatus" NOT NULL DEFAULT 'PENDING',
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" TEXT,

    CONSTRAINT "komunitas_join_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "komunitas_join_requests_komunitasId_status_idx" ON "komunitas_join_requests"("komunitasId", "status");

-- CreateIndex
CREATE INDEX "komunitas_join_requests_userId_status_idx" ON "komunitas_join_requests"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "komunitas_join_requests_userId_komunitasId_key" ON "komunitas_join_requests"("userId", "komunitasId");

-- AddForeignKey
ALTER TABLE "komunitas_join_requests" ADD CONSTRAINT "komunitas_join_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_join_requests" ADD CONSTRAINT "komunitas_join_requests_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_join_requests" ADD CONSTRAINT "komunitas_join_requests_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
