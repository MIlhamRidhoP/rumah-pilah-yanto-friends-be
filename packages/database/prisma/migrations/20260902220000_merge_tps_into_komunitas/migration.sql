-- Merge TPS (physical waste drop-off location) back into Komunitas — the inverse of
-- 20260809200000_split_tps_from_komunitas. The "one Tps operated by many komunitas" model
-- was never used in practice: every komunitas had exactly one primary Tps. Address,
-- coordinates, enabled facilities and the verification workflow move onto Komunitas itself.
-- The DLH integration (a mock external-TPS-registry sync) is dropped entirely with it.
--
-- Backfill: copy each komunitas's primary Tps fields onto the komunitas row before the
-- tps / komunitas_tps tables are dropped.

-- Detach tps-dependent FKs first so the backfill can still read tps / komunitas_tps.
ALTER TABLE "dlh_pending_changes" DROP CONSTRAINT "dlh_pending_changes_tpsId_fkey";
ALTER TABLE "waste_transactions" DROP CONSTRAINT "waste_transactions_tpsId_fkey";
DROP INDEX "waste_transactions_tpsId_createdAt_idx";

-- Add the merged columns to komunitas (nullable / defaulted for now, tightened after backfill).
ALTER TABLE "komunitas"
  ADD COLUMN "address" TEXT,
  ADD COLUMN "kecamatan" TEXT,
  ADD COLUMN "kelurahan" TEXT,
  ADD COLUMN "lat" DOUBLE PRECISION,
  ADD COLUMN "lng" DOUBLE PRECISION,
  ADD COLUMN "facilities" "WasteFacility"[],
  ADD COLUMN "verificationStatus" "VerificationStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "documents" JSONB,
  ADD COLUMN "verifiedAt" TIMESTAMP(3),
  ADD COLUMN "verifiedById" TEXT;

-- Backfill from each komunitas's primary (isPrimary) Tps link.
UPDATE "komunitas" k SET
  "address" = t."address",
  "kecamatan" = t."kecamatan",
  "kelurahan" = t."kelurahan",
  "lat" = t."lat",
  "lng" = t."lng",
  "facilities" = t."facilities",
  "verificationStatus" = t."verificationStatus",
  "documents" = t."documents",
  "verifiedAt" = t."verifiedAt",
  "verifiedById" = t."verifiedById"
FROM "komunitas_tps" kt
JOIN "tps" t ON t."id" = kt."tpsId"
WHERE kt."komunitasId" = k."id" AND kt."isPrimary" = true;

-- Any komunitas that somehow had no primary Tps: fill the now-required text columns.
UPDATE "komunitas" SET
  "address" = COALESCE("address", ''),
  "kecamatan" = COALESCE("kecamatan", ''),
  "kelurahan" = COALESCE("kelurahan", '')
WHERE "address" IS NULL OR "kecamatan" IS NULL OR "kelurahan" IS NULL;

ALTER TABLE "komunitas"
  ALTER COLUMN "address" SET NOT NULL,
  ALTER COLUMN "kecamatan" SET NOT NULL,
  ALTER COLUMN "kelurahan" SET NOT NULL;

-- Drop the tps link from waste_transactions (region now derives from komunitas).
ALTER TABLE "waste_transactions" DROP COLUMN "tpsId";

-- Drop TPS + DLH tables, constraints and enums.
ALTER TABLE "komunitas_tps" DROP CONSTRAINT "komunitas_tps_komunitasId_fkey";
ALTER TABLE "komunitas_tps" DROP CONSTRAINT "komunitas_tps_resolvedById_fkey";
ALTER TABLE "komunitas_tps" DROP CONSTRAINT "komunitas_tps_tpsId_fkey";
ALTER TABLE "tps" DROP CONSTRAINT "tps_verifiedById_fkey";

DROP TABLE "dlh_pending_changes";
DROP TABLE "dlh_sync_logs";
DROP TABLE "komunitas_tps";
DROP TABLE "tps";

DROP TYPE "DlhChangeStatus";
DROP TYPE "DlhChangeType";
DROP TYPE "KomunitasTpsStatus";

-- Indexes + FK for the merged columns.
CREATE INDEX "komunitas_verificationStatus_idx" ON "komunitas"("verificationStatus");
CREATE INDEX "komunitas_kecamatan_idx" ON "komunitas"("kecamatan");
ALTER TABLE "komunitas" ADD CONSTRAINT "komunitas_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
