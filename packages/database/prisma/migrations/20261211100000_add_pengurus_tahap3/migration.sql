-- Pengurus tahap 3 (additive): sakelar atur ulang sandi oleh Pengurus (bawaan menyala) dan jejak nonaktif keanggotaan.
ALTER TABLE "komunitas" ADD COLUMN "pengurusCanResetPassword" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "komunitas_memberships" ADD COLUMN "deactivatedReason" TEXT;
ALTER TABLE "komunitas_memberships" ADD COLUMN "deactivatedAt" TIMESTAMP(3);
ALTER TABLE "komunitas_memberships" ADD COLUMN "deactivatedById" TEXT;

-- Mundur (rollback manual, tidak dijalankan otomatis):
-- ALTER TABLE "komunitas_memberships" DROP COLUMN "deactivatedById";
-- ALTER TABLE "komunitas_memberships" DROP COLUMN "deactivatedAt";
-- ALTER TABLE "komunitas_memberships" DROP COLUMN "deactivatedReason";
-- ALTER TABLE "komunitas" DROP COLUMN "pengurusCanResetPassword";
