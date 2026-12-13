-- Pengurus tahap 4 (additive): ambang berat tidak lazim, "Dihitung oleh" sesi timbang, dan label perangkat pada sesi login.
ALTER TABLE "komunitas" ADD COLUMN "unusualWeightKg" DOUBLE PRECISION NOT NULL DEFAULT 50;

ALTER TABLE "user_sessions" ADD COLUMN "userAgent" TEXT;
ALTER TABLE "user_sessions" ADD COLUMN "ipHint" TEXT;

CREATE TABLE "weigh_session_counters" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "sessionDate" DATE NOT NULL,
    "countedByMembershipId" TEXT NOT NULL,
    "updatedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "weigh_session_counters_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "weigh_session_counters_komunitasId_sessionDate_key" ON "weigh_session_counters"("komunitasId", "sessionDate");
CREATE INDEX "weigh_session_counters_countedByMembershipId_idx" ON "weigh_session_counters"("countedByMembershipId");

ALTER TABLE "weigh_session_counters" ADD CONSTRAINT "weigh_session_counters_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "weigh_session_counters" ADD CONSTRAINT "weigh_session_counters_countedByMembershipId_fkey" FOREIGN KEY ("countedByMembershipId") REFERENCES "komunitas_memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Mundur (rollback manual, tidak dijalankan otomatis):
-- DROP TABLE "weigh_session_counters";
-- ALTER TABLE "user_sessions" DROP COLUMN "ipHint";
-- ALTER TABLE "user_sessions" DROP COLUMN "userAgent";
-- ALTER TABLE "komunitas" DROP COLUMN "unusualWeightKg";
