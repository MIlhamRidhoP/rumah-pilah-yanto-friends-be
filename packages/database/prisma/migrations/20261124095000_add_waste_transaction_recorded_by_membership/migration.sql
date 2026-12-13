-- Keputusan tim No. 43: simpan keanggotaan pencatat sebenarnya (PENGURUS atau PETUGAS) sesuai peran aktif pencatat.
ALTER TABLE "waste_transactions" ADD COLUMN IF NOT EXISTS "recordedByMembershipId" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'waste_transactions_recordedByMembershipId_fkey'
  ) THEN
    ALTER TABLE "waste_transactions"
      ADD CONSTRAINT "waste_transactions_recordedByMembershipId_fkey"
      FOREIGN KEY ("recordedByMembershipId") REFERENCES "komunitas_memberships"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "waste_transactions_recordedByMembershipId_idx"
  ON "waste_transactions" ("recordedByMembershipId");

-- Backfill aman untuk data lama dari metadata.recordedByUserId.
UPDATE "waste_transactions" wt
SET "recordedByMembershipId" = m.id
FROM (
  SELECT DISTINCT ON (km."userId", km."komunitasId") km.id, km."userId", km."komunitasId"
  FROM "komunitas_memberships" km
  WHERE km.role IN ('PENGURUS', 'PETUGAS')
  ORDER BY km."userId", km."komunitasId",
    CASE WHEN km.role = 'PENGURUS' THEN 0 ELSE 1 END,
    km."joinedAt" ASC
) m
WHERE wt."recordedByMembershipId" IS NULL
  AND wt."selfReported" = false
  AND wt.metadata IS NOT NULL
  AND wt.metadata->>'recordedByUserId' = m."userId"
  AND wt."komunitasId" = m."komunitasId";
