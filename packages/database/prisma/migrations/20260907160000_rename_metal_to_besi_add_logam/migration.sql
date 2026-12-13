-- AlterEnum: the metal facility splits in two. "Besi" (ferrous scrap) is METAL renamed in
-- place, so every existing komunitas.facilities[] entry and WasteTransaction(.Line).wasteType
-- row that held 'METAL' now reads 'BESI' with no row-level migration. A brand-new "Logam"
-- facility is added for non-ferrous metal (aluminium, tembaga, kuningan, kaleng).
-- See rumah-pilah-fe/src/lib/waste-types.ts, FACILITY_ICONS, FACILITY_CATALOG_CATEGORIES.
ALTER TYPE "WasteFacility" RENAME VALUE 'METAL' TO 'BESI';
ALTER TYPE "WasteFacility" ADD VALUE 'LOGAM' AFTER 'BESI';

-- AlterEnum: dedicated catalog category for ferrous scrap, so enabling the Besi facility
-- seeds its own price-managed catalog section (WasteCatalogService.syncCatalogWithFacilities).
ALTER TYPE "WasteCatalogCategory" ADD VALUE 'BESI' BEFORE 'LOGAM';
