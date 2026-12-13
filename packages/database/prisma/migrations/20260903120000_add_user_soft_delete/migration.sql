-- Soft-delete for "hapus akun": a user can erase their own account without
-- cascade-destroying the communal & financial history (setoran, points ledger,
-- posts, audit logs) that FK's to their row. On delete the row is kept but its
-- status flips to DELETED, its PII is scrubbed, and its unique email/phone are
-- freed so the person can re-register with the same address later.

-- AlterEnum
ALTER TYPE "UserStatus" ADD VALUE 'DELETED';

-- AlterTable
ALTER TABLE "users" ADD COLUMN "deletedAt" TIMESTAMP(3);
