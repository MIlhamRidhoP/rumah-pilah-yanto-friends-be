-- Waste catalog items become komunitas-scoped: komunitasId NULL keeps meaning "the
-- platform-wide reference catalog" (still admin-managed), non-null means that
-- komunitas's own catalog, editable by its PENGURUS.

-- AlterTable
ALTER TABLE "waste_catalog_items" ADD COLUMN "komunitasId" TEXT;

-- DropIndex (old global-only sku uniqueness)
DROP INDEX "waste_catalog_items_sku_key";

-- CreateIndex (sku unique per komunitas)
CREATE UNIQUE INDEX "waste_catalog_items_komunitasId_sku_key" ON "waste_catalog_items"("komunitasId", "sku");

-- CreateIndex (sku still unique among the reference/global rows, since the compound
-- unique above does not constrain rows where komunitasId IS NULL against each other)
CREATE UNIQUE INDEX "waste_catalog_items_global_sku_key" ON "waste_catalog_items"("sku") WHERE "komunitasId" IS NULL;

-- CreateIndex
CREATE INDEX "waste_catalog_items_komunitasId_idx" ON "waste_catalog_items"("komunitasId");

-- AddForeignKey
ALTER TABLE "waste_catalog_items" ADD CONSTRAINT "waste_catalog_items_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
