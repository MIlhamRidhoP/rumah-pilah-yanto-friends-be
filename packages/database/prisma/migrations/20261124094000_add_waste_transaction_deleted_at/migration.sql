-- Keputusan tim No. 39: simpan setoran yang dihapus dengan penanda soft-delete (deletedAt).
ALTER TABLE "waste_transactions" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "waste_transactions_komunitasId_deletedAt_idx"
  ON "waste_transactions" ("komunitasId", "deletedAt");
