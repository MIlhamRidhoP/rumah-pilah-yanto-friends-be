-- Soft-delete for "hapus komunitas": an admin can remove a komunitas without
-- cascade-destroying the communal & financial history (setoran, points ledger,
-- posts, audit logs) that FK's to it. On delete the row is kept but `deletedAt`
-- is stamped, so it drops out of every listing, KPI and leaderboard.

-- AlterTable
ALTER TABLE "komunitas" ADD COLUMN "deletedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "komunitas_deletedAt_idx" ON "komunitas"("deletedAt");
