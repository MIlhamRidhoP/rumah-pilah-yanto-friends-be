-- AlterTable: add nullable first, backfill from the parent transaction, then enforce NOT NULL.
ALTER TABLE "waste_transaction_lines" ADD COLUMN     "wasteType" "WasteFacility";

UPDATE "waste_transaction_lines" l
SET "wasteType" = t."wasteType"
FROM "waste_transactions" t
WHERE t.id = l."transactionId";

ALTER TABLE "waste_transaction_lines" ALTER COLUMN "wasteType" SET NOT NULL;

-- CreateIndex
CREATE INDEX "waste_transaction_lines_wasteType_idx" ON "waste_transaction_lines"("wasteType");
