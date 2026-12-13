-- AlterEnum: Elektronik becomes a first-class waste facility (rumah-pilah-fe waste-types.ts,
-- FACILITY_ICONS) so a komunitas can enable an e-waste collection point, and a matching
-- catalog category so enabling it seeds a real, price-managed catalog section
-- (see WasteCatalogService.syncCatalogWithFacilities / FACILITY_CATALOG_CATEGORIES).
ALTER TYPE "WasteFacility" ADD VALUE 'ELEKTRONIK' AFTER 'KACA';

-- AlterEnum
ALTER TYPE "WasteCatalogCategory" ADD VALUE 'ELEKTRONIK' AFTER 'KACA';
