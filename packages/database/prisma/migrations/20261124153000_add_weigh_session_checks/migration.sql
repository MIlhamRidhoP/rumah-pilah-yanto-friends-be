-- PDF Ilham 6.5: penanda rekap sesi timbang sudah dicek oleh pengurus (additive).
CREATE TABLE "weigh_session_checks" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "sessionDate" DATE NOT NULL,
    "checkedById" TEXT NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "weigh_session_checks_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "weigh_session_checks_komunitasId_sessionDate_idx" ON "weigh_session_checks"("komunitasId", "sessionDate");
CREATE UNIQUE INDEX "weigh_session_checks_komunitasId_sessionDate_key" ON "weigh_session_checks"("komunitasId", "sessionDate");

ALTER TABLE "weigh_session_checks" ADD CONSTRAINT "weigh_session_checks_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "weigh_session_checks" ADD CONSTRAINT "weigh_session_checks_checkedById_fkey" FOREIGN KEY ("checkedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
