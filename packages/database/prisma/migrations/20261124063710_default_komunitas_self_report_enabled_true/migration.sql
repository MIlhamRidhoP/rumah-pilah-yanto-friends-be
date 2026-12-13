-- AlterTable
ALTER TABLE "komunitas" ALTER COLUMN "selfReportEnabled" SET DEFAULT true;
UPDATE "komunitas" SET "selfReportEnabled" = true;
