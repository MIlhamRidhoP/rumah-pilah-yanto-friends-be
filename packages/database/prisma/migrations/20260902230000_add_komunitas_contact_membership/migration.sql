-- Tie a komunitas's public narahubung (contact) to a real pengurus/petugas membership
-- instead of relying only on the free-text contactName/contactPhone captured at
-- registration. The free-text columns stay as an optional override; when they are null the
-- name/phone are derived from the linked membership's user (phone only if that user opted in
-- via users.phonePublic).

-- AlterTable: opt-in flag for surfacing a user's phone as their komunitas contact number.
ALTER TABLE "users" ADD COLUMN "phonePublic" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: the membership acting as the komunitas's narahubung.
ALTER TABLE "komunitas" ADD COLUMN "contactMembershipId" TEXT;

-- Backfill: point every existing komunitas at its earliest active pengurus membership.
UPDATE "komunitas" k SET "contactMembershipId" = (
  SELECT m."id" FROM "komunitas_memberships" m
  WHERE m."komunitasId" = k."id" AND m."role" = 'PENGURUS' AND m."status" = 'ACTIVE'
  ORDER BY m."joinedAt" ASC
  LIMIT 1
)
WHERE k."contactMembershipId" IS NULL;

-- CreateIndex
CREATE INDEX "komunitas_contactMembershipId_idx" ON "komunitas"("contactMembershipId");

-- AddForeignKey
ALTER TABLE "komunitas" ADD CONSTRAINT "komunitas_contactMembershipId_fkey" FOREIGN KEY ("contactMembershipId") REFERENCES "komunitas_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
