-- Kunci idempoten penjualan dan penukaran hadiah (temuan QA offline 22 Des 2026). Additive: kolom boleh NULL, baris lama tidak berubah.
--
-- SQL mundur (jalankan manual bila perlu):
--   DROP INDEX "sales_komunitasId_clientRequestId_key"; ALTER TABLE "sales" DROP COLUMN "clientRequestId";
--   DROP INDEX "reward_redemptions_membershipId_clientRequestId_key"; ALTER TABLE "reward_redemptions" DROP COLUMN "clientRequestId";

ALTER TABLE "sales" ADD COLUMN "clientRequestId" VARCHAR(64);
CREATE UNIQUE INDEX "sales_komunitasId_clientRequestId_key" ON "sales"("komunitasId", "clientRequestId");

ALTER TABLE "reward_redemptions" ADD COLUMN "clientRequestId" VARCHAR(64);
CREATE UNIQUE INDEX "reward_redemptions_membershipId_clientRequestId_key" ON "reward_redemptions"("membershipId", "clientRequestId");
