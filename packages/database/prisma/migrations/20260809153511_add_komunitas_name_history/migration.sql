-- CreateTable
CREATE TABLE "komunitas_name_history" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "oldName" TEXT NOT NULL,
    "newName" TEXT NOT NULL,
    "changedById" TEXT,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "komunitas_name_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "komunitas_name_history_komunitasId_changedAt_idx" ON "komunitas_name_history"("komunitasId", "changedAt");

-- AddForeignKey
ALTER TABLE "komunitas_name_history" ADD CONSTRAINT "komunitas_name_history_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_name_history" ADD CONSTRAINT "komunitas_name_history_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
