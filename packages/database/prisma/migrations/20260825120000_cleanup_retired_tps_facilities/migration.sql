-- Data-only cleanup: CAMPUR, LAIN_LAIN, and BIJIH_PLASTIK were retired from the product
-- surface (rumah-pilah-fe/src/lib/waste-types.ts, hidden: true) but the "split_tps_from_komunitas"
-- migration's 1:1 backfill carried whatever the old seed data had straight into tps.facilities,
-- including those retired values. Since then, nothing purged them: the facility-toggle UI only
-- ever shows the 6 active types, so a Tps stuck with a retired one could never have it cleared
-- from the app, and its active-facility count would never match what the UI could reproduce.
--
-- This makes existing data consistent going forward. New/updated Tps rows can no longer pick up
-- a retired value in the first place — enforced at the API boundary by validating `facilities`
-- against ACTIVE_WASTE_FACILITIES (packages/types/src/enums.ts) in CreateTpsDto, UpdateTpsDto,
-- UpdateKomunitasDto, and RegisterKomunitasDto.

UPDATE "tps"
SET "facilities" = array_remove(
  array_remove(
    array_remove("facilities", 'CAMPUR'::"WasteFacility"),
    'LAIN_LAIN'::"WasteFacility"
  ),
  'BIJIH_PLASTIK'::"WasteFacility"
)
WHERE "facilities" && ARRAY['CAMPUR', 'LAIN_LAIN', 'BIJIH_PLASTIK']::"WasteFacility"[];
