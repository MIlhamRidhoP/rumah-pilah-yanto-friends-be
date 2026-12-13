-- Catat hasil olahan: jenis olahan dan catatan produksi per komunitas. Hanya tabel baru (additive).
CREATE TABLE "processing_types" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'KG',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "processing_types_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "processing_records" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "typeId" TEXT NOT NULL,
    "quantityKg" DECIMAL(12,2) NOT NULL,
    "recordedOn" DATE NOT NULL,
    "note" VARCHAR(300),
    "recordedByMembershipId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "clientRequestId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "processing_records_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "processing_types_komunitasId_name_key" ON "processing_types"("komunitasId", "name");
CREATE UNIQUE INDEX "processing_records_komunitasId_clientRequestId_key" ON "processing_records"("komunitasId", "clientRequestId");
CREATE INDEX "processing_records_komunitasId_recordedOn_idx" ON "processing_records"("komunitasId", "recordedOn");

ALTER TABLE "processing_types" ADD CONSTRAINT "processing_types_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "processing_records" ADD CONSTRAINT "processing_records_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "processing_records" ADD CONSTRAINT "processing_records_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "processing_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "processing_records" ADD CONSTRAINT "processing_records_recordedByMembershipId_fkey" FOREIGN KEY ("recordedByMembershipId") REFERENCES "komunitas_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "processing_records" ADD CONSTRAINT "processing_records_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Cara mundur:
-- DROP TABLE "processing_records";
-- DROP TABLE "processing_types";
