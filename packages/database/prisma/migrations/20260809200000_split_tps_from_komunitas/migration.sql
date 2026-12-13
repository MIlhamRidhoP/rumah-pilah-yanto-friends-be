-- Split TPS (physical waste drop-off location) out of Komunitas (the organization/social
-- group). Backfill strategy: every existing komunitas becomes exactly one Tps, reusing the
-- same id, linked via a komunitas_tps row (status ACTIVE, isPrimary true) — so existing
-- data keeps working unchanged, and future komunitas can claim/operate additional Tps.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- CreateEnum
CREATE TYPE "KomunitasTpsStatus" AS ENUM ('PENDING', 'ACTIVE', 'REJECTED');

-- CreateTable
CREATE TABLE "tps" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kecamatan" TEXT NOT NULL,
    "kelurahan" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "facilities" "WasteFacility"[],
    "verificationStatus" "VerificationStatus" NOT NULL DEFAULT 'PENDING',
    "documents" JSONB,
    "photoUrl" TEXT,
    "description" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "komunitas_tps" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "tpsId" TEXT NOT NULL,
    "status" "KomunitasTpsStatus" NOT NULL DEFAULT 'PENDING',
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" TEXT,

    CONSTRAINT "komunitas_tps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "tps_verificationStatus_idx" ON "tps"("verificationStatus");

-- CreateIndex
CREATE INDEX "tps_kecamatan_idx" ON "tps"("kecamatan");

-- CreateIndex
CREATE INDEX "komunitas_tps_tpsId_status_idx" ON "komunitas_tps"("tpsId", "status");

-- CreateIndex
CREATE INDEX "komunitas_tps_komunitasId_status_idx" ON "komunitas_tps"("komunitasId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "komunitas_tps_komunitasId_tpsId_key" ON "komunitas_tps"("komunitasId", "tpsId");

-- AddForeignKey
ALTER TABLE "tps" ADD CONSTRAINT "tps_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_tps" ADD CONSTRAINT "komunitas_tps_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_tps" ADD CONSTRAINT "komunitas_tps_tpsId_fkey" FOREIGN KEY ("tpsId") REFERENCES "tps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_tps" ADD CONSTRAINT "komunitas_tps_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: one Tps per existing komunitas, reusing the komunitas id so the joins below
-- (waste_transactions, dlh_pending_changes) can key off it directly without a lookup table.
INSERT INTO "tps" ("id", "name", "kecamatan", "kelurahan", "address", "lat", "lng", "facilities", "verificationStatus", "documents", "photoUrl", "description", "verifiedAt", "verifiedById", "createdAt", "updatedAt")
SELECT "id", "name", "kecamatan", "kelurahan", "address", "lat", "lng", "facilities", "verificationStatus", "documents", "photoUrl", "description", "verifiedAt", "verifiedById", "createdAt", "updatedAt"
FROM "komunitas";

-- Backfill: link every komunitas to the Tps we just created for it.
INSERT INTO "komunitas_tps" ("id", "komunitasId", "tpsId", "status", "isPrimary", "requestedAt", "resolvedAt", "resolvedById")
SELECT gen_random_uuid()::text, "id", "id", 'ACTIVE', true, "createdAt", "verifiedAt", "verifiedById"
FROM "komunitas";

-- AlterTable (waste_transactions: add tpsId nullable, backfill, then require it)
ALTER TABLE "waste_transactions" ADD COLUMN "tpsId" TEXT;

UPDATE "waste_transactions" SET "tpsId" = "komunitasId";

ALTER TABLE "waste_transactions" ALTER COLUMN "tpsId" SET NOT NULL;

-- CreateIndex
CREATE INDEX "waste_transactions_tpsId_createdAt_idx" ON "waste_transactions"("tpsId", "createdAt");

-- AddForeignKey
ALTER TABLE "waste_transactions" ADD CONSTRAINT "waste_transactions_tpsId_fkey" FOREIGN KEY ("tpsId") REFERENCES "tps"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AlterTable (dlh_pending_changes: komunitasId -> tpsId; existing values already equal the
-- matching tps id 1:1 thanks to the id reuse above, so a plain rename keeps the data intact)
ALTER TABLE "dlh_pending_changes" DROP CONSTRAINT "dlh_pending_changes_komunitasId_fkey";

ALTER TABLE "dlh_pending_changes" RENAME COLUMN "komunitasId" TO "tpsId";

ALTER TABLE "dlh_pending_changes" ADD CONSTRAINT "dlh_pending_changes_tpsId_fkey" FOREIGN KEY ("tpsId") REFERENCES "tps"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable (komunitas: drop columns that now live on tps)
ALTER TABLE "komunitas" DROP CONSTRAINT "komunitas_verifiedById_fkey";

DROP INDEX "komunitas_verificationStatus_idx";

ALTER TABLE "komunitas" DROP COLUMN "address",
DROP COLUMN "documents",
DROP COLUMN "facilities",
DROP COLUMN "kecamatan",
DROP COLUMN "kelurahan",
DROP COLUMN "lat",
DROP COLUMN "lng",
DROP COLUMN "verificationStatus",
DROP COLUMN "verifiedAt",
DROP COLUMN "verifiedById";
