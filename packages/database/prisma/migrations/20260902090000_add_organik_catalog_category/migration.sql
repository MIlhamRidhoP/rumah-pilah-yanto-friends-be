-- AlterEnum: Organik becomes a first-class waste-catalog category so a komunitas that
-- enables the Organik facility gets a real, price-managed catalog section for it
-- (previously Organik only had the flat ORGANIK_PRICE_PER_KG constant on the frontend).
ALTER TYPE "WasteCatalogCategory" ADD VALUE 'ORGANIK' BEFORE 'LAIN';
